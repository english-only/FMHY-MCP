/**
 * Title → identity resolution over keyless providers.
 *
 * One entry point, {@link resolveIdentity}, walks a small provider chain and
 * returns the first *title-verified* hit. Providers are best-effort: a failure,
 * a timeout or an empty result on one provider never aborts the chain, and a
 * result is only marked `verified` when its title matched exactly (case
 * insensitive, whitespace collapsed). Everything else is `candidates`.
 *
 * Providers (all keyless):
 *   movie/tv        cinemeta (Stremio)
 *   anime/manga     AniList GraphQL
 *   book            Open Library
 *   comic           AniList MANGA first, then Open Library (comics often have an
 *                   AniList/MAL entry, but not always; a non-exact AniList hit
 *                   never blocks the book fallback)
 *   music           MusicBrainz (descriptive UA, ≤ 1 request/second)
 *   software        GitHub repository search
 *
 * `game` deliberately has no provider: there is no trustworthy keyless games
 * database. Callers should skip identity resolution for it (see
 * {@link isSearchOnlyType}) and hand the user the site's own search instead.
 * `resolveIdentity` still throws `unsupported_type`, so a caller that wants the
 * typed error can still get it; the site resolve path catches it.
 *
 * Results are cached in memory and on disk (`data/cache/identity.json`,
 * atomic tmp+rename). Cache entries expire after 30 days; a corrupt cache file
 * is treated as empty and rewritten on the next successful resolution.
 */

import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ContentType, Identity, Proof } from './types.js'

// ------------------------------------------------------------------ contract

export interface IdentityInput {
  title: string
  type: ContentType
  year?: number
  season?: number
  episode?: number
}

export type IdentityErrorCode = 'invalid_input' | 'unsupported_type' | 'no_match'

/** What a single provider did during one resolution. Useful in bug reports. */
export interface ProviderAttempt {
  provider: string
  outcome: 'ok' | 'empty' | 'failed'
  detail?: string
}

export class IdentityError extends Error {
  readonly code: IdentityErrorCode
  readonly attempts: ProviderAttempt[]

  constructor(code: IdentityErrorCode, message: string, attempts: ProviderAttempt[] = []) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
    this.attempts = attempts
  }
}

// ----------------------------------------------------------------- constants

const USER_AGENT = 'fmhy-mcp/0.1 (https://github.com/fmhy/edit)'
const PROVIDER_TIMEOUT_MS = 15_000
/** MusicBrainz asks for at most one request per second; keep a safety margin. */
const MUSICBRAINZ_MIN_INTERVAL_MS = 1_100
const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000
const CACHE_VERSION = 1

// -------------------------------------------------------------------- types

type IdFields = Pick<Identity, 'imdb' | 'tmdb' | 'anilist' | 'mal' | 'openlibrary' | 'musicbrainz'>
type CandidateIds = { [K in keyof IdFields]?: IdFields[K] }

interface Candidate {
  /** Canonical title to show on the resolved identity. */
  title: string
  /** Every title variant that may legitimately match the query. */
  matchTitles: string[]
  year?: number
  ids: CandidateIds
  source: string
  /** Position in the provider's response; used as the final tie-break. */
  order: number
}

interface Provider {
  name: string
  run: (title: string, type: ContentType) => Promise<Candidate[]>
  /**
   * The canonical database for this type. When it returns candidates we take
   * them, because a later provider's "exact" match is usually a different work
   * that happens to share the name (cinemeta has a 1996 film called "Frieren";
   * the anime the user means is the AniList entry).
   */
  authoritative?: boolean
}

interface ScoredCandidate {
  candidate: Candidate
  exact: boolean
}

interface DiskEntry {
  at: number
  identity: Identity
}

interface DiskFile {
  version: number
  entries: Record<string, DiskEntry>
}

// ------------------------------------------------------------------- helpers

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null

const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value : undefined

const integer = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) ? value : undefined

