/**
 * Offline-first tests for src/sites.ts.
 *
 * Every network call is a stub over committed fixtures, so `npx vitest run` needs
 * no network. The cinelite fixture is a real capture (see its META.json): the four
 * capability signals asserted below are derived by the same extractors that run
 * against the live site, not hardcoded in the implementation.
 *
 * Live checks are opt-in: FMHY_LIVE=1 npx vitest run
 */

import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  buildCandidates,
  buildSearchCandidates,
  clearSiteCache,
  detectSite,
  probeCapability,
  resolveOnSite,
  resolveTitleOnSite,
  searchFallbackResult,
} from '../src/sites.js'
import type { Identity, SiteProfile } from '../src/types.js'

// ---------------------------------------------------------------- helpers

function fixture(relativePath: string): string {
  return readFileSync(new URL(`./fixtures/sites/${relativePath}`, import.meta.url), 'utf8')
}

interface StubResponse {
  body: string
  status?: number
  url?: string
  contentType?: string
  delayMs?: number
}

interface StubHandle {
  calls: string[]
  peak: number
}

function makeResponse(
  body: string,
  spec: { status: number; url: string; contentType?: string },
): Response {
  return {
    ok: spec.status >= 200 && spec.status < 300,
    status: spec.status,
    url: spec.url,
    headers: new Headers({ 'content-type': spec.contentType ?? 'text/html' }),
    text: async () => body,
  } as unknown as Response
}

function stubFetch(
  table: Record<string, StubResponse | string>,
  fallback?: (url: string) => StubResponse | string | undefined,
): StubHandle {
  const handle: StubHandle = { calls: [], peak: 0 }
  let inFlight = 0

  const impl = async (input: unknown): Promise<Response> => {
    const url =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : String((input as { url?: string })?.url ?? '')
    handle.calls.push(url)
    inFlight += 1
    handle.peak = Math.max(handle.peak, inFlight)
    try {
      const entry = table[url] ?? fallback?.(url)
      if (entry === undefined) return makeResponse('not found', { status: 404, url })
      const spec: StubResponse = typeof entry === 'string' ? { body: entry } : entry
      if (spec.delayMs) await new Promise((resolve) => setTimeout(resolve, spec.delayMs))
      return makeResponse(spec.body, {
        status: spec.status ?? 200,
        url: spec.url ?? url,
        contentType:
          spec.contentType ?? (/\.m?js(?:\?|$)/i.test(url) ? 'application/javascript' : 'text/html'),
      })
    } finally {
      inFlight -= 1
    }
  }

  vi.stubGlobal('fetch', impl)
  return handle
}

const CINELITE_HOME = fixture('cinelite/index.html')
const CINELITE_BUNDLE = fixture('cinelite/bundle.js')
const CINELITE_BUNDLE_URL = 'https://cinelite.xyz/assets/index-PjVPrKwB.js'

function cineliteRoutes(): Record<string, StubResponse | string> {
  return {
    'https://cinelite.xyz/': CINELITE_HOME,
    [CINELITE_BUNDLE_URL]: { body: CINELITE_BUNDLE, contentType: 'application/javascript' },
    'https://cinelite.xyz/watch/tt1375666': CINELITE_HOME,
    'https://cinelite.xyz/watch/tt0000000': CINELITE_HOME,
    'https://cinelite.xyz/watch/nonsense-slug': CINELITE_HOME,
  }
}

function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

function movieIdentity(overrides: Partial<Identity> = {}): Identity {
  return {
    type: 'movie',
    title: 'Inception',
    year: 2010,
    imdb: 'tt1375666',
    tmdb: 27205,
    source: 'test',
    proof: 'declared',
    ...overrides,
  }
}

function profile(overrides: Partial<SiteProfile> = {}): SiteProfile {
  return {
    domain: 'example.test',
    archetype: 'unknown',
    detectedAt: '2026-01-01T00:00:00.000Z',
    artifactHash: 'a'.repeat(64),
    archetypeTemplates: [],
    bundles: [],
    routes: [],
    softHost: false,
    ...overrides,
  }
}

let cacheDir = ''

beforeEach(async () => {
  clearSiteCache()
  // The render cache would otherwise answer with a real entry captured for the
  // same URL, hiding the stub.
  process.env.FMHY_NO_RENDER_CACHE = '1'
  cacheDir = await mkdtemp(join(tmpdir(), 'fmhy-sites-'))
  process.env.FMHY_SITES_CACHE_DIR = cacheDir
})

