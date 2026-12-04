/**
 * Corpus acquisition and caching.
 *
 * The authoritative source is fmhy/edit's markdown. Fetching it is a cold ~16s
 * operation, so this module is only ever called explicitly (CLI `doctor
 * --upstream` / first run), never from an MCP request path. Everything is
 * cached under `data/`: raw sources in `data/corpus/`, the parsed corpus in
 * `data/index.json` (the file the server and CLI read).
 */

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { gunzipSync, gzipSync } from 'node:zlib'

import { DEFAULT_PARSER_VERSION, parseMarkdown, readLinkAt } from './parse.js'
import type { Corpus, Entry, PageNode } from './types.js'

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'
const TIMEOUT_MS = 20_000

const TARBALL_URL = 'https://codeload.github.com/fmhy/edit/tar.gz/refs/heads/main'
const COMMITS_URL = 'https://api.github.com/repos/fmhy/edit/commits/main'
const RAW_BASE = 'https://raw.githubusercontent.com/fmhy/edit/main/'

/** Pages FMHY's own tooling excludes from entry extraction (scripts/generate-removed.js). */
const NON_ENTRY_PAGES = new Set([
  'index',
  'feedback',
  'posts',
  'sandbox',
  'startpage',
  'unsafe',
  'recently-removed',
])

const FALLBACK_PAGE_SLUGS = [
  'ai',
  'audio',
  'beginners-guide',
  'developer-tools',
  'downloading',
  'educational',
  'file-tools',
  'gaming',
  'gaming-tools',
  'image-tools',
  'internet-tools',
  'linux-macos',
  'misc',
  'mobile',
  'non-english',
  'privacy',
  'reading',
  'social-media-tools',
  'storage',
  'system-tools',
  'text-tools',
  'torrenting',
  'video',
  'video-tools',
]

// ---------------------------------------------------------------- paths

function readPackageName(dir: string): string | null {
  try {
    const raw = readFileSync(path.join(dir, 'package.json'), 'utf8')
    const parsed = JSON.parse(raw) as { name?: unknown }
    return typeof parsed.name === 'string' ? parsed.name : null
  } catch {
    return null
  }
}

/**
 * Locate the package root without assuming whether we are running from `src/`
 * (tsx, tests) or `dist/` (published). Walk up from this module looking for the
 * `fmhy-mcp` package.json first, then any package.json, so a monorepo parent or
 * an unrelated package.json in a parent directory cannot win over our own.
 */
function findPackageRoot(): string {
  const start = path.dirname(fileURLToPath(import.meta.url))
  const candidates: string[] = []
  let dir = start
  for (let i = 0; i < 8; i++) {
    candidates.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  for (const candidate of candidates) {
    if (readPackageName(candidate) === 'fmhy-mcp') return candidate
  }
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'package.json'))) return candidate
  }
  return process.cwd()
}

export const PACKAGE_ROOT = findPackageRoot()

const DATA_DIR = path.join(PACKAGE_ROOT, 'data')

/** The parsed corpus the CLI and server read. Absolute, so `stat()` is safe. */
export const CORPUS_FILE = path.join(DATA_DIR, 'index.json')

/** Compressed fallback shipped beside the plain index for smaller tarballs. */
export const CORPUS_GZ_FILE = `${CORPUS_FILE}.gz`

const CACHE_DIR = path.join(PACKAGE_ROOT, 'data', 'corpus')
const META_FILE = path.join(CACHE_DIR, 'meta.json')
const SOURCES_FILE = path.join(CACHE_DIR, 'sources.json')

/**
 * A failed network fetch is remembered briefly so a missing index does not turn
 * every tool call into another 20-second timeout. A user who runs `prepare`
 * in between is unaffected: only the in-process memo is short-lived.
 */
let lastFetchFailure: { at: number; error: string } | null = null
const FETCH_FAILURE_MEMO_MS = 60_000

interface CorpusMeta {
  etag: string | null
  sourceSha: string
  fetchedAt: string
  path: 'tarball' | 'raw'
}

// ---------------------------------------------------------------- tar

export interface TarFile {
  path: string
  data: Buffer
}

function readCString(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end)
  const nul = slice.indexOf(0)
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8')
}

function isZeroBlock(block: Buffer): boolean {
  for (const byte of block) if (byte !== 0) return false
  return true
}

