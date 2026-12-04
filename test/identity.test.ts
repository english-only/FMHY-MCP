import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  IdentityError,
  SEARCH_ONLY_TYPES,
  clearIdentityCache,
  isSearchOnlyType,
  resolveIdentity,
} from '../src/identity.js'

const FIXTURES = fileURLToPath(new URL('./fixtures/identity/', import.meta.url))

const fixture = (name: string): unknown => JSON.parse(readFileSync(join(FIXTURES, name), 'utf8'))

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })

type FetchHandler = (url: string, init: RequestInit) => Response | Promise<Response>

function stubFetch(handler: FetchHandler) {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return handler(url, init ?? {})
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

interface Overrides {
  cinemeta?: (url: string) => Response | Promise<Response> | undefined
  anilist?: (url: string, init: RequestInit) => Response | Promise<Response> | undefined
  openlibrary?: (url: string) => Response | Promise<Response> | undefined
  musicbrainz?: (url: string) => Response | Promise<Response> | undefined
  github?: (url: string) => Response | Promise<Response> | undefined
}

/** Routes each provider to its captured fixture; `overrides` simulate failures. */
function providerFetch(overrides: Overrides = {}) {
  return stubFetch((url, init) => {
    if (url.startsWith('https://v3-cinemeta.strem.io/')) {
      const custom = overrides.cinemeta?.(url)
      if (custom) return custom
      if (url.includes('search=Inception')) return json(fixture('cinemeta-inception.json'))
      if (url.includes('search=Dune')) return json(fixture('cinemeta-dune.json'))
      if (url.includes('search=Breaking%20Bad')) return json(fixture('cinemeta-breaking-bad.json'))
      return json({ metas: [] })
    }
    if (url === 'https://graphql.anilist.co') {
      const custom = overrides.anilist?.(url, init)
      if (custom) return custom
      return json(fixture('anilist-frieren.json'))
    }
    if (url.startsWith('https://openlibrary.org/search.json')) {
      const custom = overrides.openlibrary?.(url)
      if (custom) return custom
      return json(fixture('openlibrary-hobbit.json'))
    }
    if (url.startsWith('https://musicbrainz.org/ws/2/release-group')) {
      const custom = overrides.musicbrainz?.(url)
      if (custom) return custom
      return json(fixture('musicbrainz-discovery.json'))
    }
    if (url.startsWith('https://api.github.com/search/repositories')) {
      const custom = overrides.github?.(url)
      if (custom) return custom
      return json(fixture('github-vlc.json'))
    }
    return json({ error: 'unexpected url' }, 500)
  })
}

let cachePath: string
let tempDir: string

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fmhy-identity-'))
  cachePath = join(tempDir, 'nested', 'cache', 'identity.json')
  vi.stubEnv('FMHY_IDENTITY_CACHE', cachePath)
  clearIdentityCache()
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  clearIdentityCache()
  rmSync(tempDir, { recursive: true, force: true })
})

describe('normalization', () => {
  it('trims, collapses whitespace, strips quotes and lifts a trailing (year)', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: '  "Inception"   (2010)  ', type: 'movie' })

    expect(identity.title).toBe('Inception')
    expect(identity.year).toBe(2010)
    expect(identity.imdb).toBe('tt1375666')

    const requested = String(fetchMock.mock.calls[0]?.[0])
    expect(requested).toContain('search=Inception.json')
    expect(requested).not.toContain('%22')
  })

  it('keeps an explicit year instead of one parsed out of the title', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: 'Dune (1984)', type: 'movie', year: 2021 })

    expect(identity.year).toBe(2021)
    expect(identity.imdb).toBe('tt1160419')
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('search=Dune.json')
  })

  it('rejects an empty title with a typed error', async () => {
    providerFetch()

    await expect(resolveIdentity({ title: '   "  "  ', type: 'movie' })).rejects.toMatchObject({
      name: 'IdentityError',
      code: 'invalid_input',
    })
  })
})