afterEach(async () => {
  vi.unstubAllGlobals()
  delete process.env.FMHY_SITES_CACHE_DIR
  delete process.env.FMHY_NO_RENDER_CACHE
  await rm(cacheDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- detectSite

describe('detectSite', () => {
  it('profiles the captured cinelite shell as a soft stremio SPA', async () => {
    const handle = stubFetch(cineliteRoutes())
    const site = await detectSite('https://cinelite.xyz/watch/tt1375666')

    expect(site.domain).toBe('cinelite.xyz')
    expect(site.archetype).toBe('stremio-spa')
    expect(site.softHost).toBe(true)
    expect(site.artifactHash).toBe(sha256(CINELITE_BUNDLE))
    expect(site.bundles).toEqual([CINELITE_BUNDLE_URL])
    expect(site.routes).toEqual(
      expect.arrayContaining([
        '/watch/:id',
        '/watch/:id/:season/:episode',
        '/movie/:id',
        '/watch/movie/:id',
        '/watch/tv/:id/:season/:episode',
      ]),
    )
    expect(site.archetypeTemplates).toEqual(expect.arrayContaining(['/watch/:id']))
    expect(handle.calls.some((url) => url.includes('googletagmanager'))).toBe(false)
    expect(handle.calls.some((url) => url.includes('gstatic'))).toBe(false)
  })

  it('writes the profile to data/cache/sites and re-reads it without network', async () => {
    stubFetch(cineliteRoutes())
    const first = await detectSite('cinelite.xyz')

    const file = join(cacheDir, 'cinelite.xyz.json')
    const written = JSON.parse(await readFile(file, 'utf8')) as SiteProfile
    expect(written.domain).toBe('cinelite.xyz')
    expect(written.artifactHash).toBe(first.artifactHash)

    clearSiteCache()
    vi.stubGlobal('fetch', async () => {
      throw new Error('network disabled')
    })
    const second = await detectSite('cinelite.xyz')
    expect(second).toEqual(first)
  })

  it('detects Next.js pages-router chunk paths as route templates', async () => {
    const html = `<!doctype html><html><head>
      <script src="/app.js"></script>
      <script id="__NEXT_DATA__" type="application/json">{"page":"/movie/[id]"}</script>
      </head><body>
      <a href="/_next/static/chunks/pages/tv/[id]/[season]/[episode]-abc123.js">x</a>
      </body></html>`
    stubFetch({ 'https://next.example/': html, 'https://next.example/app.js': '' })
    const site = await detectSite('next.example')

    expect(site.archetype).toBe('nextjs-ssr')
    expect(site.routes).toContain('/movie/:id')
    expect(site.routes).toContain('/tv/:id/:season/:episode')
  })

  it('detects WordPress from the served HTML', async () => {
    const html = `<!doctype html><html><head>
      <link rel="stylesheet" href="/wp-content/themes/x/style.css">
      <script src="/wp-includes/js/app.js"></script>
      </head><body><div id="content">hello</div></body></html>`
    stubFetch({ 'https://wp.example/': html, 'https://wp.example/wp-includes/js/app.js': '' })
    const site = await detectSite('wp.example')

    expect(site.archetype).toBe('wordpress')
    expect(site.archetypeTemplates).toContain('/{slug}/')
  })

  it('extracts single-quoted, backtick and path: route forms and skips assets', async () => {
    const bundle = [
      "const a='/show/:id';",
      'const b=`/watch/${id}`;',
      'const c={path:"/movie/:id"};',
      'const d="/assets/app.js";',
      'const e="/api/health";',
      'const f="/static/logo.png";',
    ].join('\n')
    const html = `<!doctype html><html><head>
      <script src="/route-forms.js"></script>
      <script async src="https://www.googletagmanager.com/gtag/js?id=G-X"></script>
      </head><body><div id="root"></div></body></html>`
    stubFetch({
      'https://forms.example/': html,
      'https://forms.example/route-forms.js': { body: bundle, contentType: 'application/javascript' },
    })
    const site = await detectSite('forms.example')

    expect(site.routes).toEqual(expect.arrayContaining(['/show/:id', '/watch/:id', '/movie/:id']))
    expect(site.routes).not.toContain('/assets/app.js')
    expect(site.routes).not.toContain('/api/health')
    expect(site.bundles).toEqual(['https://forms.example/route-forms.js'])
  })

  it('drops un-fillable router junk such as /:G/:id and /:id/:id', async () => {
    const bundle = 'const r=["/:G/:id","/:id/:id","/watch/:id"];'
    const html = `<!doctype html><html><head><script src="/junk.js"></script></head><body><div id="root"></div></body></html>`
    stubFetch({
      'https://junk.example/': html,
      'https://junk.example/junk.js': { body: bundle, contentType: 'application/javascript' },
    })
    const site = await detectSite('junk.example')

    expect(site.routes).toContain('/watch/:id')
    expect(site.routes).not.toContain('/:G/:id')
    expect(site.routes).not.toContain('/:id/:id')
  })

  it('does not mark a host soft when invalid paths 404', async () => {
    stubFetch({
      'https://hard.example/': `<!doctype html><html><body><h1>Hard 404 host</h1></body></html>`,
    })
    const site = await detectSite('hard.example')
    expect(site.softHost).toBe(false)
  })

  it('returns an unknown profile for unusable input instead of throwing', async () => {
    const site = await detectSite(':::')
    expect(site.domain).toBe('')
    expect(site.archetype).toBe('unknown')
    expect(site.bundles).toEqual([])
  })

  it('keeps at most 4 concurrent requests per domain', async () => {
    const scripts = Array.from({ length: 12 }, (_, index) => `<script src="/b${index}.js"></script>`).join('')
    const table: Record<string, StubResponse | string> = {
      'https://busy.example/': `<!doctype html><html><head>${scripts}</head><body><div id="root"></div></body></html>`,
    }
    for (let index = 0; index < 12; index += 1) {
      table[`https://busy.example/b${index}.js`] = {
        body: 'const routes=["/movie/:id"];',
        contentType: 'application/javascript',
        delayMs: 10,
      }
    }
    const handle = stubFetch(table)
    await detectSite('busy.example')

    expect(handle.peak).toBeLessThanOrEqual(4)
    expect(handle.peak).toBeGreaterThan(1)
  })
})

// ---------------------------------------------------------------- buildCandidates

describe('buildCandidates', () => {
  const stremio = profile({
    domain: 'cinelite.xyz',
    archetype: 'stremio-spa',
    archetypeTemplates: [
      '/watch/:id',
      '/watch/movie/:id',
      '/watch/:id/:season/:episode',
      '/watch/tv/:id/:season/:episode',
      '/search?q={q}',
    ],
    routes: ['/watch/:id'],
  })

  it('fills :id with the real ids it has and drops weaker slug variants once ids exist', () => {
    const candidates = buildCandidates(stremio, movieIdentity())

    expect(candidates.length).toBeGreaterThan(0)
    expect(candidates.every((candidate) => candidate.proof === 'constructed')).toBe(true)
    expect(candidates.every((candidate) => candidate.url.startsWith('https://cinelite.xyz/'))).toBe(
      true,
    )
    const urls = candidates.map((candidate) => candidate.url)
    expect(urls).toContain('https://cinelite.xyz/watch/tt1375666')
    expect(urls).toContain('https://cinelite.xyz/watch/27205')
    // Guarantee: with a real id, a slug guess is noise and is not offered.
    expect(urls).not.toContain('https://cinelite.xyz/watch/inception')
    expect(urls).not.toContain('https://cinelite.xyz/watch/tt1375666/1/2')
    expect(new Set(urls).size).toBe(urls.length)
    expect(candidates.length).toBeLessThanOrEqual(32)
  })

  it('falls back to the slug only when the identity has no real id', () => {
    const identity = movieIdentity({
      imdb: undefined,
      tmdb: undefined,
      anilist: undefined,
      mal: undefined,
    })
    const urls = buildCandidates(stremio, identity).map((candidate) => candidate.url)

    expect(urls).toContain('https://cinelite.xyz/watch/inception')
  })

  it('prefers a player route over a details route', () => {
    const urls = buildCandidates(stremio, movieIdentity()).map((candidate) => candidate.url)
    expect(urls[0]).toBe('https://cinelite.xyz/watch/movie/tt1375666')
  })

  it('does not propose TV routes for a movie', () => {
    const urls = buildCandidates(stremio, movieIdentity()).map((candidate) => candidate.url)
    expect(urls.some((url) => url.includes('/watch/tv/'))).toBe(false)
  })

  it('fills season and episode for an episodic identity', () => {
    const identity = movieIdentity({
      type: 'tv',
      title: 'Breaking Bad',
      imdb: 'tt0903747',
      year: 2008,
      season: 1,
      episode: 2,
    })
    const urls = buildCandidates(stremio, identity).map((candidate) => candidate.url)

    expect(urls).toContain('https://cinelite.xyz/watch/tt0903747/1/2')
    expect(urls).toContain('https://cinelite.xyz/watch/tv/tt0903747/1/2')
    expect(urls.some((url) => url.includes('/watch/movie/'))).toBe(false)
  })

  it('skips templates that require a season the identity lacks', () => {
    const episodicOnly = profile({
      domain: 'tv.example',
      archetypeTemplates: ['/watch/:id/:season/:episode'],
    })
    const identity = movieIdentity({ type: 'tv', season: undefined, episode: undefined })
    expect(buildCandidates(episodicOnly, identity)).toEqual([])
  })

  it('orders tmdb first on a tmdb SPA', () => {
    const tmdb = profile({ domain: 'tmdb.example', archetype: 'tmdb-spa', archetypeTemplates: ['/movie/:id'] })
    const candidates = buildCandidates(tmdb, movieIdentity())
    expect(candidates[0]?.url).toBe('https://tmdb.example/movie/27205')
  })

  it('understands camelCase seasonId/episodeId params', () => {
    const flixer = profile({
      domain: 'flixer.gd',
      archetype: 'tmdb-spa',
      archetypeTemplates: ['/watch/tv/:tmdbId/:seasonId/:episodeId'],
    })
    const identity = movieIdentity({
      type: 'tv',
      title: 'Game of Thrones',
      imdb: 'tt0944947',
      tmdb: 1399,
      season: 1,
      episode: 2,
    })
    const urls = buildCandidates(flixer, identity).map((candidate) => candidate.url)
    expect(urls).toContain('https://flixer.gd/watch/tv/1399/1/2')
  })

  it('falls back to the site search when no deep template can be filled', () => {
    const searchOnly = profile({
      domain: 'search.example',
      archetypeTemplates: ['/search?q={q}'],
    })
    const candidates = buildCandidates(searchOnly, movieIdentity())

    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.url).toBe('https://search.example/search?q=Inception')
    expect(candidates[0]?.label).toBe('search')
    expect(candidates[0]?.proof).toBe('constructed')
  })

  it('returns nothing when the identity has neither ids nor a slug-able title', () => {
    const identity = movieIdentity({ title: '', imdb: undefined, tmdb: undefined })
    expect(buildCandidates(stremio, identity)).toEqual([])
  })

  it('labels a known season/episode as S1E2', () => {
    const identity = movieIdentity({
      type: 'tv',
      title: 'Breaking Bad',
      imdb: 'tt0903747',
      season: 1,
      episode: 2,
    })
    const labels = buildCandidates(stremio, identity)
      .filter((candidate) => candidate.url === 'https://cinelite.xyz/watch/tv/tt0903747/1/2')
      .map((candidate) => candidate.label)

    expect(labels[0]).toContain('S1E2')
    expect(labels.join(' ')).not.toContain('?')
  })

  it('omits the episode marker entirely when season/episode are unknown', () => {
    const identity = movieIdentity({
      type: 'tv',
      title: 'Breaking Bad',
      imdb: 'tt0903747',
      season: undefined,
      episode: undefined,
    })
    const withQuery = profile({
      domain: 'q.example',
      archetypeTemplates: ['/watch/:id?s=:s&e=:e&q={q}'],
    })

    // The `?s=:s` half cannot be filled, so that template yields nothing at all;
    // what matters is that no label ever contains the old "S?E?" placeholder.
    const labels = [...buildCandidates(withQuery, identity), ...buildCandidates(stremio, identity)]
      .map((candidate) => candidate.label ?? '')
      .join(' ')
    expect(labels).not.toMatch(/S\?E\?/)
  })
})

// ---------------------------------------------------------------- probeCapability

describe('probeCapability', () => {
  it('derives exactly four download signals from the captured cinelite bundle', async () => {
    stubFetch({
      'https://cinelite.xyz/': CINELITE_HOME,
      [CINELITE_BUNDLE_URL]: { body: CINELITE_BUNDLE, contentType: 'application/javascript' },
    })
    const verdict = await probeCapability('cinelite.xyz')

    expect(verdict.supported).toBe('yes')
    expect(verdict.kind).toBe('download')
    expect(verdict.needsBrowser).toBeUndefined()
    expect(verdict.artifactHash).toBe(sha256(CINELITE_BUNDLE))

    expect(verdict.signals).toHaveLength(4)
    expect(verdict.signals.map((signal) => signal.label)).toEqual([
      'download button',
      'downloads dialog',
      'downloads endpoint',
      'per-episode download',
    ])
    for (const signal of verdict.signals) {
      expect(signal.tier).toBe(3)
      expect(signal.kind).toBe('download')
      expect(signal.evidence.length).toBeGreaterThan(0)
    }
    expect(verdict.signals[0]?.evidence).toBe('title:"Download"')
    expect(verdict.signals[2]?.evidence).toBe('/downloads?')
    expect(verdict.recipe?.length).toBeGreaterThanOrEqual(3)
  })

  it('does not claim "no" when more scripts exist than were read', async () => {
    const scripts = Array.from({ length: 13 }, (_, index) => `<script src="/s${index}.js"></script>`).join('')
    const table: Record<string, StubResponse | string> = {
      'https://many.example/': `<!doctype html><html><head>${scripts}</head><body>
        <main><h1>Real page content</h1><p>${'Prose '.repeat(60)}</p></main>
        </body></html>`,
    }
    for (let index = 0; index < 13; index += 1) {
      table[`https://many.example/s${index}.js`] = {
        body: 'export const routes=["/movie/:id"];',
        contentType: 'application/javascript',
      }
    }
    stubFetch(table)
    const verdict = await probeCapability('many.example')

    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser?.reason).toMatch(/not decisive/)
  })

  it('reads HTML-level evidence at tier 1', async () => {
    stubFetch({ 'https://handmade.example/': fixture('handmade/product.html') })
    const verdict = await probeCapability('handmade.example')

    expect(verdict.supported).toBe('yes')
    const anchor = verdict.signals.find((signal) => signal.label === 'html download anchor')
    const magnet = verdict.signals.find((signal) => signal.label === 'magnet link')
    const hls = verdict.signals.find((signal) => signal.label === 'HLS manifest')

    expect(anchor?.tier).toBe(1)
    expect(anchor?.kind).toBe('download')
    expect(anchor?.evidence).toContain('download')
    expect(magnet?.kind).toBe('torrent')
    expect(hls?.kind).toBe('stream')
  })

  it('says no only when a real page rendered and no signal matched', async () => {
    stubFetch({
      'https://ssr.example/': fixture('ssr/title.html'),
      'https://ssr.example/app.js': {
        body: fixture('bundles/no-signals.js'),
        contentType: 'application/javascript',
      },
    })
    const verdict = await probeCapability('ssr.example')

    expect(verdict.supported).toBe('no')
    expect(verdict.signals).toEqual([])
    expect(verdict.needsBrowser).toBeUndefined()
  })

  it('says unknown for an unrendered shell with no bundle signal', async () => {
    stubFetch({
      'https://spa.example/': fixture('spa/shell.html'),
      'https://spa.example/app.js': {
        body: fixture('bundles/no-signals.js'),
        contentType: 'application/javascript',
      },
    })
    const verdict = await probeCapability('spa.example')

    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser?.reason).toMatch(/did not render meaningful content/)
  })

  it('treats an Anubis bot wall as unknown, never as a real page with no downloads', async () => {
    const html = `<!doctype html><html lang="en"><head>
      <title>Making sure you're not a bot!</title>
      <script src="/.within.website/x/cmd/anubis/static/js/main.mjs?cacheBuster=v1.27.0"></script>
      </head><body>
      Making sure you're not a bot! Loading... Anubis could not load its JavaScript.
      The server may be overloaded. Please reload the page to try again. You are seeing
      this because the administrator of this website has set up Anubis to protect the
      server against the scourge of AI companies aggressively scraping websites.
      </body></html>`
    stubFetch({
      'https://anubis.example/': html,
      'https://anubis.example/.within.website/x/cmd/anubis/static/js/main.mjs': {
        body: '/* anubis challenge */',
        contentType: 'application/javascript',
      },
    })
    const verdict = await probeCapability('anubis.example')

    expect(verdict.supported).toBe('unknown')
    expect(verdict.signals).toEqual([])
    expect(verdict.needsBrowser?.reason).toContain('JS challenge')
  })

  it('returns unknown + needsBrowser on 403 without guessing', async () => {
    stubFetch({ 'https://blocked.example/': { body: 'Forbidden', status: 403 } })
    const verdict = await probeCapability('blocked.example')

    expect(verdict.supported).toBe('unknown')
    expect(verdict.signals).toEqual([])
    expect(verdict.needsBrowser).toEqual({ reason: 'HTTP 403' })
  })

  it('records the status for 429', async () => {
    stubFetch({ 'https://limited.example/': { body: 'Too many requests', status: 429 } })
    const verdict = await probeCapability('limited.example')
    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser?.reason).toBe('HTTP 429')
  })

  it('recognises a JS challenge served with HTTP 200', async () => {
    stubFetch({
      'https://challenge.example/': {
        body: '<!doctype html><html><head><title>Just a moment...</title></head><body>Enable JavaScript and cookies to continue</body></html>',
      },
    })
    const verdict = await probeCapability('challenge.example')
    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser?.reason).toContain('JS challenge')
  })

  it('does not mistake a noscript fallback for a bot wall', async () => {
    const html = `<!doctype html><html><head><title>App</title></head><body>
      <noscript>Sorry, this app requires Javascript. Please enable Javascript or upgrade your browser.</noscript>
      <div id="root"></div>
      </body></html>`
    stubFetch({ 'https://noscript.example/': html })
    const verdict = await probeCapability('noscript.example')

    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser?.reason).not.toContain('JS challenge')
  })

  it('never throws when the network fails', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNRESET')
    })
    const verdict = await probeCapability('dead.example')
    expect(verdict.supported).toBe('unknown')
    expect(verdict.needsBrowser).toBeDefined()
  })

  it('re-probes when refresh is set, ignoring the memo', async () => {
    stubFetch({ 'https://flip.example/': { body: 'Forbidden', status: 403 } })
    const first = await probeCapability('flip.example')
    expect(first.supported).toBe('unknown')

    stubFetch({ 'https://flip.example/': fixture('handmade/product.html') })
    const cached = await probeCapability('flip.example')
    expect(cached.supported).toBe('unknown')

    const refreshed = await probeCapability('flip.example', { refresh: true })
    expect(refreshed.supported).toBe('yes')
  })
})