function tarEntries(tar: Buffer): TarFile[] {
  const files: TarFile[] = []
  let offset = 0
  /** Path from a PAX (`x`) or GNU long-name (`L`) header for the next entry. */
  let pendingName: string | undefined

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512)
    if (isZeroBlock(header)) break

    const name = readCString(header, 0, 100)
    const prefix = readCString(header, 345, 500)
    const isUstar = readCString(header, 257, 262) === 'ustar'
    const type = String.fromCharCode(header[156] ?? 0)
    const sizeField = readCString(header, 124, 136).trim()
    const size = sizeField ? Number.parseInt(sizeField, 8) : 0
    if (!Number.isFinite(size) || size < 0) break

    const dataStart = offset + 512
    const dataEnd = Math.min(dataStart + size, tar.length)
    const next = dataStart + Math.ceil(size / 512) * 512

    if (type === 'L') {
      pendingName = readCString(tar, dataStart, dataEnd)
    } else if (type === 'x' || type === 'g') {
      const body = tar.subarray(dataStart, dataEnd).toString('utf8')
      const paxPath = /(?:^|\n)\d+ path=([^\n]*)/.exec(body)
      if (paxPath && type === 'x') pendingName = paxPath[1]
    } else if (type === '0' || type === '\0' || type === '7') {
      const full = pendingName ?? (isUstar && prefix ? `${prefix}/${name}` : name)
      files.push({ path: full, data: tar.subarray(dataStart, dataEnd) })
      pendingName = undefined
    } else {
      pendingName = undefined
    }

    offset = next
  }
  return files
}

/** Parse a `.tar.gz` buffer. Falls back to plain tar when the body was already decoded. */
export function untarGz(buffer: Buffer): TarFile[] {
  let tar = buffer
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) {
    tar = gunzipSync(buffer)
  }
  return tarEntries(tar)
}

function relativeDocsPath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, '/').replace(/^\.\//, '')
  const relative = normalized.startsWith('docs/')
    ? normalized
    : normalized.slice(normalized.indexOf('/') + 1)
  if (/^docs\/[^/]+\.md$/.test(relative)) return relative
  if (/^docs\/\.vitepress\/notes\/[^/]+\.md$/.test(relative)) return relative
  if (relative === 'docs/.vitepress/added-dates.json') return relative
  return null
}

/** Keep only the files the corpus needs: docs pages, critical notes, added dates. */
export function selectSources(files: TarFile[]): Map<string, string> {
  const sources = new Map<string, string>()
  for (const file of files) {
    const relative = relativeDocsPath(file.path)
    if (!relative) continue
    sources.set(relative, file.data.toString('utf8'))
  }
  return sources
}

// ---------------------------------------------------------------- network

function log(message: string): void {
  // stdout is the MCP protocol channel; diagnostics belong on stderr.
  console.error(`[fmhy] ${message}`)
}

async function httpGet(url: string, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, accept: '*/*', ...headers },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
}

async function requestTarball(etag: string | null): Promise<{
  notModified: boolean
  status: number
  buffer: Buffer | null
  etag: string | null
}> {
  const headers: Record<string, string> = {}
  if (etag) headers['if-none-match'] = etag
  const res = await httpGet(TARBALL_URL, headers)
  const nextEtag = res.headers.get('etag') ?? etag
  if (res.status === 304) {
    return { notModified: true, status: 304, buffer: null, etag: nextEtag }
  }
  if (!res.ok) {
    return { notModified: false, status: res.status, buffer: null, etag: nextEtag }
  }
  return {
    notModified: false,
    status: res.status,
    buffer: Buffer.from(await res.arrayBuffer()),
    etag: nextEtag,
  }
}

async function fetchRawSources(): Promise<Map<string, string>> {
  const sources = new Map<string, string>()

  const pages = await Promise.all(
    FALLBACK_PAGE_SLUGS.map(async (slug) => {
      const res = await httpGet(`${RAW_BASE}docs/${slug}.md`)
      if (!res.ok) throw new Error(`HTTP ${res.status} for docs/${slug}.md`)
      return [`docs/${slug}.md`, await res.text()] as const
    }),
  )
  for (const [file, text] of pages) sources.set(file, text)

  const dates = await httpGet(`${RAW_BASE}docs/.vitepress/added-dates.json`).catch(() => null)
  if (dates?.ok) {
    sources.set('docs/.vitepress/added-dates.json', await dates.text())
  }

  // Fetch exactly the critical notes the pages reference; no hardcoded list.
  const referenced = new Set<string>()
  for (const text of sources.values()) {
    for (const match of text.matchAll(/\/notes\/([A-Za-z0-9._-]+-critical\.md)/g)) {
      referenced.add(match[1]!)
    }
  }
  await Promise.all(
    [...referenced].map(async (file) => {
      const res = await httpGet(`${RAW_BASE}docs/.vitepress/notes/${file}`).catch(() => null)
      if (res?.ok) sources.set(`docs/.vitepress/notes/${file}`, await res.text())
    }),
  )

  return sources
}