/** `2010`, `2010–2015`, `2001-02-26` → 2010 / 2010 / 2001. */
function yearFrom(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isInteger(value) ? value : undefined
  if (typeof value !== 'string') return undefined
  const match = /^\d{4}/.exec(value.trim())
  return match ? Number(match[0]) : undefined
}

function plausibleYear(value: unknown): number | undefined {
  const year = integer(value)
  return year !== undefined && year >= 1800 && year <= 2200 ? year : undefined
}

const EDGE_QUOTES = /^[\s"'`\u2018\u2019\u201c\u201d]+|[\s"'`\u2018\u2019\u201c\u201d]+$/g

const stripQuotes = (value: string): string => value.replace(EDGE_QUOTES, '').trim()

/** Matching key: case-insensitive, punctuation-safe, whitespace-collapsed. */
const titleKey = (value: string): string =>
  value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()

function normalizeInput(input: IdentityInput): Required<Pick<IdentityInput, 'title' | 'type'>> &
  Omit<IdentityInput, 'title' | 'type'> {
  if (!input || typeof input.title !== 'string') {
    throw new IdentityError('invalid_input', 'title must be a string (e.g. "Inception (2010)")')
  }

  let title = stripQuotes(input.title.replace(/\s+/g, ' ').trim())
  let year = plausibleYear(input.year)

  // `Inception (2010)` → title `Inception`, year 2010, when no year was passed.
  for (;;) {
    const before = title
    const tail = /\((\d{4})\)\s*$/.exec(title)
    if (tail && tail.index > 0) {
      if (year === undefined) year = plausibleYear(Number(tail[1]))
      title = stripQuotes(title.slice(0, tail.index).trim())
    }
    if (title === before) break
  }

  if (!title) {
    throw new IdentityError(
      'invalid_input',
      'title is empty after normalization; pass a real title such as "Inception (2010)"',
    )
  }

  return { ...input, title, ...(year === undefined ? {} : { year }) }
}

function describeError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') {
      return `timed out after ${PROVIDER_TIMEOUT_MS} ms`
    }
    return error.message || error.name
  }
  return String(error)
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------------- fetching

interface RequestOptions {
  method?: 'GET' | 'POST'
  body?: unknown
}

async function requestJson(url: string, options: RequestOptions = {}): Promise<unknown> {
  const headers: Record<string, string> = {
    'user-agent': USER_AGENT,
    accept: 'application/json',
  }
  if (options.body !== undefined) headers['content-type'] = 'application/json'

  const response = await fetch(url, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
  })

  if (!response.ok) {
    let detail = ''
    try {
      detail = (await response.text()).replace(/\s+/g, ' ').slice(0, 200)
    } catch {
      // Body already consumed or unreadable; the status is still useful.
    }
    const status = `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`
    throw new Error(detail ? `${status}: ${detail}` : status)
  }

  return response.json()
}

// ----------------------------------------------------------- provider: cinemeta

async function cinemeta(
  title: string,
  catalogs: Array<'movie' | 'series'>,
): Promise<Candidate[]> {
  const settled = await Promise.allSettled(
    catalogs.map(async (catalog): Promise<Candidate[]> => {
      const url = `https://v3-cinemeta.strem.io/catalog/${catalog}/top/search=${encodeURIComponent(title)}.json`
      const data = await requestJson(url)
      const metas = array(record(data)?.metas)

      return metas.flatMap((raw, order): Candidate[] => {
        const meta = record(raw)
        const name = text(meta?.name)
        if (!meta || !name) return []

        const ids: CandidateIds = {}
        const imdb = text(meta.imdb_id) ?? (/^tt\d+$/.test(text(meta.id) ?? '') ? text(meta.id) : undefined)
        if (imdb) ids.imdb = imdb
        const tmdb = integer(meta.moviedb_id)
        if (tmdb !== undefined && tmdb > 0) ids.tmdb = tmdb

        const year = yearFrom(meta.releaseInfo)
        return [{
          title: name,
          matchTitles: [name],
          ids,
          source: 'cinemeta',
          order,
          ...(year === undefined ? {} : { year }),
        }]
      })
    }),
  )

  const candidates: Candidate[] = []
  let firstError: unknown
  for (const result of settled) {
    if (result.status === 'fulfilled') candidates.push(...result.value)
    else if (firstError === undefined) firstError = result.reason
  }

  // Every catalog failed: surface one error so the chain can record it.
  if (!candidates.length && firstError !== undefined) throw firstError
  return candidates
}