describe('cinemeta (movie / tv)', () => {
  it('resolves Inception to tt1375666', async () => {
    providerFetch()

    const identity = await resolveIdentity({ title: 'Inception', type: 'movie' })

    expect(identity).toMatchObject({
      type: 'movie',
      title: 'Inception',
      year: 2010,
      imdb: 'tt1375666',
      source: 'cinemeta',
      proof: 'verified',
    })
  })

  it('uses the year to pick between two same-named films', async () => {
    const fetchMock = providerFetch()

    const eighties = await resolveIdentity({ title: 'Dune', type: 'movie', year: 1984 })
    expect(eighties.imdb).toBe('tt0087182')
    expect(eighties.year).toBe(1984)

    const modern = await resolveIdentity({ title: 'Dune', type: 'movie', year: 2021 })
    expect(modern.imdb).toBe('tt1160419')
    expect(modern.year).toBe(2021)

    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('accepts a year within ±1', async () => {
    providerFetch()

    const identity = await resolveIdentity({ title: 'Dune', type: 'movie', year: 1985 })
    expect(identity.imdb).toBe('tt0087182')
  })

  it('uses the series catalog for tv and carries season/episode through', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({
      title: 'Breaking Bad',
      type: 'tv',
      season: 1,
      episode: 2,
    })

    expect(identity).toMatchObject({
      type: 'tv',
      imdb: 'tt0903747',
      year: 2008,
      season: 1,
      episode: 2,
      source: 'cinemeta',
      proof: 'verified',
    })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/catalog/series/')
  })

  it('returns candidates, never verified, when no title matched exactly', async () => {
    providerFetch()

    const identity = await resolveIdentity({ title: 'Inceptionzz', type: 'movie' })

    expect(identity.imdb).toBe('tt1375666')
    expect(identity.proof).toBe('candidates')
  })
})

describe('anilist (anime / manga)', () => {
  it('resolves Frieren to AniList 154587 and MAL 52991', async () => {
    // Reproduce the real conflict: cinemeta has an unrelated 1996 film literally
    // named "Frieren". AniList is authoritative for anime, so it must win.
    const fetchMock = providerFetch({
      cinemeta: (url) =>
        url.includes('/catalog/movie/')
          ? json({ metas: [{ id: 'tt31076325', imdb_id: 'tt31076325', name: 'Frieren', releaseInfo: '1996' }] })
          : undefined,
    })

    const identity = await resolveIdentity({ title: 'Frieren', type: 'anime' })

    expect(identity).toMatchObject({
      type: 'anime',
      anilist: 154587,
      mal: 52991,
      year: 2023,
      source: 'anilist',
    })

    // "Frieren" is a short name, not the romaji ("Sousou no Frieren") or the
    // English title. It is the only result, but it is not an exact title match,
    // so it is a candidate rather than proof.
    expect(identity.proof).toBe('candidates')
    expect(identity.imdb).toBeUndefined()

    const anilistCall = fetchMock.mock.calls.find(([input]) => String(input) === 'https://graphql.anilist.co')
    const body = JSON.parse(String(anilistCall?.[1]?.body)) as {
      query: string
      variables: { search: string }
    }
    expect(body.query).toContain('type: ANIME')
    expect(body.variables.search).toBe('Frieren')
  })

  it('marks an exact AniList title as verified', async () => {
    providerFetch()

    const identity = await resolveIdentity({ title: 'Sousou no Frieren', type: 'anime' })

    expect(identity).toMatchObject({
      type: 'anime',
      title: 'Sousou no Frieren',
      anilist: 154587,
      mal: 52991,
      source: 'anilist',
      proof: 'verified',
    })
  })

  it('asks AniList for MANGA when the type is manga', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: 'Frieren', type: 'manga' })

    expect(identity.type).toBe('manga')
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { query: string }
    expect(body.query).toContain('type: MANGA')
  })

  it('falls through to cinemeta when AniList is down', async () => {
    providerFetch({
      anilist: () => {
        const error = new Error('upstream exploded')
        error.name = 'TimeoutError'
        throw error
      },
    })

    const identity = await resolveIdentity({ title: 'Inception', type: 'anime' })

    expect(identity.imdb).toBe('tt1375666')
    expect(identity.source).toBe('cinemeta')
    expect(identity.type).toBe('anime')
  })
})