async function upstreamSha(): Promise<string | null> {
  try {
    const res = await httpGet(COMMITS_URL, {
      accept: 'application/vnd.github+json',
    })
    if (!res.ok) return null
    const body = (await res.json()) as { sha?: unknown }
    return typeof body.sha === 'string' && body.sha.length > 0 ? body.sha : null
  } catch {
    return null
  }
}

async function resolveSourceSha(
  tarball: Buffer | undefined,
  sources: Map<string, string>,
): Promise<string> {
  const apiSha = await upstreamSha()
  if (apiSha) return apiSha
  const hash = createHash('sha256')
  if (tarball) {
    hash.update(tarball)
  } else {
    for (const file of [...sources.keys()].sort()) {
      hash.update(file)
      hash.update(sources.get(file) ?? '')
    }
  }
  log('GitHub commits API unavailable; using sha256 of the downloaded sources')
  return hash.digest('hex')
}

// ---------------------------------------------------------------- build

function normalizeName(name: string): string {
  return name
    .replace(/[\u2060\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
}

function normalizeUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.pathname !== '/') url.pathname = url.pathname.replace(/\/+$/, '') || '/'
    return url.href
  } catch {
    return value
  }
}

function reduceLinks(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[') {
      const link = readLinkAt(text, i)
      if (link) {
        out += link.label
        i = link.end - 1
        continue
      }
    }
    out += text[i]!
  }
  return out
}

/** Names listed in unsafe.md / recently-removed.md bullets (`Name - reason`). */
function namesFromList(markdown: string): Set<string> {
  const names = new Set<string>()
  for (const line of markdown.replace(/[\u2060\u200B-\u200D\uFEFF]/g, '').split('\n')) {
    if (!line.startsWith('* ')) continue
    const body = line.slice(2).trim()
    const separator = /\s+[-\u2013\u2014]\s+/.exec(body)
    const head = separator ? body.slice(0, separator.index) : body
    for (const part of reduceLinks(head).split(/\s*\/\s*/)) {
      const name = part.replace(/^\*+|\*+$/g, '').trim()
      if (!name) continue
      names.add(normalizeName(name))
      const withoutParen = name.replace(/\s*\([^)]*\)\s*$/, '').trim()
      if (withoutParen && withoutParen !== name) names.add(normalizeName(withoutParen))
    }
  }
  return names
}

function titleCase(slug: string): string {
  return slug
    .split('-')
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ')
}

function criticalNotesFromSources(sources: Map<string, string>): {
  byFile: Map<string, string>
  byName: Map<string, string>
} {
  const byFile = new Map<string, string>()
  const byName = new Map<string, string>()
  for (const [file, content] of sources) {
    const match = /^docs\/\.vitepress\/notes\/(.+)\.md$/.exec(file)
    if (!match) continue
    const name = match[1]!
    if (!name.endsWith('-critical')) continue
    byFile.set(`${name}.md`, content)
    byName.set(normalizeName(name.slice(0, -'-critical'.length)).replace(/[^a-z0-9]+/g, ''), content)
  }
  return { byFile, byName }
}

function addedDatesFromSources(sources: Map<string, string>): Map<string, string> {
  const dates = new Map<string, string>()
  const raw = sources.get('docs/.vitepress/added-dates.json')
  if (!raw) return dates
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return dates
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return dates
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value !== 'string' || !value) continue
    if (!key.includes('|')) continue
    dates.set(key, value)
  }
  return dates
}