// ------------------------------------------------------------ provider: anilist

async function anilist(title: string, mediaType: 'ANIME' | 'MANGA'): Promise<Candidate[]> {
  const query =
    `query ($search: String) { Media(search: $search, type: ${mediaType}) ` +
    '{ id idMal title { romaji english } startDate { year } } }'

  const data = await requestJson('https://graphql.anilist.co', {
    method: 'POST',
    body: { query, variables: { search: title } },
  })

  const media = record(record(record(data)?.data)?.Media)
  if (!media) return []

  const titles = record(media.title)
  const romaji = text(titles?.romaji)
  const english = text(titles?.english)
  const display = romaji ?? english
  if (!display) return []

  const ids: CandidateIds = {}
  const anilistId = integer(media.id)
  const malId = integer(media.idMal)
  if (anilistId !== undefined) ids.anilist = anilistId
  if (malId !== undefined) ids.mal = malId

  const year = plausibleYear(record(media.startDate)?.year)

  return [{
    title: display,
    matchTitles: [romaji, english].filter((value): value is string => Boolean(value)),
    ids,
    source: 'anilist',
    order: 0,
    ...(year === undefined ? {} : { year }),
  }]
}

// --------------------------------------------------------- provider: openlibrary

async function openLibrary(title: string): Promise<Candidate[]> {
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(title)}&limit=5`
  const data = await requestJson(url)
  const docs = array(record(data)?.docs)

  return docs.flatMap((raw, order): Candidate[] => {
    const doc = record(raw)
    const docTitle = text(doc?.title)
    const key = text(doc?.key)
    if (!doc || !docTitle) return []

    const ids: CandidateIds = {}
    if (key) ids.openlibrary = key

    const year = plausibleYear(doc.first_publish_year)
    return [{
      title: docTitle,
      matchTitles: [docTitle],
      ids,
      source: 'openlibrary',
      order,
      ...(year === undefined ? {} : { year }),
    }]
  })
}

// --------------------------------------------------------- provider: musicbrainz

let musicBrainzQueue: Promise<void> = Promise.resolve()
let lastMusicBrainzAt = 0

/** Serialises MusicBrainz calls so no two start within one second of each other. */
function throughMusicBrainzGate<T>(task: () => Promise<T>): Promise<T> {
  const run = musicBrainzQueue.then(async () => {
    const wait = lastMusicBrainzAt + MUSICBRAINZ_MIN_INTERVAL_MS - Date.now()
    if (wait > 0) await sleep(wait)
    lastMusicBrainzAt = Date.now()
    return task()
  })
  musicBrainzQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

function musicBrainz(title: string): Promise<Candidate[]> {
  return throughMusicBrainzGate(async () => {
    // The descriptive user-agent is mandatory for MusicBrainz; requestJson sets it.
    const url = `https://musicbrainz.org/ws/2/release-group?query=${encodeURIComponent(title)}&fmt=json&limit=5`
    const data = await requestJson(url)
    const groups = array(record(data)?.['release-groups'])

    return groups.flatMap((raw, order): Candidate[] => {
      const group = record(raw)
      const groupTitle = text(group?.title)
      const id = text(group?.id)
      if (!group || !groupTitle) return []

      const ids: CandidateIds = {}
      if (id) ids.musicbrainz = id

      const year = yearFrom(group['first-release-date'])
      return [{
        title: groupTitle,
        matchTitles: [groupTitle],
        ids,
        source: 'musicbrainz',
        order,
        ...(year === undefined ? {} : { year }),
      }]
    })
  })
}