describe('openlibrary (book / comic)', () => {
  it('resolves The Hobbit to its work key and first publish year', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: 'The Hobbit', type: 'book' })

    expect(identity).toMatchObject({
      type: 'book',
      title: 'The Hobbit',
      year: 1937,
      openlibrary: '/works/OL27482W',
      source: 'openlibrary',
      proof: 'verified',
    })
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('limit=5')
  })

  it('treats comics as AniList manga first, then Open Library for an exact title', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: 'The Hobbit', type: 'comic' })

    // AniList is asked first, for MANGA specifically.
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe('https://graphql.anilist.co')
    const anilistBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { query: string }
    expect(anilistBody.query).toContain('type: MANGA')

    // The fixture's titles do not equal the query, so AniList yields only a
    // candidate; the exact Open Library hit must win.
    expect(identity).toMatchObject({
      type: 'comic',
      title: 'The Hobbit',
      year: 1937,
      openlibrary: '/works/OL27482W',
      source: 'openlibrary',
      proof: 'verified',
    })
    expect(identity.anilist).toBeUndefined()
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('openlibrary.org'))).toBe(true)
  })

  it('keeps an exact AniList manga title for a comic, without asking Open Library', async () => {
    const fetchMock = providerFetch()

    // The fixture's canonical title is "Sousou no Frieren"; query it exactly.
    const identity = await resolveIdentity({ title: 'Sousou no Frieren', type: 'comic' })

    expect(identity).toMatchObject({
      type: 'comic',
      anilist: 154587,
      mal: 52991,
      source: 'anilist',
      proof: 'verified',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('falls back to Open Library when AniList is unreachable', async () => {
    providerFetch({
      anilist: () => {
        throw new Error('anilist down')
      },
    })

    const identity = await resolveIdentity({ title: 'The Hobbit', type: 'comic' })

    expect(identity.source).toBe('openlibrary')
    expect(identity.openlibrary).toBe('/works/OL27482W')
    expect(identity.proof).toBe('verified')
  })

  it('keeps book on Open Library first, never asking AniList', async () => {
    const fetchMock = providerFetch()

    await resolveIdentity({ title: 'The Hobbit', type: 'book' })

    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('openlibrary.org')
    expect(fetchMock.mock.calls.some(([input]) => String(input) === 'https://graphql.anilist.co')).toBe(
      false,
    )
  })
})

describe('musicbrainz (music)', () => {
  it('scores an exact title ahead of fuzzy first results', async () => {
    providerFetch()

    const identity = await resolveIdentity({ title: 'Discovery', type: 'music' })

    expect(identity).toMatchObject({
      type: 'music',
      title: 'Discovery',
      year: 2001,
      musicbrainz: '48117b90-a16e-34ca-a514-19c702df1158',
      source: 'musicbrainz',
      proof: 'verified',
    })
  })

  it('sends a descriptive user-agent and spaces requests at least a second apart', async () => {
    const calls: Array<{ at: number; userAgent: string | null }> = []
    stubFetch((url, init) => {
      if (!url.startsWith('https://musicbrainz.org/ws/2/release-group')) {
        return json({ error: 'unexpected url' }, 500)
      }
      calls.push({
        at: Date.now(),
        userAgent: new Headers(init.headers).get('user-agent'),
      })
      return json(fixture('musicbrainz-discovery.json'))
    })

    await resolveIdentity({ title: 'Discovery', type: 'music' })
    await resolveIdentity({ title: 'Daft Punk Discovery', type: 'music' })

    expect(calls).toHaveLength(2)
    expect(calls[0]?.userAgent).toContain('fmhy-mcp/')
    expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000)
  })
})

describe('github (software)', () => {
  it('matches the repository name and reports the full name as the title', async () => {
    const fetchMock = providerFetch()

    const identity = await resolveIdentity({ title: 'vlc', type: 'software' })

    expect(identity).toMatchObject({
      type: 'software',
      title: 'videolan/vlc',
      source: 'github',
      proof: 'verified',
    })
    expect(identity.imdb).toBeUndefined()
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('q=vlc')
  })
})

describe('failure handling', () => {
  it('throws an actionable IdentityError when every provider is empty', async () => {
    providerFetch()

    const error = await resolveIdentity({ title: 'xyzzy', type: 'movie' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(IdentityError)
    const identityError = error as IdentityError
    expect(identityError.code).toBe('no_match')
    expect(identityError.message).toContain("'xyzzy'")
    expect(identityError.message).toContain('try adding a year or the content type')
    expect(identityError.attempts).toEqual([
      { provider: 'cinemeta', outcome: 'empty' },
    ])
  })

  it('records a timeout instead of throwing a bare AbortError', async () => {
    providerFetch({
      cinemeta: () => {
        const error = new Error('aborted')
        error.name = 'TimeoutError'
        throw error
      },
    })

    const error = await resolveIdentity({ title: 'Inception', type: 'movie' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(IdentityError)
    expect((error as IdentityError).attempts[0]).toMatchObject({
      provider: 'cinemeta',
      outcome: 'failed',
    })
    expect((error as IdentityError).attempts[0]?.detail).toContain('timed out after 15000 ms')
  })

  it('throws unsupported_type for game, which has no keyless provider', async () => {
    providerFetch()

    const error = await resolveIdentity({ title: 'Hades', type: 'game' }).catch((err: unknown) => err)

    expect(error).toBeInstanceOf(IdentityError)
    expect((error as IdentityError).code).toBe('unsupported_type')
    expect((error as IdentityError).message).toContain('software')
    expect((error as IdentityError).message).toContain("search the site for 'Hades'")
    // It must not silently fall back to a movie match from cinemeta.
    expect((error as IdentityError).attempts).toEqual([])
  })

  it('surfaces a provider HTTP status', async () => {
    providerFetch({ cinemeta: () => json({ error: 'nope' }, 503) })

    const error = await resolveIdentity({ title: 'Inception', type: 'movie' }).catch((err: unknown) => err)

    expect((error as IdentityError).attempts[0]?.detail).toContain('HTTP 503')
  })
})

describe('caching', () => {
  it('serves a repeat lookup from memory without another request', async () => {
    const fetchMock = providerFetch()

    const first = await resolveIdentity({ title: 'Inception', type: 'movie' })
    const second = await resolveIdentity({ title: 'Inception', type: 'movie' })

    expect(second).toEqual(first)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('writes data/cache/identity.json atomically and reads it back after a restart', async () => {
    providerFetch()

    await resolveIdentity({ title: 'Inception', type: 'movie' })

    expect(existsSync(cachePath)).toBe(true)
    const onDisk = JSON.parse(readFileSync(cachePath, 'utf8')) as {
      entries: Record<string, { identity: { imdb?: string } }>
    }
    expect(onDisk.entries['movie:inception:::']?.identity.imdb).toBe('tt1375666')
    expect(readdirSync(dirname(cachePath))).toEqual(['identity.json'])

    // Simulate a cold start: memory and loaded disk state are gone, the file is not.
    clearIdentityCache()
    stubFetch(() => {
      throw new Error('network is down')
    })

    const identity = await resolveIdentity({ title: 'Inception', type: 'movie' })
    expect(identity.imdb).toBe('tt1375666')
  })

  it('tolerates a corrupt cache file and rewrites it', async () => {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, 'not json {{{', 'utf8')
    providerFetch()

    const identity = await resolveIdentity({ title: 'Inception', type: 'movie' })

    expect(identity.imdb).toBe('tt1375666')
    expect(() => JSON.parse(readFileSync(cachePath, 'utf8'))).not.toThrow()
  })

  it('does not cache failures', async () => {
    providerFetch()

    await expect(resolveIdentity({ title: 'xyzzy', type: 'movie' })).rejects.toBeInstanceOf(IdentityError)
    await expect(resolveIdentity({ title: 'xyzzy', type: 'movie' })).rejects.toBeInstanceOf(IdentityError)
  })
})

describe('search-only types', () => {
  it('names game as the only search-only type', () => {
    expect(SEARCH_ONLY_TYPES).toEqual(['game'])
    expect(isSearchOnlyType('game')).toBe(true)
    expect(isSearchOnlyType('movie')).toBe(false)
    expect(isSearchOnlyType('comic')).toBe(false)
  })
})

const live = process.env.FMHY_LIVE === '1'

describe.runIf(live)('live providers', () => {
  it(
    'resolves Frieren via AniList',
    async () => {
      const identity = await resolveIdentity({ title: 'Frieren', type: 'anime' })
      expect(identity.anilist).toBe(154587)
      expect(identity.mal).toBe(52991)
      expect(identity.source).toBe('anilist')
      // AniList's canonical romaji/English titles do not equal the short query.
      expect(identity.proof).toBe('candidates')
    },
    30_000,
  )

  it(
    'resolves Inception via cinemeta',
    async () => {
      const identity = await resolveIdentity({ title: 'Inception', type: 'movie' })
      expect(identity.imdb).toBe('tt1375666')
      expect(identity.source).toBe('cinemeta')
      expect(identity.proof).toBe('verified')
    },
    30_000,
  )
})