export function buildCorpus(
  sources: Map<string, string>,
  sourceSha: string,
  fetchedAt: string,
  parserVersion: string = DEFAULT_PARSER_VERSION,
): Corpus {
  const addedDates = addedDatesFromSources(sources)
  const { byFile, byName } = criticalNotesFromSources(sources)

  const pages: PageNode[] = []
  const entries: Entry[] = []
  const quarantine: string[] = []

  const pageFiles = [...sources.keys()]
    .filter((file) => /^docs\/[^/]+\.md$/.test(file))
    .sort()

  for (const file of pageFiles) {
    const slug = file.slice('docs/'.length, -'.md'.length)
    if (NON_ENTRY_PAGES.has(slug)) continue
    const markdown = sources.get(file) ?? ''
    const parsed = parseMarkdown(markdown, {
      page: slug,
      sourceSha,
      parserVersion,
    })

    const page: PageNode = {
      slug,
      title: parsed.sections.find((section) => section.depth === 1)?.heading ?? titleCase(slug),
      description: '',
      sections: parsed.sections,
      notes: parsed.notes,
    }
    pages.push(page)
    entries.push(...parsed.entries)
    quarantine.push(...parsed.quarantine)
  }

  // Attach metadata after parsing: critical notes are keyed by the note file an
  // entry links to, which is more reliable than guessing from the filename.
  for (const entry of entries) {
    const refs = [...entry.alternates, ...entry.metaLinks]
    let critical: string | undefined
    for (const ref of refs) {
      const match = /\/notes\/([^/?#]+\.md)/.exec(ref.url)
      if (match && byFile.has(match[1]!)) {
        critical = byFile.get(match[1]!)
        break
      }
    }
    if (!critical) {
      const key = normalizeName(entry.name).replace(/[^a-z0-9]+/g, '')
      critical = byName.get(key)
    }
    if (critical) entry.criticalNote = critical

    const added = addedDates.get(`${entry.page}.md|${normalizeUrl(entry.primaryUrl)}`)
    if (added) entry.addedAt = added
  }

  const unsafeSource = sources.get('docs/unsafe.md')
  if (unsafeSource) {
    const unsafe = namesFromList(unsafeSource)
    for (const entry of entries) {
      if (unsafe.has(normalizeName(entry.name))) entry.unsafe = true
    }
  }

  const removedSource =
    sources.get('docs/recently-removed.md') ?? sources.get('docs/.vitepress/recently-removed.md')
  if (removedSource) {
    const removed = namesFromList(removedSource)
    for (const entry of entries) {
      if (removed.has(normalizeName(entry.name))) entry.removed = true
    }
  }

  return {
    sourceSha,
    fetchedAt,
    parserVersion,
    pages,
    entries,
    quarantine,
  }
}

// ---------------------------------------------------------------- persistence

async function readJson<T>(file: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as T
  } catch {
    return null
  }
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, JSON.stringify(value), 'utf8')
  await rename(temp, file)
}

async function writeFileAtomic(file: string, value: Buffer | string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.tmp`
  await writeFile(temp, value)
  await rename(temp, file)
}

async function readMeta(): Promise<CorpusMeta | null> {
  const meta = await readJson<Partial<CorpusMeta>>(META_FILE)
  if (!meta || typeof meta.sourceSha !== 'string') return null
  return {
    etag: typeof meta.etag === 'string' ? meta.etag : null,
    sourceSha: meta.sourceSha,
    fetchedAt: typeof meta.fetchedAt === 'string' ? meta.fetchedAt : '',
    path: meta.path === 'raw' ? 'raw' : 'tarball',
  }
}

async function persist(sources: Map<string, string>, corpus: Corpus, meta: CorpusMeta): Promise<void> {
  await mkdir(CACHE_DIR, { recursive: true })
  await writeJsonAtomic(SOURCES_FILE, {
    fetchedAt: meta.fetchedAt,
    path: meta.path,
    files: Object.fromEntries(sources),
  })
  await writeJsonAtomic(META_FILE, meta)
  await writeCorpusFiles(corpus)
}

/** Write `data/index.json` and its gzipped twin. */
export async function writeCorpusFiles(
  corpus: Corpus,
  targets: { plain?: string; gz?: string } = {},
): Promise<void> {
  const plain = targets.plain ?? CORPUS_FILE
  const gz = targets.gz ?? (targets.plain ? `${targets.plain}.gz` : CORPUS_GZ_FILE)
  const json = JSON.stringify(corpus)
  await writeFileAtomic(plain, json)
  await writeFileAtomic(gz, gzipSync(Buffer.from(json, 'utf8'), { level: 9 }))
}

function assertCorpusShape(parsed: unknown, file: string): Corpus {
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as Corpus).entries) ||
    !Array.isArray((parsed as Corpus).pages)
  ) {
    throw new Error(`Corpus at ${file} has the wrong shape. Delete it and re-run \`npm run drift\`.`)
  }
  return parsed as Corpus
}

