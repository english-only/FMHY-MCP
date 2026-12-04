/**
 * Site introspection — all over plain HTTP.
 *
 * Three questions, answered without a browser:
 *   1. What kind of site is this, and which route templates does it expose?
 *   2. Can it serve downloads, according to its own bundle and HTML?
 *   3. Given an identity, which URL on the site most likely points at that title?
 *
 * Nothing here renders JavaScript. When the answer needs rendering we say
 * `unknown` / `constructed` and hand the caller a URL for a browser, rather than
 * guessing. Every verdict carries the evidence that produced it.
 *
 * Contract: `./types.js`. Cache: `data/cache/sites/{domain}.json`.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { IdentityError, isSearchOnlyType, resolveIdentity } from './identity.js'
import type { IdentityInput } from './identity.js'
import { confirmByRender, describeRender } from './render.js'

import type {
  ArchetypeName,
  CapabilityKind,
  CapabilitySignal,
  CapabilityVerdict,
  ContentType,
  Identity,
  Proof,
  ResolveCandidate,
  ResolveResult,
  SiteProfile,
} from './types.js'

// ---------------------------------------------------------------- constants

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

const TIMEOUT_MS = 20_000
const MAX_CONCURRENCY_PER_DOMAIN = 4
const MAX_HTML_BYTES = 2_000_000
const MAX_BUNDLE_BYTES = 8 * 1024 * 1024
const MAX_BUNDLES = 12
const MAX_CANDIDATES = 32
const MAX_VERIFY = 8

/** Hosts that ship analytics/tag-manager/Cast shims, never app routes. */
const ANALYTICS_HOST_RE =
  /(?:^|\.)(?:googletagmanager\.com|google-analytics\.com|googlesyndication\.com|doubleclick\.net|gstatic\.com|google\.com|facebook\.net|hotjar\.com|segment\.(?:com|io)|sentry\.io|clarity\.ms|plausible\.io|umami\.is|matomo\.cloud|posthog\.com|cloudflareinsights\.com|cdn\.jsdelivr\.net\/npm\/@?[^/]*\/analytics)/i

const ASSET_EXT_RE =
  /\.(?:js|mjs|cjs|css|map|png|jpe?g|gif|svg|webp|avif|ico|bmp|json|xml|txt|woff2?|ttf|otf|eot|mp4|m4v|webm|mkv|mp3|ogg|wav|m3u8|mpd|vtt|srt|pdf|zip)$/i

const SKIP_PATH_RE =
  /^\/(?:_next|assets|static|api|cdn|fonts?|\.well-known|favicon|manifest|robots)(?:\/|$)/i

const CONTENT_PREFIX_RE =
  /^\/(?:watch|stream|embed|play|player|movie|movies|film|films|tv|show|shows|series|episode|episodes|anime|manga|manhwa|book|books|read|music|song|songs|album|game|games|title|titles|detail|details|info|view|media|download|downloads|search|discover|browse|library|person|people|company)(?:\/|$)/i

const QUOTED_PATH_RE = /["'`](\/[A-Za-z0-9\-_.$~%:{}]*(?:\/[A-Za-z0-9\-_.$~%:{}]*)*)["'`]/g

const BLOCKING_STATUS = new Set([401, 403, 429, 451, 503])

const NOT_FOUND_RE =
  /page not found|no results found|title not found|content not found|not available in your (?:country|region)|this (?:title|page) (?:is|was) not/i

/** Anti-bot walls that serve 200 with prose. Not a page, so never a "no". */
const CHALLENGE_RE =
  /anubis|within\.website|making sure you.{0,4}re not a bot|just a moment|cf-challenge|cf_chl|enable javascript and cookies|attention required|captcha-delivery|ddos-guard|checking your browser|verify(?:ing)? you are (?:a )?human/i

// ---------------------------------------------------------------- http

interface HttpResult {
  ok: boolean
  status: number
  body: string
  finalUrl: string
  contentType: string
  ms: number
  error?: string
}

/**
 * How much of the site's JavaScript we actually read. `complete: false` means a
 * "no download signals" verdict would be a guess, so the verdict becomes unknown.
 */
interface BundleCoverage {
  requested: number
  selected: number
  fetched: number
  failed: number
  truncated: boolean
  cappedBytes: boolean
  complete: boolean
}

interface BundleResult {
  text: string
  coverage: BundleCoverage
}

interface DomainSlot {
  active: number
  waiters: Array<() => void>
}

const slots = new Map<string, DomainSlot>()

/**
 * Max 4 in-flight requests per host. A released slot is handed straight to the
 * next waiter instead of being decremented, so the counter cannot drift.
 */
function domainSlot(domain: string, fn: () => Promise<HttpResult>): Promise<HttpResult> {
  let slot = slots.get(domain)
  if (!slot) {
    slot = { active: 0, waiters: [] }
    slots.set(domain, slot)
  }
  const current = slot

  const run = async (): Promise<HttpResult> => {
    try {
      return await fn()
    } finally {
      const next = current.waiters.shift()
      if (next) next()
      else current.active -= 1
    }
  }

  if (current.active < MAX_CONCURRENCY_PER_DOMAIN) {
    current.active += 1
    return run()
  }
  return new Promise<HttpResult>((resolve) => {
    current.waiters.push(() => resolve(run()))
  })
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return url
  }
}

async function httpGet(
  url: string,
  options: { maxBytes?: number } = {},
): Promise<HttpResult> {
  const started = Date.now()
  const maxBytes = options.maxBytes ?? MAX_HTML_BYTES
  return domainSlot(hostOf(url), async () => {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
          'user-agent': UA,
          accept:
            'text/html,application/xhtml+xml,application/javascript,text/javascript,*/*;q=0.8',
          'accept-language': 'en-US,en;q=0.9',
        },
      })
      const raw = await res.text()
      const body = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw
      return {
        ok: res.ok,
        status: res.status,
        body,
        finalUrl: res.url || url,
        contentType: res.headers.get('content-type') ?? '',
        ms: Date.now() - started,
      }
    } catch (error) {
      return {
        ok: false,
        status: 0,
        body: '',
        finalUrl: url,
        contentType: '',
        ms: Date.now() - started,
        error: error instanceof Error ? error.message : String(error),
      }
    }
  })
}

// ---------------------------------------------------------------- hashing / cache

function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function repoRoot(): string {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

function cacheDir(): string {
  const override = process.env.FMHY_SITES_CACHE_DIR
  return override && override.trim() ? override : join(repoRoot(), 'data', 'cache', 'sites')
}

function profilePath(domain: string): string {
  const safe = domain.replace(/[^a-zA-Z0-9.-]/g, '_').slice(0, 180) || 'invalid'
  return join(cacheDir(), `${safe}.json`)
}

function isProfile(value: unknown): value is SiteProfile {
  if (!value || typeof value !== 'object') return false
  const p = value as Partial<SiteProfile>
  return (
    typeof p.domain === 'string' &&
    typeof p.archetype === 'string' &&
    typeof p.artifactHash === 'string' &&
    typeof p.detectedAt === 'string' &&
    Array.isArray(p.bundles) &&
    Array.isArray(p.routes) &&
    Array.isArray(p.archetypeTemplates) &&
    typeof p.softHost === 'boolean'
  )
}

const memoProfiles = new Map<string, SiteProfile>()
const memoVerdicts = new Map<string, CapabilityVerdict>()

/** Drop in-memory caches (disk is untouched). Useful for tests and long-lived agents. */
export function clearSiteCache(): void {
  memoProfiles.clear()
  memoVerdicts.clear()
  slots.clear()
}

async function readCachedProfile(domain: string): Promise<SiteProfile | null> {
  try {
    const text = await readFile(profilePath(domain), 'utf8')
    const parsed: unknown = JSON.parse(text)
    return isProfile(parsed) ? parsed : null
  } catch {
    return null
  }
}

async function writeCachedProfile(profile: SiteProfile): Promise<void> {
  try {
    const file = profilePath(profile.domain)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, `${JSON.stringify(profile, null, 2)}\n`, 'utf8')
  } catch {
    // A read-only filesystem must not break resolution; the memo still works.
  }
}