// ---------------------------------------------------------------- resolveOnSite

describe('resolveOnSite', () => {
  const softProfile = profile({
    domain: 'spa.example',
    archetypeTemplates: ['/watch/:id'],
    softHost: true,
  })

  it('never calls a client-rendered shell verified when confirmation is off', async () => {
    const handle = stubFetch({}, () => fixture('spa/shell.html'))
    const result = await resolveOnSite(movieIdentity(), softProfile, { confirm: false })

    expect(handle.calls).toHaveLength(1)
    expect(result.proof).toBe('constructed')
    expect(result.needsBrowser?.url).toBe(handle.calls[0])
    expect(result.evidence.join(' ')).toMatch(/identical shell/)
    expect(result.candidates.every((candidate) => candidate.proof === 'constructed')).toBe(true)
  })

  it('confirms a client-rendered page through the rendering service, and reports the domain move', async () => {
    const handle = stubFetch(
      {},
      (url) =>
        url.startsWith('https://r.jina.ai/')
          ? {
              status: 200,
              body: [
                'Title: Inception (2010) | SPA',
                'URL Source: https://spa.example/watch/movie/tt1375666',
                'Final URL: https://spa.example/watch/movie/tt1375666',
              ].join('\n'),
            }
          : fixture('spa/shell.html'),
    )

    const result = await resolveOnSite(movieIdentity(), softProfile, { confirm: true })

    expect(result.proof).toBe('verified')
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]?.proof).toBe('verified')
    expect(result.evidence.join(' ')).toMatch(/CONFIRMED/)
    // The plain GET still happened; the render is the extra step.
    expect(handle.calls.some((call) => call.includes('r.jina.ai'))).toBe(true)
  })

  it('stays honest when the rendering service cannot confirm the title', async () => {
    stubFetch({}, (url) =>
      url.startsWith('https://r.jina.ai/')
        ? { status: 200, body: 'Title: Something Else Entirely | SPA\n' }
        : fixture('spa/shell.html'),
    )

    const result = await resolveOnSite(movieIdentity(), softProfile, { confirm: true })

    expect(result.proof).toBe('constructed')
    expect(result.evidence.join(' ')).toMatch(/could not confirm/i)
    expect(result.candidates.every((candidate) => candidate.proof === 'constructed')).toBe(true)
  })

  const ssrProfile = profile({
    domain: 'ssr.example',
    archetype: 'nextjs-ssr',
    archetypeTemplates: ['/movie/:id'],
  })

  it('verifies a server-rendered page that mentions the title', async () => {
    stubFetch({
      'https://ssr.example/movie/tt1375666': fixture('ssr/title.html'),
    })
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('verified')
    expect(result.candidates[0]?.proof).toBe('verified')
    expect(result.candidates[0]?.url).toBe('https://ssr.example/movie/tt1375666')
    expect(result.evidence.join(' ')).toMatch(/mentions the title/)
    expect(result.needsBrowser).toBeUndefined()
  })

  it('returns candidates when two distinct URLs both pass', async () => {
    stubFetch({}, (url) =>
      url.startsWith('https://ssr.example/movie/') ? fixture('ssr/title.html') : undefined,
    )
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('candidates')
    expect(result.candidates.filter((candidate) => candidate.proof === 'verified').length).toBeGreaterThanOrEqual(2)
    expect(result.evidence.join(' ')).toMatch(/distinct URLs passed/)
  })

  it('does not verify a silent redirect to a different path', async () => {
    stubFetch({
      'https://ssr.example/movie/tt1375666': {
        body: fixture('ssr/title.html'),
        url: 'https://ssr.example/',
      },
    })
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('constructed')
    expect(result.candidates[0]?.proof).toBe('constructed')
    expect(result.evidence.join(' ')).toMatch(/silent redirect/)
  })

  it('marks 404s as dead', async () => {
    stubFetch({})
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('dead')
    expect(result.candidates.every((candidate) => candidate.proof === 'dead')).toBe(true)
  })

  it('reports unverifiable and needsBrowser when plain HTTP is refused', async () => {
    stubFetch({}, () => ({ body: 'Forbidden', status: 403 }))
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('unverifiable')
    expect(result.candidates.every((candidate) => candidate.proof === 'unverifiable')).toBe(true)
    expect(result.needsBrowser?.reason).toBe('HTTP 403')
  })

  it('does not treat an id echoed in canonical/og tags as verification', async () => {
    const shell = `<!doctype html><html><head>
      <title>Generic shell</title>
      <link rel="canonical" href="https://ssr.example/movie/27205">
      <meta property="og:url" content="https://ssr.example/movie/27205">
      </head><body><h1>Generic shell</h1><p>This route does not exist.</p></body></html>`
    stubFetch({ 'https://ssr.example/movie/27205': shell })
    const result = await resolveOnSite(
      movieIdentity({ imdb: undefined }),
      ssrProfile,
    )

    const candidate = result.candidates.find(
      (item) => item.url === 'https://ssr.example/movie/27205',
    )
    expect(candidate?.proof).toBe('constructed')
    expect(result.proof).not.toBe('verified')
    expect(result.evidence.join(' ')).toMatch(/does not mention/)
  })

  it('verifies when the id appears in rendered text', async () => {
    stubFetch({
      'https://ssr.example/movie/tt1375666': `<!doctype html><html><body>
        <p>Record tt1375666</p></body></html>`,
    })
    const result = await resolveOnSite(movieIdentity({ title: 'Unrelated localized name' }), ssrProfile)

    expect(result.proof).toBe('verified')
    expect(result.evidence.join(' ')).toMatch(/mentions id tt1375666/)
  })

  it('does not verify a 200 page that never mentions the title', async () => {
    stubFetch({}, () => `<!doctype html><html><body><h1>Something else entirely</h1></body></html>`)
    const result = await resolveOnSite(movieIdentity(), ssrProfile)

    expect(result.proof).toBe('constructed')
    expect(result.evidence.join(' ')).toMatch(/does not mention/)
  })
})