// ------------------------------------------------------------- provider: github

async function github(title: string): Promise<Candidate[]> {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(title)}`
  const data = await requestJson(url)
  const items = array(record(data)?.items)

  return items.flatMap((raw, order): Candidate[] => {
    const repo = record(raw)
    const name = text(repo?.name)
    const fullName = text(repo?.full_name)
    if (!repo || !name) return []

    // `Identity` has no GitHub field, so the repo's full name is the identity.
    return [{
      title: fullName ?? name,
      matchTitles: [name, ...(fullName ? [fullName] : [])],
      ids: {},
      source: 'github',
      order,
    }]
  })
}

// ------------------------------------------------------------------ selection

function providersFor(type: ContentType): Provider[] {
  switch (type) {
    case 'movie':
      return [{ name: 'cinemeta', run: (title) => cinemeta(title, ['movie']) }]
    case 'tv':
      return [{ name: 'cinemeta', run: (title) => cinemeta(title, ['series']) }]
    case 'anime':
      return [
        { name: 'anilist', run: (title) => anilist(title, 'ANIME'), authoritative: true },
        // Anime films and series are usually in cinemeta too; useful when AniList is down.
        { name: 'cinemeta', run: (title) => cinemeta(title, ['movie', 'series']) },
      ]
    case 'manga':
      return [{ name: 'anilist', run: (title) => anilist(title, 'MANGA'), authoritative: true }]
    case 'book':
      return [{ name: 'openlibrary', run: (title) => openLibrary(title) }]
    case 'comic':
      // Comics frequently share an AniList/MAL entry with their manga edition,
      // but many do not. Not authoritative: a non-exact AniList hit falls through
      // to Open Library, which may still have the exact work.
      return [
        { name: 'anilist', run: (title) => anilist(title, 'MANGA') },
        { name: 'openlibrary', run: (title) => openLibrary(title) },
      ]
    case 'music':
      return [{ name: 'musicbrainz', run: (title) => musicBrainz(title) }]
    case 'software':
      return [{ name: 'github', run: (title) => github(title) }]
    case 'game':
      // No trustworthy keyless provider exists; do not invent one.
      return []
  }
}

/**
 * Types with no identity provider on purpose. Callers must skip
 * {@link resolveIdentity} for these and offer a site search instead.
 */
export const SEARCH_ONLY_TYPES: readonly ContentType[] = ['game']

/** True when a type is resolved by site search rather than an identity provider. */
export function isSearchOnlyType(type: ContentType): boolean {
  return SEARCH_ONLY_TYPES.includes(type)
}

/**
 * Exact title first, then a year within ±1, then the provider's own order.
 * A missing candidate year never counts as a year match.
 */
function choose(candidates: Candidate[], query: string, year: number | undefined): ScoredCandidate | null {
  if (!candidates.length) return null

  const key = titleKey(query)
  const scored = candidates.map((candidate) => ({
    candidate,
    exact: candidate.matchTitles.some((title) => titleKey(title) === key),
    closeYear:
      year !== undefined &&
      candidate.year !== undefined &&
      Math.abs(candidate.year - year) <= 1,
  }))

  scored.sort((a, b) => {
    if (a.exact !== b.exact) return a.exact ? -1 : 1
    if (a.closeYear !== b.closeYear) return a.closeYear ? -1 : 1
    return a.candidate.order - b.candidate.order
  })

  const best = scored[0]
  return best ? { candidate: best.candidate, exact: best.exact } : null
}

function toIdentity(input: ReturnType<typeof normalizeInput>, scored: ScoredCandidate): Identity {
  const proof: Proof = scored.exact ? 'verified' : 'candidates'
  const identity: Identity = {
    type: input.type,
    title: scored.candidate.title,
    source: scored.candidate.source,
    proof,
    ...scored.candidate.ids,
  }

  if (scored.candidate.year !== undefined) identity.year = scored.candidate.year
  if (input.year !== undefined) identity.year ??= input.year
  if (input.season !== undefined) identity.season = input.season
  if (input.episode !== undefined) identity.episode = input.episode
  return identity
}

/**
 * TMDB ids, for free, but only on demand. Plenty of FMHY sites key their routes
 * on TMDB (`/watch/movie/27205`) while our providers give IMDb. cinemeta's meta
 * endpoint carries `moviedb_id`, so one keyless request turns a search URL into a
 * pinpoint one. Deliberately NOT part of every resolution: callers pay for it
 * only when the chosen site needs it.
 */
export async function ensureTmdb(identity: Identity): Promise<Identity> {
  if (identity.type !== 'movie' && identity.type !== 'tv') return identity
  if (!identity.imdb || identity.tmdb !== undefined) return identity

  const kind = identity.type === 'movie' ? 'movie' : 'series'
  try {
    const data = await requestJson(`https://v3-cinemeta.strem.io/meta/${kind}/${identity.imdb}.json`)
    const meta = record(record(data)?.meta)
    const tmdb = integer(meta?.moviedb_id)
    if (tmdb !== undefined && tmdb > 0) identity.tmdb = tmdb
  } catch {
    // Enrichment is best-effort: an id-only resolution is still useful.
  }
  return identity
}