// ---------------------------------------------------------------- urls

interface Target {
  domain: string
  origin: string
}

function parseTarget(input: string): Target | null {
  const raw = input.trim()
  if (!raw) return null
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw)?.[1]?.toLowerCase()
  const withScheme = scheme ? raw : `https://${raw}`
  try {
    const url = new URL(withScheme)
    if (!url.hostname) return null
    const domain = url.hostname.toLowerCase().replace(/\.$/, '')
    const protocol = scheme === 'http' ? 'http' : 'https'
    return { domain, origin: `${protocol}://${domain}` }
  } catch {
    return null
  }
}

function originFor(domain: string): string {
  return `https://${domain}`
}

function emptyProfile(domain: string): SiteProfile {
  return {
    domain,
    archetype: 'unknown',
    detectedAt: new Date().toISOString(),
    artifactHash: sha256(''),
    archetypeTemplates: [],
    bundles: [],
    routes: [],
    softHost: false,
  }
}

// ---------------------------------------------------------------- bundle + route extraction

function collectBundleUrls(html: string, baseUrl: string): string[] {
  const found = new Set<string>()
  // Only real <script> tags: an inline script that does `s.src = 'https://ads…'`
  // is not an app bundle, and pulling it in would poison the artifact hash.
  for (const tag of html.matchAll(/<script\b[^>]*>/gi)) {
    const src = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'<>`]+))/i.exec(tag[0])
    const value = (src?.[1] ?? src?.[2] ?? src?.[3] ?? '').trim()
    if (!value || value.startsWith('data:') || value.startsWith('blob:')) continue
    let absolute: string
    try {
      absolute = new URL(value, baseUrl).href
    } catch {
      continue
    }
    const host = hostOf(absolute)
    if (ANALYTICS_HOST_RE.test(host)) continue
    if (ANALYTICS_HOST_RE.test(absolute)) continue
    try {
      const pathname = new URL(absolute).pathname
      if (!/\.(?:js|mjs|cjs)$/i.test(pathname)) continue
    } catch {
      continue
    }
    found.add(absolute)
  }
  return [...found]
}

async function fetchBundles(urls: string[]): Promise<BundleResult> {
  const unique = [...new Set(urls)]
  if (!unique.length) {
    return {
      text: '',
      coverage: {
        requested: 0,
        selected: 0,
        fetched: 0,
        failed: 0,
        truncated: false,
        cappedBytes: false,
        complete: true,
      },
    }
  }

  const selected = unique.slice(0, MAX_BUNDLES)
  const results = await Promise.all(
    selected.map((url) => httpGet(url, { maxBytes: MAX_BUNDLE_BYTES })),
  )

  const chunks: string[] = []
  let total = 0
  let fetched = 0
  let failed = 0
  let cappedBytes = false

  for (const result of results) {
    if (!result.ok || !result.body) {
      failed += 1
      continue
    }
    if (/text\/html/i.test(result.contentType)) {
      failed += 1
      continue
    }
    fetched += 1
    const remaining = MAX_BUNDLE_BYTES - total
    if (remaining <= 0) {
      cappedBytes = true
      break
    }
    if (result.body.length > remaining) {
      cappedBytes = true
      chunks.push(result.body.slice(0, remaining))
      total = MAX_BUNDLE_BYTES
      break
    }
    chunks.push(result.body)
    total += result.body.length
  }

  const truncated = unique.length > selected.length
  return {
    text: chunks.join('\n'),
    coverage: {
      requested: unique.length,
      selected: selected.length,
      fetched,
      failed,
      truncated,
      cappedBytes,
      complete: !truncated && failed === 0 && !cappedBytes,
    },
  }
}

function isKnownParam(name: string): boolean {
  const key = name.toLowerCase()
  return (
    key === 'id' ||
    key === 'imdb' ||
    key === 'tmdb' ||
    key === 'anilist' ||
    key === 'mal' ||
    key === 'slug' ||
    key === 'season' ||
    key === 'episode' ||
    key === 's' ||
    key === 'ep' ||
    key === 'e' ||
    key === 'q' ||
    key === 'query' ||
    key === 'term' ||
    key.endsWith('id')
  )
}