// ---------------------------------------------------------------- search fallback

describe('search fallback (no thrown errors)', () => {
  const searchProfile = profile({
    domain: 'games.example',
    archetypeTemplates: ['/game/:slug', '/search?q={q}'],
    routes: ['/search?q={q}'],
  })

  it('builds the site search URL from a title alone', () => {
    const candidates = buildSearchCandidates(searchProfile, 'Hades (2020)')
    expect(candidates).toHaveLength(1)
    expect(candidates[0]?.url).toBe('https://games.example/search?q=Hades%20(2020)')
    expect(candidates[0]?.label).toBe('search')
    expect(candidates[0]?.proof).toBe('constructed')
  })

  it('falls back to /search?q= and labels it as a guess when no template was detected', () => {
    const candidates = buildSearchCandidates(profile({ domain: 'bare.example' }), 'Hades')
    expect(candidates[0]?.url).toBe('https://bare.example/search?q=Hades')
    expect(candidates[0]?.label).toContain('best guess')
  })

  it('returns candidates proof plus a search URL, never a made-up title page', () => {
    const result = searchFallbackResult(
      searchProfile,
      { title: 'Hades', type: 'game' },
      ['no games database'],
    )

    expect(result.proof).toBe('candidates')
    expect(result.title).toBe('Hades')
    expect(result.identity.type).toBe('game')
    expect(result.identity.source).toBe('site-search')
    expect(result.candidates.map((candidate) => candidate.url)).toEqual([
      'https://games.example/search?q=Hades',
    ])
    expect(result.evidence.join(' ')).toContain('no games database')
  })

  it('resolves a game to a site search without touching identity providers', async () => {
    const handle = stubFetch({})
    const result = await resolveTitleOnSite({ title: 'Hades', type: 'game' }, searchProfile)

    expect(result.proof).toBe('candidates')
    expect(result.candidates[0]?.url).toBe('https://games.example/search?q=Hades')
    expect(result.evidence.join(' ')).toMatch(/no reliable free database/)
    // No provider and, being a search result, no page fetch either.
    expect(handle.calls).toEqual([])
  })

  it('turns an unidentifiable title into a search result instead of throwing', async () => {
    stubFetch({})
    const result = await resolveTitleOnSite({ title: 'xyzzy', type: 'movie' }, searchProfile)

    expect(result.proof).toBe('candidates')
    expect(result.candidates[0]?.url).toBe('https://games.example/search?q=xyzzy')
    expect(result.evidence.join(' ')).toMatch(/could not identify/)
  })

  it('turns empty input into a search result instead of throwing', async () => {
    stubFetch({})
    const result = await resolveTitleOnSite({ title: '   "  "  ', type: 'movie' }, searchProfile)

    expect(result.proof).toBe('candidates')
    expect(result.evidence.join(' ')).toMatch(/empty or unreadable/)
    expect(result.candidates[0]?.url).toBe('https://games.example/search?q=')
  })

  it('resolveOnSite returns a search result, not an empty list, when nothing can be built', async () => {
    const result = await resolveOnSite(
      movieIdentity({ title: '', imdb: undefined, tmdb: undefined }),
      searchProfile,
    )

    expect(result.proof).toBe('candidates')
    expect(result.candidates.length).toBeGreaterThan(0)
    expect(result.evidence.join(' ')).toMatch(/could not build a direct link/)
  })

  it('resolveOnSite never throws when a profile template is pathological', async () => {
    const bad = profile({ domain: 'bad.example', archetypeTemplates: ['/watch/:id'] })
    const result = await resolveOnSite(movieIdentity(), bad, { confirm: false })
    expect(result.proof).toBeDefined()
    expect(result.site).toBe('bad.example')
  })
})

// ---------------------------------------------------------------- live (opt-in)

const describeLive = process.env.FMHY_LIVE === '1' ? describe : describe.skip

describeLive('live: cinelite.xyz over plain HTTP', () => {
  it(
    'detects a soft stremio SPA with real route templates',
    async () => {
      clearSiteCache()
      const site = await detectSite('cinelite.xyz', { refresh: true })
      expect(site.archetype).toBe('stremio-spa')
      expect(site.softHost).toBe(true)
      expect(site.artifactHash).toMatch(/^[a-f0-9]{64}$/)
      expect(site.routes).toEqual(expect.arrayContaining(['/watch/:id', '/movie/:id']))
      expect(site.bundles.length).toBeGreaterThan(0)
    },
    120_000,
  )

  it(
    'finds download capability in the live bundle',
    async () => {
      clearSiteCache()
      const verdict = await probeCapability('cinelite.xyz', { refresh: true })
      expect(verdict.supported).toBe('yes')
      expect(verdict.signals.length).toBeGreaterThanOrEqual(3)
      expect(verdict.signals.some((signal) => signal.kind === 'download')).toBe(true)
    },
    120_000,
  )
})