// ---------------------------------------------------------------------- cache

const memoryCache = new Map<string, Identity>()
const diskStates = new Map<string, DiskFile>()
const inflight = new Map<string, Promise<Identity>>()

let writeChain: Promise<void> = Promise.resolve()

/** Repo root, found by walking up from this module (works from `src/` and `dist/src/`). */
function packageRoot(): string {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(join(dir, 'package.json'))) return dir
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return process.cwd()
}

function cacheFile(): string {
  const override = process.env.FMHY_IDENTITY_CACHE?.trim()
  return override && override.length > 0
    ? override
    : join(packageRoot(), 'data', 'cache', 'identity.json')
}

/** `type:title:year:season:episode`; the title is URI-encoded so `:` is unambiguous. */
function cacheKey(type: ContentType, title: string, year?: number, season?: number, episode?: number): string {
  return [type, encodeURIComponent(titleKey(title)), year ?? '', season ?? '', episode ?? ''].join(':')
}

function isIdentity(value: unknown): value is Identity {
  const entry = record(value)
  return Boolean(
    entry &&
      typeof entry.type === 'string' &&
      typeof entry.title === 'string' &&
      typeof entry.source === 'string' &&
      typeof entry.proof === 'string',
  )
}

async function loadDisk(file: string): Promise<DiskFile> {
  const loaded = diskStates.get(file)
  if (loaded) return loaded

  const state: DiskFile = { version: CACHE_VERSION, entries: {} }
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
    const entries = record(record(parsed)?.entries)
    if (entries) {
      const now = Date.now()
      for (const [key, raw] of Object.entries(entries)) {
        const entry = record(raw)
        const at = entry?.at
        if (typeof at !== 'number' || now - at >= CACHE_TTL_MS) continue
        if (!isIdentity(entry?.identity)) continue
        state.entries[key] = { at, identity: entry.identity }
      }
    }
  } catch {
    // Missing, unreadable or corrupt: start empty, rewrite after the next hit.
  }

  diskStates.set(file, state)
  return state
}