function parseCorpus(raw: string, file: string): Corpus {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error(`Corpus at ${file} is not valid JSON. Delete it and re-run \`npm run drift\`.`)
  }
  return assertCorpusShape(parsed, file)
}

/** Read a corpus JSON from an explicit path. Exported so tests need no network. */
export async function readCorpusFile(file: string): Promise<Corpus> {
  let raw: string
  try {
    raw = await readFile(file, 'utf8')
  } catch {
    throw new Error(
      `No corpus at ${file}. Build it with \`npm run drift\` (or fetchCorpus()) before starting the server.`,
    )
  }
  return parseCorpus(raw, file)
}

/** Read a gzipped corpus from an explicit path. Exported so tests need no network. */
export async function readCorpusGzFile(file: string): Promise<Corpus> {
  let buffer: Buffer
  try {
    buffer = await readFile(file)
  } catch {
    throw new Error(`No corpus at ${file}.`)
  }
  let raw: string
  try {
    raw = gunzipSync(buffer).toString('utf8')
  } catch {
    throw new Error(`Corpus at ${file} is not valid gzip data. Delete it and re-run \`fmhy-mcp prepare\`.`)
  }
  return parseCorpus(raw, file)
}

// ---------------------------------------------------------------- public API

/**
 * Fetch, parse and cache the upstream corpus.
 *
 * Never throws for a network failure as long as a parsed corpus exists on disk:
 * the cached copy is returned. Throws {@link CorpusUnavailableError} only when
 * every source fails and there is nothing cached, because the alternative is
 * silently serving an empty wiki.
 *
 * `ignoreOffline` bypasses `FMHY_OFFLINE=1`. The CLI verbs that exist to fetch
 * (`prepare`, `refresh`) set it, so an environment exported for a server run
 * does not silently disable an explicit network command.
 */
export async function fetchCorpus(opts: { force?: boolean; ignoreOffline?: boolean } = {}): Promise<Corpus> {
  const started = Date.now()
  const force = opts.force === true
  const parserVersion = DEFAULT_PARSER_VERSION
  const meta = await readMeta()
  const cached = () => readLocalCorpusQuiet()

  if (process.env.FMHY_OFFLINE === '1' && !opts.ignoreOffline) {
    throw new CorpusUnavailableError('network access disabled by FMHY_OFFLINE=1')
  }

  if (lastFetchFailure && Date.now() - lastFetchFailure.at < FETCH_FAILURE_MEMO_MS) {
    throw new CorpusUnavailableError(`recent fetch failure: ${lastFetchFailure.error}`)
  }

  try {
    const first = await requestTarball(force ? null : (meta?.etag ?? null))
    if (first.notModified) {
      const corpus = await cached()
      // A 304 means the *source* is unchanged, not that our parser is. If the
      // parser changed, the cached parse is stale and must be rebuilt from the
      // cached markdown, or a parser fix would never reach an installed user.
      if (corpus && corpus.parserVersion === parserVersion) {
        lastFetchFailure = null
        log(`upstream unchanged (304); served cached corpus in ${Date.now() - started}ms`)
        return corpus
      }
      if (corpus) {
        log(
          `upstream unchanged (304) but parser is ${parserVersion} (cached ${corpus.parserVersion}); re-parsing cached markdown`,
        )
      } else {
        log('upstream returned 304 but no parsed corpus is cached; re-fetching unconditionally')
      }
    }

    let tarball = first.buffer
    let etag = first.etag
    if (!tarball) {
      const retry = await requestTarball(null)
      if (!retry.buffer) throw new Error(`tarball HTTP ${retry.status}`)
      tarball = retry.buffer
      etag = retry.etag
    }

    const sources = selectSources(untarGz(tarball))
    if (sources.size === 0) throw new Error('tarball contained no docs')

    const fetchedAt = new Date().toISOString()
    const sourceSha = await resolveSourceSha(tarball, sources)
    const corpus = buildCorpus(sources, sourceSha, fetchedAt)
    await persist(sources, corpus, { etag, sourceSha, fetchedAt, path: 'tarball' })
    lastFetchFailure = null
    log(
      `tarball: ${corpus.pages.length} pages, ${corpus.entries.length} entries, ` +
        `${corpus.quarantine.length} quarantined in ${Date.now() - started}ms`,
    )
    return corpus
  } catch (error) {
    log(`tarball path failed (${error instanceof Error ? error.message : String(error)}); using raw files`)
    try {
      const sources = await fetchRawSources()
      const fetchedAt = new Date().toISOString()
      const sourceSha = await resolveSourceSha(undefined, sources)
      const corpus = buildCorpus(sources, sourceSha, fetchedAt)
      await persist(sources, corpus, {
        etag: meta?.etag ?? null,
        sourceSha,
        fetchedAt,
        path: 'raw',
      })
      lastFetchFailure = null
      log(
        `raw: ${corpus.pages.length} pages, ${corpus.entries.length} entries, ` +
          `${corpus.quarantine.length} quarantined in ${Date.now() - started}ms`,
      )
      return corpus
    } catch (fallbackError) {
      const stale = await cached()
      if (stale) {
        log('both fetch paths failed; serving the cached corpus')
        return stale
      }
      const detail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
      lastFetchFailure = { at: Date.now(), error: detail }
      throw new CorpusUnavailableError(`both fetch paths failed: ${detail}`)
    }
  }
}