function normalizeRoutePath(raw: string): string | null {
  let path = raw.trim()
  if (!path.startsWith('/')) return null
  path = path.replace(/\$\{([^}]*)\}/g, (_whole, expression: string) => {
    const name = expression.trim()
    return /^[A-Za-z_$][\w$]*$/.test(name) ? `:${name}` : ':id'
  })
  path = path.split(/[?#]/)[0] ?? path
  if (path.length < 2 || path.length > 80) return null
  if (/\/\//.test(path) || /\.\./.test(path) || /\s/.test(path)) return null
  if (/^\/\./.test(path)) return null
  if (/[{}]/.test(path)) return null
  if (ASSET_EXT_RE.test(path)) return null
  if (SKIP_PATH_RE.test(path)) return null

  // A route must start with a literal segment. `/:G/:id` or `/:id/:id` comes from
  // minified router tables and cannot be filled honestly.
  const firstSegment = path.split('/')[1]
  if (!firstSegment || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(firstSegment)) return null
  const params = [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)]
    .map((match) => match[1])
    .filter((name): name is string => Boolean(name))
  if (new Set(params).size !== params.length) return null
  if (!params.every(isKnownParam)) return null

  if (!CONTENT_PREFIX_RE.test(path) && !path.includes(':')) return null
  if (path.length > 1) path = path.replace(/\/+$/, '')
  return path || null
}

function nextRouteToTemplate(raw: string): string | null {
  let path = raw.replace(/^\/+/, '')
  path = path.replace(/^(?:pages|app)\//, '')
  path = path.replace(/-[a-z0-9]{5,}$/i, '')
  path = path.replace(
    /\/(?:page|layout|template|loading|error|not-found|route)$/i,
    '',
  )
  path = path.replace(/^(?:page|layout|template|loading|error|not-found|route)$/i, '')
  if (!path || /^(?:_app|_document|_error|_middleware)$/.test(path)) return null
  path = path.replace(/\[{1,2}\.\.\.([A-Za-z0-9_]+)\]{1,2}/g, ':$1')
  path = path.replace(/\[([A-Za-z0-9_]+)\]/g, ':$1')
  return normalizeRoutePath(`/${path}`)
}

function routesFromNext(text: string): string[] {
  const out = new Set<string>()
  for (const match of text.matchAll(/"page"\s*:\s*"(\/[^"?]*)"/g)) {
    const page = match[1]
    if (!page) continue
    const template = nextRouteToTemplate(page.replace(/^\//, ''))
    if (template) out.add(template)
  }
  for (const match of text.matchAll(
    /_next\/static\/chunks\/(?:pages|app)\/([A-Za-z0-9_\-./[\]]+?)\.js/g,
  )) {
    const chunk = match[1]
    if (!chunk) continue
    const template = nextRouteToTemplate(chunk)
    if (template) out.add(template)
  }
  return [...out]
}

function extractRoutes(bundleText: string, html: string): string[] {
  const out = new Set<string>()
  for (const source of [bundleText, html]) {
    if (!source) continue
    for (const match of source.matchAll(QUOTED_PATH_RE)) {
      const raw = match[1]
      if (!raw) continue
      const route = normalizeRoutePath(raw)
      if (route) out.add(route)
    }
    for (const route of routesFromNext(source)) out.add(route)
  }
  return [...out].sort()
}

function findSearchTemplate(html: string, bundleText: string, routes: string[]): string | undefined {
  for (const source of [html, bundleText]) {
    if (!source) continue
    const declared =
      /["'](?:https?:\/\/[^"'\s]+)?(\/search\?[^"'\s]*\{search_term_string\}[^"'\s]*)["']/.exec(
        source,
      )
    if (declared?.[1]) return declared[1].replace(/\{search_term_string\}/g, '{q}')

    const simple = /["'`](\/search\?(?:q|query|s)=)[^"'`\s]*["'`]/.exec(source)
    if (simple?.[1]) return `${simple[1]}{q}`

    const pathParam = /["'`](\/search\/):(?:query|q|term)["'`]/.exec(source)
    if (pathParam?.[1]) return `${pathParam[1]}{q}`
  }
  if (routes.includes('/search')) return '/search?q={q}'
  return undefined
}

// ---------------------------------------------------------------- archetype

function hasBundle(bundles: string[], bundleText: string): boolean {
  return bundles.length > 0 && bundleText.length > 0
}

function classifyArchetype(
  html: string,
  bundleText: string,
  routes: string[],
  bundles: string[],
): ArchetypeName {
  const all = `${html}\n${bundleText}`
  const clientBundle = hasBundle(bundles, bundleText)
  const hasIdRoute = routes.some((route) => /:(?:id|imdb|tmdb|anilist|mal)\b/.test(route))

  const stremioMarkers = /stremio:\/\/|stremio_addons|\bcinemeta\b|shows\s*:\s*\[\s*\{\s*ids/i
  const stremioIds = /startsWith\(\s*["'`]tt|\{imdb:|imdb_id\s*[:=]/i
  if (clientBundle && hasIdRoute && stremioMarkers.test(all) && stremioIds.test(bundleText)) {
    return 'stremio-spa'
  }

  if (/graphql\.anilist\.co|anilist\.co\/graphql|\banilist_?id\b|\/anilist\//i.test(all)) {
    return 'anilist'
  }

  if (/api\.jikan\.moe|myanimelist\.net\/v1|\bmal_?id\b|\bjikan\b/i.test(all)) {
    return 'mal'
  }

  if (/__NEXT_DATA__|__next\b|_next\/static|_next\/image/i.test(html)) {
    return 'nextjs-ssr'
  }

  if (/wp-content|wp-includes|wp-json|\/wp-admin/i.test(html)) {
    return 'wordpress'
  }

  if (
    clientBundle &&
    /image\.tmdb\.org|api\.themoviedb\.org|\btmdb_?id\b|\btmdb\s*:/i.test(bundleText)
  ) {
    return 'tmdb-spa'
  }

  return 'unknown'
}

function fallbackTemplates(archetype: ArchetypeName): string[] {
  switch (archetype) {
    case 'stremio-spa':
      return ['/watch/{imdb}', '/watch/movie/{imdb}', '/watch/tv/{imdb}/{season}/{episode}']
    case 'tmdb-spa':
      return ['/movie/{tmdb}', '/tv/{tmdb}/{season}/{episode}']
    case 'anilist':
      return ['/anime/{anilist}', '/anime/{anilist}/{episode}']
    case 'mal':
      return ['/anime/{mal}', '/anime/{mal}/{episode}']
    case 'wordpress':
      return ['/{slug}/']
    default:
      return []
  }
}

function orderTemplates(templates: string[]): string[] {
  return [...new Set(templates)].sort((a, b) => {
    const diff = a.split('/').length - b.split('/').length
    return diff !== 0 ? diff : a.localeCompare(b)
  })
}

function pickArchetypeTemplates(
  archetype: ArchetypeName,
  routes: string[],
  search: string | undefined,
): string[] {
  const observed = routes.filter((route) => route.includes(':') && !route.includes('{q}'))
  const chosen = observed.length ? orderTemplates(observed) : fallbackTemplates(archetype)
  const out = [...chosen]
  if (search) out.push(search)
  return [...new Set(out)]
}

// ---------------------------------------------------------------- soft hosts

interface SoftProbe {
  paths: string[]
}

function softProbePaths(routes: string[]): string[] {
  const watch = routes.find((route) => /^\/watch\/:id(?:\/|$)/.test(route))
  const anyId = routes.find((route) => route.includes(':id'))
  const template = watch ?? anyId
  const prefix = template ? template.split('/:')[0] : '/watch'
  const base = prefix && prefix.startsWith('/') ? prefix : '/watch'
  return ['tt1375666', 'tt0000000', 'nonsense-slug'].map((value) => `${base}/${value}`)
}

async function detectSoftHost(domain: string, origin: string, routes: string[]): Promise<boolean> {
  const probes: SoftProbe = { paths: softProbePaths(routes) }
  const results = await Promise.all(
    probes.paths.map((path) => {
      let url: string
      try {
        url = new URL(path, origin).href
      } catch {
        return Promise.resolve<HttpResult>({
          ok: false,
          status: 0,
          body: '',
          finalUrl: path,
          contentType: '',
          ms: 0,
          error: 'bad probe url',
        })
      }
      return httpGet(url)
    }),
  )
  if (!results.every((result) => result.ok && result.body.length > 0)) return false
  const hashes = results.map((result) => sha256(result.body))
  const first = hashes[0]
  return first !== undefined && hashes.every((hash) => hash === first)
}

// ---------------------------------------------------------------- artifact load

interface Artifact {
  home: HttpResult
  html: string
  bundleUrls: string[]
  bundleText: string
  coverage: BundleCoverage
  artifactHash: string
}

async function loadArtifact(domain: string, refresh: boolean): Promise<Artifact> {
  const origin = originFor(domain)
  const cached = refresh ? null : await readCachedProfile(domain)
  const home = await httpGet(`${origin}/`)
  const html = home.body

  let bundleUrls = collectBundleUrls(html, home.finalUrl || `${origin}/`)
  if (!bundleUrls.length && cached?.bundles.length) bundleUrls = cached.bundles
  const bundles = await fetchBundles(bundleUrls)
  const artifactHash = sha256(bundles.text || html || '')

  return {
    home,
    html,
    bundleUrls,
    bundleText: bundles.text,
    coverage: bundles.coverage,
    artifactHash,
  }
}

async function deriveProfile(domain: string, artifact: Artifact): Promise<SiteProfile> {
  const origin = originFor(domain)
  const { html, bundleText, bundleUrls, home, artifactHash } = artifact
  const routes = extractRoutes(bundleText, html)
  const search = findSearchTemplate(html, bundleText, routes)
  if (search && !routes.includes(search)) routes.push(search)
  const archetype = classifyArchetype(html, bundleText, routes, bundleUrls)
  const softHost = home.ok ? await detectSoftHost(domain, origin, routes) : false

  return {
    domain,
    archetype,
    detectedAt: new Date().toISOString(),
    artifactHash,
    archetypeTemplates: pickArchetypeTemplates(archetype, routes, search),
    bundles: bundleUrls,
    routes,
    softHost,
  }
}

// ---------------------------------------------------------------- detectSite

/**
 * Inspect a site's homepage and client bundles over plain HTTP.
 *
 * Cached in memory and at `data/cache/sites/{domain}.json`. Pass `refresh: true`
 * to ignore both caches. An unreachable homepage returns an `unknown` profile
 * rather than throwing; it is never cached.
 */
export async function detectSite(
  domainOrUrl: string,
  options: { refresh?: boolean } = {},
): Promise<SiteProfile> {
  const target = parseTarget(domainOrUrl)
  if (!target) return emptyProfile('')

  if (!options.refresh) {
    const memo = memoProfiles.get(target.domain)
    if (memo) return memo
    const cached = await readCachedProfile(target.domain)
    if (cached) {
      memoProfiles.set(target.domain, cached)
      return cached
    }
  }

  const artifact = await loadArtifact(target.domain, options.refresh === true)
  const profile = await deriveProfile(target.domain, artifact)

  if (artifact.home.ok) {
    memoProfiles.set(target.domain, profile)
    await writeCachedProfile(profile)
  }
  return profile
}

// ---------------------------------------------------------------- buildCandidates

interface IdValue {
  kind: string
  value: string
}

const ID_KINDS = ['imdb', 'tmdb', 'anilist', 'mal', 'slug'] as const

function slugify(title: string): string {
  return title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function kindOrder(archetype: ArchetypeName): string[] {
  switch (archetype) {
    case 'stremio-spa':
      return ['imdb', 'tmdb', 'anilist', 'mal', 'slug']
    case 'tmdb-spa':
      return ['tmdb', 'imdb', 'anilist', 'mal', 'slug']
    case 'anilist':
      return ['anilist', 'mal', 'imdb', 'slug']
    case 'mal':
      return ['mal', 'anilist', 'imdb', 'slug']
    default:
      return [...ID_KINDS]
  }
}

function idList(identity: Identity, archetype: ArchetypeName): IdValue[] {
  const slug = slugify(identity.title)
  const values: Record<string, string | undefined> = {
    imdb: identity.imdb,
    tmdb: identity.tmdb !== undefined ? String(identity.tmdb) : undefined,
    anilist: identity.anilist !== undefined ? String(identity.anilist) : undefined,
    mal: identity.mal !== undefined ? String(identity.mal) : undefined,
    slug: slug || undefined,
  }
  const out: IdValue[] = []
  for (const kind of kindOrder(archetype)) {
    const value = values[kind]
    if (value) out.push({ kind, value })
  }
  return out
}

interface PlaceholderValue {
  value: string
  tag: string
}

function placeholderValues(
  name: string,
  identity: Identity,
  archetype: ArchetypeName,
): PlaceholderValue[] | null {
  const key = name.toLowerCase()

  if (key.includes('season')) {
    return identity.season !== undefined ? [{ value: String(identity.season), tag: 'season' }] : null
  }
  if (key.includes('episode')) {
    return identity.episode !== undefined
      ? [{ value: String(identity.episode), tag: 'episode' }]
      : null
  }
  if (key === 's') {
    return identity.season !== undefined ? [{ value: String(identity.season), tag: 'season' }] : null
  }
  if (key === 'ep' || key === 'e') {
    return identity.episode !== undefined
      ? [{ value: String(identity.episode), tag: 'episode' }]
      : null
  }
  if (key === 'q' || key === 'query' || key === 'term' || key === 'searchterm') {
    return identity.title.trim()
      ? [{ value: encodeURIComponent(identity.title), tag: 'query' }]
      : null
  }
  if (key.includes('imdb')) {
    return identity.imdb ? [{ value: identity.imdb, tag: `imdb ${identity.imdb}` }] : null
  }
  if (key.includes('tmdb')) {
    return identity.tmdb !== undefined
      ? [{ value: String(identity.tmdb), tag: `tmdb ${identity.tmdb}` }]
      : null
  }
  if (key.includes('anilist')) {
    return identity.anilist !== undefined
      ? [{ value: String(identity.anilist), tag: `anilist ${identity.anilist}` }]
      : null
  }
  if (key.includes('mal')) {
    return identity.mal !== undefined
      ? [{ value: String(identity.mal), tag: `mal ${identity.mal}` }]
      : null
  }
  if (key === 'slug' || key === 'title' || key === 'name') {
    const slug = slugify(identity.title)
    return slug ? [{ value: slug, tag: 'slug' }] : null
  }
  if (key === 'id' || key.endsWith('id') || key === 'show' || key === 'movie') {
    const ids = idList(identity, archetype)
    return ids.length ? ids.map((id) => ({ value: id.value, tag: `${id.kind} ${id.value}` })) : null
  }
  return null
}

const PLACEHOLDER_RE = /\{([a-zA-Z]+)\}|:([a-zA-Z_][a-zA-Z0-9_]*)/g

interface TemplatePart {
  literal?: string
  values?: PlaceholderValue[]
}

function templateRank(identity: Identity, template: string): number {
  const lower = template.toLowerCase()
  let rank = lower.split('/').length
  const movie = identity.type === 'movie'
  const episodic = identity.type === 'tv' || identity.type === 'anime'

  // A player route is the link a "where can I watch this" answer should hand over;
  // a details route is the fallback. Both stay `constructed` until fetched.
  if (/\/watch\b/.test(lower)) rank -= 12

  if (movie) {
    if (/\/(?:movie|film)s?\b/.test(lower)) rank -= 10
    if (/\/(?:tv|shows?|series|episode)s?\b/.test(lower)) rank += 10
  }
  if (episodic) {
    if (/\/(?:tv|shows?|series|episode)s?\b/.test(lower)) rank -= 10
    if (/\/(?:movie|film)s?\b/.test(lower)) rank += 10
  }
  if (identity.type === 'anime' && /\/anime\b/.test(lower)) rank -= 10
  return rank
}

/** A movie has no episode route; a series has no /movie page. Do not guess across that line. */
function templateContradicts(identity: Identity, template: string): boolean {
  const lower = template.toLowerCase()

  // Routes that are never a title page: they address entities we are not resolving.
  // Without this, a movie lookup happily offers /company/tt1375666 and /person/...
  if (/\/(?:company|person|people|actors?|cast|crew|characters?|genre|genres|network|networks|studio|studios|director|directors|writer|writers|discover|collection|keyword|review|reviews|settings|sync|lists?|dmca|turnstile|oauth2?|device)\b/.test(lower)) {
    return true
  }

  if (identity.type === 'movie' && /\/(?:tv|shows?|series|episode|episodes)\b/.test(lower)) {
    return true
  }
  if (identity.type === 'tv' && /\/(?:movie|film|films)\b/.test(lower)) return true

  const isAnime = identity.type === 'anime' || identity.type === 'manga'
  if (!isAnime && /\/anime\b/.test(lower)) return true

  return false
}

function expandTemplate(
  template: string,
  identity: Identity,
  archetype: ArchetypeName,
  origin: string,
): ResolveCandidate[] {
  const parts: TemplatePart[] = []
  let lastIndex = 0
  let sawPlaceholder = false

  for (const match of template.matchAll(PLACEHOLDER_RE)) {
    const index = match.index ?? 0
    if (index > lastIndex) parts.push({ literal: template.slice(lastIndex, index) })
    const name = match[1] ?? match[2] ?? ''
    const values = placeholderValues(name, identity, archetype)
    if (!values || !values.length) return []
    parts.push({ values })
    sawPlaceholder = true
    lastIndex = index + match[0].length
  }
  if (!sawPlaceholder) return []
  if (lastIndex < template.length) parts.push({ literal: template.slice(lastIndex) })

  let combos: Array<{ url: string; tags: string[] }> = [{ url: '', tags: [] }]
  for (const part of parts) {
    if (part.literal !== undefined) {
      const literal = part.literal
      combos = combos.map((combo) => ({ ...combo, url: combo.url + literal }))
      continue
    }
    const values = part.values ?? []
    const next: Array<{ url: string; tags: string[] }> = []
    for (const combo of combos) {
      for (const value of values) {
        if (next.length >= 16) break
        next.push({ url: combo.url + value.value, tags: [...combo.tags, value.tag] })
      }
    }
    combos = next
  }

  const out: ResolveCandidate[] = []
  for (const combo of combos) {
    const isAbsolute = /^https?:\/\//i.test(combo.url)
    const path = combo.url.startsWith('/') || isAbsolute ? combo.url : `/${combo.url}`
    if (!isAbsolute && (/[{}]/.test(path) || /:(?!\/)/.test(path))) continue
    let absolute: string
    try {
      absolute = isAbsolute ? new URL(path).href : new URL(path, origin).href
    } catch {
      continue
    }
    const idTag = combo.tags.find((tag) => !tag.startsWith('season') && !tag.startsWith('episode'))
    const seasonTag = combo.tags.find((tag) => tag.startsWith('season'))
    const episodeTag = combo.tags.find((tag) => tag.startsWith('episode'))
    // Only print "S1E2" when both numbers are actually known. A placeholder tag
    // with no value (e.g. `:s`) used to leak through as "S?E?".
    const seasonEpisode =
      seasonTag &&
      episodeTag &&
      identity.season !== undefined &&
      identity.episode !== undefined
        ? [`S${identity.season}E${identity.episode}`]
        : []
    const label = [idTag, ...seasonEpisode].filter(Boolean).join(' \u00b7 ') || undefined
    out.push({ url: absolute, ...(label ? { label } : {}), proof: 'constructed' })
  }
  return out
}

/**
 * Turn a profile's templates into absolute deep-link candidates.
 *
 * Every candidate is `proof: 'constructed'` — nothing has been fetched yet.
 * Placeholders are filled only with ids the identity actually has; templates
 * that need a missing id (or a season/episode the identity lacks) are skipped.
 */
export function buildCandidates(profile: SiteProfile, identity: Identity): ResolveCandidate[] {
  const origin = originFor(profile.domain)
  const templates = [...new Set([...profile.archetypeTemplates, ...profile.routes])]

  const deep: ResolveCandidate[] = []
  const search: ResolveCandidate[] = []

  const ordered = [...templates].sort(
    (a, b) => templateRank(identity, a) - templateRank(identity, b) || a.localeCompare(b),
  )

  for (const template of ordered) {
    if (templateContradicts(identity, template)) continue
    const isSearch = template.includes('{q}') || /:query\b/.test(template)
    if (isSearch) {
      const expanded = expandTemplate(template, identity, profile.archetype, origin)
      for (const candidate of expanded) {
        search.push({ ...candidate, label: 'search' })
      }
      continue
    }
    deep.push(...expandTemplate(template, identity, profile.archetype, origin))
  }

  const seen = new Set<string>()
  const dedupe = (list: ResolveCandidate[]): ResolveCandidate[] => {
    const out: ResolveCandidate[] = []
    for (const candidate of list) {
      if (seen.has(candidate.url)) continue
      seen.add(candidate.url)
      out.push(candidate)
    }
    return out
  }

  const result = dedupe(deep)

  // A slug guess is strictly weaker than a real id. When the identity gave us an
  // id and the site accepts it, drop the slug variants — they are noise that makes
  // the user choose between pages that may not exist.
  const hasRealId = Boolean(identity.imdb || identity.tmdb || identity.anilist || identity.mal)
  const idBased = result.filter((c) => !c.label?.includes('slug'))
  const pool = hasRealId && idBased.length ? idBased : result

  if (pool.length) return pool.slice(0, MAX_CANDIDATES)
  return dedupe(search).slice(0, MAX_CANDIDATES)
}

// ---------------------------------------------------------------- search fallback

const EDGE_QUOTES = /^[\s"'`\u2018\u2019\u201c\u201d]+|[\s"'`\u2018\u2019\u201c\u201d]+$/g

/**
 * The title as the person typed it, cleaned just enough to put in a search box.
 * Never throws, and may return `''` for unusable input.
 */
export function readableTitle(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(EDGE_QUOTES, '')
    .trim()
}

/**
 * The site's own search page, with the title filled in.
 *
 * This is what we hand over when we cannot identify a title (games have no
 * keyless provider, a title may be misspelled, a provider may be down). It
 * never guesses a title page: a search URL that the site itself serves is
 * honest, while `/watch/<guessed-slug>` is not.
 *
 * When a profile has no detected search template we still offer the common
 * `/search?q=` address, labelled as a guess, because a search page the user can
 * correct beats no next step at all.
 */
export function buildSearchCandidates(profile: SiteProfile, title: string): ResolveCandidate[] {
  const origin = originFor(profile.domain)
  const query = readableTitle(title)
  const encoded = encodeURIComponent(query)
  const templates = [...new Set([...profile.archetypeTemplates, ...profile.routes])].filter(
    (template) => template.includes('{q}') || /:query\b/.test(template),
  )

  const out: ResolveCandidate[] = []
  for (const template of templates) {
    const path = template.replace(/\{q\}/g, encoded).replace(/:query\b/g, encoded)
    try {
      out.push({ url: new URL(path, origin).href, label: 'search', proof: 'constructed' })
    } catch {
      // A malformed template is skipped; the generic fallback below still helps.
    }
  }

  if (!out.length) {
    try {
      out.push({
        url: new URL(`/search?q=${encoded}`, origin).href,
        label: 'search page (best guess)',
        proof: 'constructed',
      })
    } catch {
      return []
    }
  }

  const seen = new Set<string>()
  return out.filter((candidate) => {
    if (seen.has(candidate.url)) return false
    seen.add(candidate.url)
    return true
  })
}

interface SearchFallbackInput {
  title: unknown
  type?: unknown
  season?: number
  episode?: number
}

const CONTENT_TYPE_VALUES: readonly ContentType[] = [
  'movie',
  'tv',
  'anime',
  'book',
  'comic',
  'manga',
  'music',
  'game',
  'software',
]

function coerceType(value: unknown): ContentType {
  return typeof value === 'string' && (CONTENT_TYPE_VALUES as readonly string[]).includes(value)
    ? (value as ContentType)
    : 'movie'
}

/**
 * A title-only result: the site's search page plus an honest explanation of why
 * we did not build a title link. `proof: 'candidates'` says a human must pick.
 * Never throws.
 */
export function searchFallbackResult(
  profile: SiteProfile,
  input: SearchFallbackInput,
  reasons: string[],
): ResolveResult {
  const title = readableTitle(input.title)
  const type = coerceType(input.type)
  const identity: Identity = {
    type,
    title,
    source: 'site-search',
    proof: 'candidates',
    ...(input.season !== undefined ? { season: input.season } : {}),
    ...(input.episode !== undefined ? { episode: input.episode } : {}),
  }

  const candidates = buildSearchCandidates(profile, title)
  const evidence = [...reasons]

  if (title) {
    evidence.push(
      `Instead of guessing a page address, I am giving you the site's own search for "${title}".`,
    )
  } else {
    evidence.push(
      'No usable title was given, so I can only point at the site itself; type the title into its search.',
    )
  }
  if (candidates.length) evidence.push(`Search: ${candidates[0]?.url}`)

  return {
    title,
    identity,
    site: profile.domain,
    candidates,
    proof: 'candidates',
    evidence,
  }
}

// ---------------------------------------------------------------- resolve

// ---------------------------------------------------------------- capability

interface SignalCheck {
  kind: CapabilityKind
  label: string
  re: RegExp
}

const BUNDLE_SIGNAL_CHECKS: SignalCheck[] = [
  {
    kind: 'download',
    label: 'download button',
    re: /["']?title["']?\s*:\s*["'`]Download["'`]/,
  },
  {
    kind: 'download',
    label: 'downloads dialog',
    re: /["']?(?:aria-label|children)["']?\s*:\s*["'`]Downloads["'`]/,
  },
  {
    kind: 'download',
    label: 'downloads endpoint',
    re: /\/downloads\?/,
  },
  {
    kind: 'torrent',
    label: 'magnet link',
    re: /magnet:\?xt=[^"'`\s<]*/i,
  },
  {
    kind: 'stream',
    label: 'HLS manifest',
    re: /(?:https?:\/\/[^"'`\s<]*)?\.m3u8\b/i,
  },
  {
    kind: 'download',
    label: 'download route',
    re: /["'`]\/download(?:\/|["'`?])/,
  },
]

const HTML_SIGNAL_CHECKS: SignalCheck[] = [
  ...BUNDLE_SIGNAL_CHECKS,
  {
    kind: 'download',
    label: 'html download anchor',
    re: /<a\b[^>]*\bdownload\b[^>]*>/i,
  },
]

function matchedSignals(
  text: string,
  checks: SignalCheck[],
  tier: number,
): CapabilitySignal[] {
  if (!text) return []
  const out: CapabilitySignal[] = []
  for (const check of checks) {
    const match = check.re.exec(text)
    if (!match) continue
    out.push({
      kind: check.kind,
      label: check.label,
      tier,
      evidence: match[0].replace(/\s+/g, ' ').slice(0, 120),
    })
  }
  return out
}

function collectSignals(html: string, bundleText: string): CapabilitySignal[] {
  const htmlSignals = matchedSignals(stripComments(html), HTML_SIGNAL_CHECKS, 1)
  const bundleSignals = matchedSignals(bundleText, BUNDLE_SIGNAL_CHECKS, 3)

  const perEpisode: CapabilitySignal[] = []
  const handler =
    /onDownloadEpisode\b/.exec(bundleText) ?? /onDownload\b/.exec(bundleText) ?? null
  if (handler) {
    perEpisode.push({
      kind: 'download',
      label: 'per-episode download',
      tier: 3,
      evidence: handler[0],
    })
  }

  // A lower tier is stronger evidence. Keep the strongest per (kind, label).
  const byKey = new Map<string, CapabilitySignal>()
  for (const signal of [...htmlSignals, ...bundleSignals, ...perEpisode]) {
    const key = `${signal.kind}|${signal.label}`
    const existing = byKey.get(key)
    if (!existing || signal.tier < existing.tier) byKey.set(key, signal)
  }

  const order = [
    'download button',
    'html download anchor',
    'downloads dialog',
    'downloads endpoint',
    'per-episode download',
    'download route',
    'magnet link',
    'HLS manifest',
  ]
  return [...byKey.values()].sort(
    (a, b) => order.indexOf(a.label) - order.indexOf(b.label),
  )
}

function stripComments(html: string): string {
  return html.replace(/<!--[\s\S]*?-->/g, ' ')
}

function visibleText(html: string): string {
  return stripComments(html)
    .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&[a-z#0-9]+;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function buildRecipe(signals: CapabilitySignal[]): string[] {
  const labels = new Set(signals.map((signal) => signal.label))
  const steps = ['Open the title page on the site.']
  if (labels.has('download button') || labels.has('html download anchor')) {
    steps.push('Use the \u201cDownload\u201d control shown with the player.')
  }
  if (labels.has('downloads dialog')) {
    steps.push('Pick the season or episode in the \u201cDownloads\u201d dialog.')
  }
  if (labels.has('downloads endpoint')) {
    steps.push('The file is served from the site\u2019s /downloads endpoint.')
  }
  if (labels.has('per-episode download')) {
    steps.push('Each episode row carries its own download control.')
  }
  if (labels.has('magnet link')) {
    steps.push('Copy the magnet link and open it in a torrent client.')
  }
  if (labels.has('HLS manifest')) {
    steps.push('The stream is an HLS (m3u8) manifest; use a downloader that accepts HLS URLs.')
  }
  return steps
}

function verdictFor(
  domain: string,
  artifactHash: string,
  coverage: BundleCoverage,
  home: HttpResult,
  html: string,
  bundleText: string,
): CapabilityVerdict {
  const verifiedAt = new Date().toISOString()
  const signals = collectSignals(html, bundleText)
  const text = visibleText(html)
  const meaningful = home.status >= 200 && home.status < 300 && text.length >= 200

  const blocked = BLOCKING_STATUS.has(home.status)
  const challenged =
    !blocked &&
    home.status >= 200 &&
    home.status < 400 &&
    signals.length === 0 &&
    CHALLENGE_RE.test(html)

  if (blocked || challenged) {
    return {
      domain,
      kind: 'download',
      supported: 'unknown',
      signals,
      verifiedAt,
      artifactHash,
      needsBrowser: {
        reason: challenged ? `HTTP ${home.status} (JS challenge)` : `HTTP ${home.status}`,
      },
    }
  }

  const decisive = signals.some(
    (signal) => signal.kind === 'download' || signal.kind === 'torrent',
  )

  if (decisive) {
    return {
      domain,
      kind: signals.some((signal) => signal.kind === 'download') ? 'download' : 'torrent',
      supported: 'yes',
      signals,
      recipe: buildRecipe(signals),
      verifiedAt,
      artifactHash,
    }
  }

  if (meaningful) {
    if (!coverage.complete) {
      return {
        domain,
        kind: 'download',
        supported: 'unknown',
        signals,
        verifiedAt,
        artifactHash,
        needsBrowser: {
          reason: `not decisive: read ${coverage.fetched} of ${coverage.requested} scripts${
            coverage.cappedBytes ? ' (byte cap reached)' : ''
          }`,
        },
      }
    }
    return {
      domain,
      kind: 'download',
      supported: 'no',
      signals,
      verifiedAt,
      artifactHash,
    }
  }

  return {
    domain,
    kind: 'download',
    supported: 'unknown',
    signals,
    verifiedAt,
    artifactHash,
    needsBrowser: {
      reason:
        home.status === 0
          ? 'request failed before a page was received'
          : 'no download signals found and the page did not render meaningful content',
    },
  }
}

/**
 * Opt-in last resort: render the page elsewhere and scan the text. This is the
 * only way a client-rendered site can answer at all, and it costs seconds, so it
 * never runs unless the caller asked for it.
 */
async function withRenderFallback(verdict: CapabilityVerdict): Promise<CapabilityVerdict> {
  if (verdict.supported !== 'unknown' || !verdict.domain) return verdict

  const rendered = await confirmByRender(`https://${verdict.domain}/`, '')
  if (!rendered.ok || !rendered.text) return verdict

  const text = rendered.text
  const checks: Array<[string, RegExp]> = [
    ['download wording on the page', /\bdownload\b/i],
    ['torrent wording on the page', /\btorrent\b/i],
    ['magnet link on the page', /magnet:\?xt=/i],
  ]

  const deepSignals = checks
    .filter(([, re]) => re.test(text))
    .map(([label]) => ({
      kind: 'download' as const,
      label: `${label} (rendered)`,
      tier: 4,
      evidence: text.slice(0, 120),
    }))

  if (!deepSignals.length) return verdict

  return {
    ...verdict,
    supported: 'yes',
    signals: [...verdict.signals, ...deepSignals],
    recipe: buildRecipe([...verdict.signals, ...deepSignals]),
  }
}

/**
 * Probe a site's own artifacts for download capability.
 *
 * Never throws: a blocked, challenged or unreachable host yields
 * `supported: 'unknown'` plus `needsBrowser`, because plain HTTP cannot decide.
 * A `'no'` is only returned when a real page rendered and nothing matched.
 */
export async function probeCapability(
  domain: string,
  options: { refresh?: boolean; deep?: boolean } = {},
): Promise<CapabilityVerdict> {
  const target = parseTarget(domain)
  if (!target) {
    return {
      domain: '',
      kind: 'download',
      supported: 'unknown',
      signals: [],
      verifiedAt: new Date().toISOString(),
      needsBrowser: { reason: 'invalid domain' },
    }
  }

  if (!options.refresh) {
    const memo = memoVerdicts.get(target.domain)
    if (memo) return memo
  }

  try {
    const artifact = await loadArtifact(target.domain, options.refresh === true)
    const verdict = verdictFor(
      target.domain,
      artifact.artifactHash,
      artifact.coverage,
      artifact.home,
      artifact.html,
      artifact.bundleText,
    )
    const final = options.deep ? await withRenderFallback(verdict) : verdict
    memoVerdicts.set(target.domain, final)
    return final
  } catch (error) {
    return {
      domain: target.domain,
      kind: 'download',
      supported: 'unknown',
      signals: [],
      verifiedAt: new Date().toISOString(),
      needsBrowser: {
        reason: error instanceof Error ? error.message : 'probe failed',
      },
    }
  }
}

// ---------------------------------------------------------------- resolve

function foldText(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&[a-z#0-9]+;/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function containsToken(haystack: string, token: string): boolean {
  const needle = token.toLowerCase().trim()
  if (!needle) return false
  if (!/^\d+$/.test(needle)) return haystack.includes(needle)
  return new RegExp(`(^|[^0-9])${escapeRegExp(needle)}([^0-9]|$)`).test(haystack)
}

function comparePaths(a: string, b: string): boolean {
  const clean = (value: string): string => {
    let path = value
    try {
      path = decodeURIComponent(new URL(value).pathname)
    } catch {
      path = value
    }
    return path.replace(/\/+$/, '').toLowerCase()
  }
  return clean(a) === clean(b)
}

function idFromPath(url: string): string | undefined {
  try {
    const segments = new URL(url).pathname.split('/').filter(Boolean)
    const last = segments[segments.length - 1]
    if (!last) return undefined
    return /^(?:tt\d{5,}|\d{1,10})$/i.test(last) ? last : undefined
  } catch {
    return undefined
  }
}

/**
 * Verify built candidates against the live site.
 *
 * A soft host is fetched once: because every path returns the same shell, a 200
 * proves nothing, so the candidate stays `constructed` and a browser is named.
 * A server-rendered host is only `verified` when the body mentions the title or
 * an id. Several passing URLs return `candidates`, never a silent pick.
 *
 * Leaving this function with a thrown error is a bug, not a result: for a normal
 * question ("can I get Hades on this site?"), a stack trace in the chat window
 * looks like a crash. Anything unresolvable comes back as a search result.
 */
export async function resolveOnSite(
  identity: Identity,
  profile: SiteProfile,
  opts: { confirm?: boolean } = {},
): Promise<ResolveResult> {
  try {
    return await resolveIdentityOnSite(identity, profile, opts)
  } catch (error) {
    return searchFallbackResult(
      profile,
      { title: identity.title, type: identity.type, season: identity.season, episode: identity.episode },
      [
        `I could not build a direct link for "${identity.title}" on ${profile.domain}.`,
        `Reason: ${error instanceof Error ? error.message : String(error)}`,
      ],
    )
  }
}

async function resolveIdentityOnSite(
  identity: Identity,
  profile: SiteProfile,
  opts: { confirm?: boolean },
): Promise<ResolveResult> {
  // Types with no keyless provider never get a guessed page. A slug such as
  // /watch/hades is a URL we made up; the site's own search is a URL it serves.
  if (isSearchOnlyType(identity.type)) {
    return searchFallbackResult(
      profile,
      { title: identity.title, type: identity.type, season: identity.season, episode: identity.episode },
      [
        `There is no reliable free database for ${identity.type}s, so I did not guess a page address.`,
        `Search ${profile.domain} for "${identity.title}" and open the result it shows.`,
      ],
    )
  }

  const candidates = buildCandidates(profile, identity)
  const evidence: string[] = []

  if (!candidates.length) {
    return searchFallbackResult(
      profile,
      { title: identity.title, type: identity.type, season: identity.season, episode: identity.episode },
      [
        `I could not build a direct link for "${identity.title}" on ${profile.domain}: ` +
          'no route template matched this identity (no matching id and no slug).',
      ],
    )
  }

  if (profile.softHost) {
    const target = candidates[0]
    if (!target) {
      return {
        title: identity.title,
        identity,
        site: profile.domain,
        candidates,
        proof: 'constructed',
        evidence: ['no candidate to probe'],
      }
    }
    const got = await httpGet(target.url)
    evidence.push(
      'host returns an identical shell for any path; plain HTTP cannot tell a title page from a 404',
    )
    evidence.push(
      `GET ${target.url} -> HTTP ${got.status}, ${got.body.length} bytes (shell, not a title page)`,
    )

    // A rendering proxy runs a real browser elsewhere, so we can still confirm
    // without installing or opening anything on the user's machine.
    if (opts.confirm !== false) {
      const rendered = await confirmByRender(target.url, identity.title)
      evidence.push(...describeRender(rendered, identity.title, target.url))

      if (rendered.ok && rendered.matched) {
        const confirmedUrl = rendered.finalUrl && rendered.finalUrl !== target.url ? rendered.finalUrl : target.url
        return {
          title: identity.title,
          identity,
          site: profile.domain,
          candidates: [{ url: confirmedUrl, label: 'confirmed by rendering', proof: 'verified' }],
          proof: 'verified',
          evidence,
        }
      }

      return {
        title: identity.title,
        identity,
        site: profile.domain,
        candidates: candidates.map((candidate) => ({ ...candidate, proof: 'constructed' as Proof })),
        proof: 'constructed',
        evidence,
        ...(rendered.ok
          ? {}
          : {
              needsBrowser: {
                url: target.url,
                reason: 'the rendering service did not answer; a browser could check this',
              },
            }),
      }
    }

    return {
      title: identity.title,
      identity,
      site: profile.domain,
      candidates: candidates.map((candidate) => ({ ...candidate, proof: 'constructed' as Proof })),
      proof: 'constructed',
      evidence,
      needsBrowser: {
        url: target.url,
        reason: 'client-rendered host: every path returns the same shell',
      },
    }
  }

  const probes = candidates.slice(0, MAX_VERIFY)
  if (candidates.length > probes.length) {
    evidence.push(
      `probed ${probes.length} of ${candidates.length} candidates (politeness cap)`,
    )
  }

  let needsBrowser: { url: string; reason: string } | undefined
  const titleFold = foldText(identity.title)

  for (const candidate of probes) {
    const got = await httpGet(candidate.url)
    const url = candidate.url

    if (got.status === 0) {
      candidate.proof = 'unverifiable'
      evidence.push(`GET ${url} failed: ${got.error ?? 'network error'}`)
      continue
    }

    if (got.status === 404 || got.status === 410) {
      candidate.proof = 'dead'
      evidence.push(`GET ${url} -> HTTP ${got.status}`)
      continue
    }

    if (BLOCKING_STATUS.has(got.status)) {
      candidate.proof = 'unverifiable'
      evidence.push(`GET ${url} -> HTTP ${got.status}; plain HTTP was refused`)
      needsBrowser ??= { url, reason: `HTTP ${got.status}` }
      continue
    }

    if (got.status < 200 || got.status >= 300) {
      candidate.proof = 'constructed'
      evidence.push(`GET ${url} -> HTTP ${got.status}; not enough to confirm the page`)
      continue
    }

    if (!comparePaths(url, got.finalUrl)) {
      candidate.proof = 'constructed'
      evidence.push(`silent redirect: ${url} -> ${got.finalUrl}`)
      continue
    }

    const pathId = idFromPath(url)
    const idTokens = [
      identity.imdb,
      identity.tmdb !== undefined ? String(identity.tmdb) : undefined,
      identity.anilist !== undefined ? String(identity.anilist) : undefined,
      identity.mal !== undefined ? String(identity.mal) : undefined,
      pathId,
    ].filter((value): value is string => Boolean(value))

    const bodyLower = got.body.toLowerCase()
    const visible = visibleText(got.body)
    const visibleFold = foldText(visible)
    const visibleLower = visible.toLowerCase()
    // Match against rendered text, not raw HTML. A soft-404 shell injects the
    // requested path into <link rel=canonical>, og:url and JSON-LD for every
    // unknown route; counting that echo would "verify" pages that do not exist.
    const idMatch = idTokens.find((token) => containsToken(visibleLower, token))
    let why = ''
    let titleOnly = false

    if (titleFold && titleFold.length >= 2 && visibleFold.includes(titleFold)) {
      why = `rendered text mentions the title "${identity.title}"`
      titleOnly = true
    } else if (idMatch) {
      why = `rendered text mentions id ${idMatch}`
    }

    if (why && titleOnly && titleFold.length < 4) {
      const corroborated =
        (identity.year !== undefined && visibleLower.includes(String(identity.year))) ||
        idTokens.some((token) => containsToken(visibleLower, token))
      if (!corroborated) why = ''
    }

    if (why && titleOnly && !idMatch && NOT_FOUND_RE.test(visible)) {
      why = ''
      evidence.push(`GET ${url} -> HTTP 200 but the body shows a not-found marker`)
    }

    if (why) {
      candidate.proof = 'verified'
      evidence.push(`GET ${url} -> HTTP 200; ${why}`)
    } else {
      candidate.proof = 'constructed'
      evidence.push(
        `GET ${url} -> HTTP 200 but the rendered text does not mention the title or an id`,
      )
    }
  }

  const verified = candidates.filter((candidate) => candidate.proof === 'verified')
  let proof: Proof
  if (verified.length >= 2) {
    proof = 'candidates'
    evidence.push(
      `${verified.length} distinct URLs passed verification; the caller must ask which one is wanted`,
    )
  } else if (verified.length === 1) {
    proof = 'verified'
  } else if (probes.every((candidate) => candidate.proof === 'dead')) {
    proof = 'dead'
  } else if (candidates.some((candidate) => candidate.proof === 'constructed')) {
    proof = 'constructed'
  } else {
    proof = 'unverifiable'
  }

  return {
    title: identity.title,
    identity,
    site: profile.domain,
    candidates,
    proof,
    evidence,
    ...(needsBrowser ? { needsBrowser } : {}),
  }
}

/**
 * Title → link, in one call, with no path that throws.
 *
 * - A search-only type (games) skips identity resolution and goes straight to the
 *   site's own search, because no keyless database can name the page.
 * - A title no provider can identify (`IdentityError`) becomes a search result.
 * - Bad input (`invalid_input`) becomes a search result too, with a plain hint.
 *
 * Callers that *want* the typed error (for logging, or an internal batch) should
 * keep using {@link resolveIdentity}; this is the user-facing path.
 */
export async function resolveTitleOnSite(
  query: IdentityInput,
  profile: SiteProfile,
  opts: { confirm?: boolean } = {},
): Promise<ResolveResult> {
  const title = readableTitle(query.title)
  const type = coerceType(query.type)

  if (isSearchOnlyType(type)) {
    return searchFallbackResult(
      profile,
      { title, type, season: query.season, episode: query.episode },
      [
        `There is no reliable free database for ${type}s, so I skipped identifying this title and did not guess a page address.`,
      ],
    )
  }

  let identity: Identity
  try {
    identity = await resolveIdentity(query)
  } catch (error) {
    const detail =
      error instanceof IdentityError
        ? error.code === 'invalid_input'
          ? 'the title was empty or unreadable'
          : error.message
        : error instanceof Error
          ? error.message
          : String(error)
    return searchFallbackResult(
      profile,
      { title, type, season: query.season, episode: query.episode },
      [`I could not identify "${title}" as a ${type}: ${detail}`],
    )
  }

  return resolveOnSite(identity, profile, opts)
}