function persist(file: string, state: DiskFile): Promise<void> {
  const payload = JSON.stringify(state)
  const run = writeChain.then(async () => {
    await mkdir(dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}.tmp`
    try {
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, file)
    } catch (error) {
      await unlink(tmp).catch(() => undefined)
      throw error
    }
  })
  // Keep the queue alive but never let one write poison the next.
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

async function remember(
  file: string,
  state: DiskFile,
  memoryKey: string,
  key: string,
  identity: Identity,
): Promise<void> {
  memoryCache.set(memoryKey, identity)
  state.entries[key] = { at: Date.now(), identity }
  // A read-only data dir must not fail a resolution.
  await persist(file, state).catch(() => undefined)
}

/** Clears every cache layer. Intended for tests and long-running hosts. */
export function clearIdentityCache(): void {
  memoryCache.clear()
  diskStates.clear()
  inflight.clear()
}

// ---------------------------------------------------------------------- resolve

function noMatchMessage(input: ReturnType<typeof normalizeInput>, attempts: ProviderAttempt[]): string {
  const suffix = input.year === undefined ? '' : ` (${input.year})`
  const tried = attempts.length
    ? attempts
        .map(({ provider, outcome, detail }) => `${provider}: ${outcome}${detail ? ` (${detail})` : ''}`)
        .join('; ')
    : 'no provider is configured for this type'

  return (
    `no provider matched '${input.title}'${suffix}; try adding a year or the content type ` +
    `(tried: ${tried})`
  )
}

async function resolve(input: ReturnType<typeof normalizeInput>): Promise<Identity> {
  const file = cacheFile()
  const key = cacheKey(input.type, input.title, input.year, input.season, input.episode)
  const memoryKey = `${file}\u0000${key}`

  const state = await loadDisk(file)
  const cached = state.entries[key]
  if (cached) {
    memoryCache.set(memoryKey, cached.identity)
    return cached.identity
  }

  const providers = providersFor(input.type)
  if (!providers.length) {
    const hint = isSearchOnlyType(input.type)
      ? `search the site for '${input.title}' directly instead of resolving an id. ` +
        'Keyless types are movie, tv, anime, manga, book, comic, music and software'
      : 'try movie, tv, anime, manga, book, comic, music or software'
    throw new IdentityError(
      'unsupported_type',
      `no identity provider is configured for type '${input.type}'; ${hint}`,
    )
  }

  const attempts: ProviderAttempt[] = []
  let fallback: Identity | undefined

  for (const provider of providers) {
    let candidates: Candidate[]
    try {
      candidates = await provider.run(input.title, input.type)
    } catch (error) {
      attempts.push({ provider: provider.name, outcome: 'failed', detail: describeError(error) })
      continue // One provider failing never aborts the chain.
    }

    if (!candidates.length) {
      attempts.push({ provider: provider.name, outcome: 'empty' })
      continue
    }
    attempts.push({
      provider: provider.name,
      outcome: 'ok',
      detail: `${candidates.length} candidate${candidates.length === 1 ? '' : 's'}`,
    })

    const picked = choose(candidates, input.title, input.year)
    if (!picked) continue

    const identity = toIdentity(input, picked)
    if (identity.proof === 'verified' || provider.authoritative) {
      await remember(file, state, memoryKey, key, identity)
      return identity
    }
    fallback ??= identity
  }

  if (fallback) {
    await remember(file, state, memoryKey, key, fallback)
    return fallback
  }

  throw new IdentityError('no_match', noMatchMessage(input, attempts), attempts)
}

/**
 * Resolve a title to the identifiers downstream resolvers need.
 *
 * @throws {IdentityError} when no provider has a plausible result, or the type
 *   has no configured provider. The message says what to change.
 */
export async function resolveIdentity(input: IdentityInput): Promise<Identity> {
  const normalized = normalizeInput(input)
  const file = cacheFile()
  const key = cacheKey(normalized.type, normalized.title, normalized.year, normalized.season, normalized.episode)
  const memoryKey = `${file}\u0000${key}`

  const memoryHit = memoryCache.get(memoryKey)
  if (memoryHit) return structuredClone(memoryHit)

  const pending = inflight.get(memoryKey)
  if (pending) return structuredClone(await pending)

  const work = resolve(normalized)
  inflight.set(memoryKey, work)
  try {
    return structuredClone(await work)
  } finally {
    inflight.delete(memoryKey)
  }
}