/** User-facing wording for a corpus that could not be loaded by any route. */
export const CORPUS_UNAVAILABLE_MESSAGE =
  'I could not load the FMHY index; run `npx fmhy-mcp prepare` once with internet'

/**
 * Typed failure for the layered loader. `message` is the only field that ever
 * reaches a tool result, and it is a plain sentence: never an absolute path,
 * never a stack trace, never the word "MISSING".
 */
export class CorpusUnavailableError extends Error {
  readonly code = 'corpus_unavailable' as const
  /** Diagnostic detail for stderr/logs only. Never render this to a user. */
  readonly detail: string

  constructor(detail: string) {
    super(CORPUS_UNAVAILABLE_MESSAGE)
    this.name = 'CorpusUnavailableError'
    this.detail = detail
  }
}

export function isCorpusUnavailableError(value: unknown): value is CorpusUnavailableError {
  return value instanceof CorpusUnavailableError
}

async function readFirstAvailable(
  sources: Array<{ file: string; read: (file: string) => Promise<Corpus> }>,
): Promise<{ corpus: Corpus; from: string } | null> {
  const attempts: string[] = []
  for (const source of sources) {
    try {
      const corpus = await source.read(source.file)
      return { corpus, from: source.file }
    } catch (error) {
      attempts.push(`${source.file}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (attempts.length && process.env.FMHY_DEBUG === '1') {
    log(`no local corpus loaded (${attempts.join(' | ')})`)
  }
  return null
}

/** Local corpus from whichever shipped file exists; used for cache fallbacks. */
async function readLocalCorpusQuiet(): Promise<Corpus | null> {
  for (const [file, read] of [
    [CORPUS_FILE, readCorpusFile],
    [CORPUS_GZ_FILE, readCorpusGzFile],
  ] as const) {
    try {
      return await read(file)
    } catch {
      // try the next location
    }
  }
  return null
}

/**
 * Load the corpus that ships beside the package.
 *
 * Order: plain `data/index.json` → `data/index.json.gz` → network fetch. Only if
 * all three fail does it throw, and then it throws a {@link CorpusUnavailableError}
 * whose message is a plain sentence a non-technical user can act on.
 *
 * Set `FMHY_OFFLINE=1` to skip the network step (useful in tests and cleanrooms
 * that must prove the shipped files alone are enough).
 */
export async function loadBundledCorpus(
  opts: { plain?: string; gz?: string; allowNetwork?: boolean } = {},
): Promise<Corpus> {
  const plain = opts.plain ?? CORPUS_FILE
  const gz = opts.gz ?? CORPUS_GZ_FILE
  const allowNetwork = opts.allowNetwork ?? process.env.FMHY_OFFLINE !== '1'

  const loaded = await readFirstAvailable([
    { file: plain, read: readCorpusFile },
    { file: gz, read: readCorpusGzFile },
  ])
  if (loaded) return loaded.corpus

  if (!allowNetwork) {
    throw new CorpusUnavailableError(
      `no corpus at the shipped locations (${plain}, ${gz}); network fallback disabled`,
    )
  }

  try {
    log('no shipped index found; fetching the corpus from upstream')
    return await fetchCorpus()
  } catch (error) {
    throw new CorpusUnavailableError(
      `no corpus at the shipped locations, and the network fetch failed: ` +
        (error instanceof Error ? error.message : String(error)),
    )
  }
}
