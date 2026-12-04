/**
 * Tests for src/render.ts — the rendering-proxy confirmation step.
 *
 * `confirmByRender` is exercised against a stubbed `fetch`. The on-disk render
 * cache is disabled with `FMHY_NO_RENDER_CACHE=1` so a real entry captured for
 * the same URL can never answer in place of the stub.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { confirmByRender, describeRender, titleMatches } from '../src/render.js'
import type { RenderResult } from '../src/render.js'

const RENDERER = 'https://r.jina.ai/'

let cacheDir = ''

function stubRender(
  respond: (url: string, init: RequestInit) => Response | Promise<Response>,
): ReturnType<typeof vi.fn> {
  const mock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    return respond(url, init ?? {})
  })
  vi.stubGlobal('fetch', mock)
  return mock
}

const textResponse = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/plain' } })

beforeEach(() => {
  vi.stubEnv('FMHY_NO_RENDER_CACHE', '1')
  cacheDir = mkdtempSync(join(tmpdir(), 'fmhy-render-'))
  vi.stubEnv('FMHY_RENDER_CACHE_DIR', cacheDir)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  rmSync(cacheDir, { recursive: true, force: true })
})

// ---------------------------------------------------------------- titleMatches

describe('titleMatches', () => {
  it('matches an exact title', () => {
    expect(titleMatches('Inception', 'Inception')).toBe(true)
  })

  it('matches "Dune Part Two" inside "Dune: Part Two (2024)"', () => {
    expect(titleMatches('Dune: Part Two (2024) | Site', 'Dune Part Two')).toBe(true)
  })

  it('matches when punctuation and case differ', () => {
    expect(titleMatches('the lord of the rings', 'The Lord of the Rings')).toBe(true)
  })

  it('rejects a different title', () => {
    expect(titleMatches('Dune: Part Two (2024)', 'Inception')).toBe(false)
  })

  it('rejects a partial word overlap on a different title', () => {
    expect(titleMatches('The Hobbit: An Unexpected Journey', 'Dune Part Two')).toBe(false)
  })

  it('rejects an empty expectation', () => {
    expect(titleMatches('Anything at all', '   ')).toBe(false)
  })
})

// ---------------------------------------------------------------- describeRender

describe('describeRender', () => {
  const confirmed: RenderResult = {
    ok: true,
    title: 'Inception (2010)',
    matched: true,
    ms: 120,
  }

  it('says CONFIRMED for a matched page', () => {
    const lines = describeRender(confirmed, 'Inception', 'https://example.test/watch/1')
    expect(lines.join(' ')).toContain('CONFIRMED')
    expect(lines.join(' ')).toContain('Inception (2010)')
  })

  it('reports a moved domain and tells the user to use the new address', () => {
    const moved: RenderResult = {
      ok: true,
      title: 'Inception (2010)',
      finalUrl: 'https://new.example/watch/1',
      matched: true,
      ms: 130,
    }
    const lines = describeRender(moved, 'Inception', 'https://old.example/watch/1')

    expect(lines.join(' ')).toContain('has moved')
    expect(lines.join(' ')).toContain('https://new.example/watch/1')
  })

  it('does not claim a move when the URL is unchanged', () => {
    const lines = describeRender(
      { ...confirmed, finalUrl: 'https://example.test/watch/1' },
      'Inception',
      'https://example.test/watch/1',
    )
    expect(lines.join(' ')).not.toContain('has moved')
  })

  it('explains a mismatch in plain language', () => {
    const mismatch: RenderResult = {
      ok: true,
      title: 'Something Else Entirely',
      matched: false,
      ms: 110,
    }
    const lines = describeRender(mismatch, 'Inception', 'https://example.test/watch/1')
    const joined = lines.join(' ')

    expect(joined).toContain('could NOT confirm')
    expect(joined).toContain('Something Else Entirely')
    expect(joined).toContain('https://example.test/watch/1')
  })

  it('says a failure is not proof the link is broken', () => {
    const failed: RenderResult = {
      ok: false,
      matched: false,
      ms: 40,
      reason: 'rendering service returned HTTP 503',
    }
    const lines = describeRender(failed, 'Inception', 'https://example.test/watch/1')
    const joined = lines.join(' ')

    expect(joined).toContain('could NOT confirm')
    expect(joined).toContain('rendering service returned HTTP 503')
    expect(joined).toContain('does not mean it is broken')
  })
})

// ---------------------------------------------------------------- confirmByRender

describe('confirmByRender', () => {
  it('parses title and final URL from the renderer response', async () => {
    const calls: string[] = []
    stubRender((url) => {
      calls.push(url)
      return textResponse(
        [
          'Title: Inception (2010) | SPA',
          'URL Source: https://spa.example/watch/tt1375666',
          'Final URL: https://spa.example/watch/tt1375666',
          '',
          '# Inception',
          'Watch Inception online.',
        ].join('\n'),
      )
    })

    const result = await confirmByRender('https://spa.example/watch/tt1375666', 'Inception')

    expect(result.ok).toBe(true)
    expect(result.title).toBe('Inception (2010) | SPA')
    expect(result.finalUrl).toBe('https://spa.example/watch/tt1375666')
    expect(result.matched).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(calls).toEqual([`${RENDERER}https://spa.example/watch/tt1375666`])
  })

  it('reports a mismatch when the page shows another title', async () => {
    stubRender(() => textResponse('Title: Something Else Entirely | SPA\n'))

    const result = await confirmByRender('https://spa.example/watch/1', 'Inception')

    expect(result.ok).toBe(true)
    expect(result.matched).toBe(false)
  })

  it('returns ok:false with a reason on a non-2xx response', async () => {
    stubRender(() => textResponse('upstream exploded', 503))

    const result = await confirmByRender('https://spa.example/watch/1', 'Inception')

    expect(result.ok).toBe(false)
    expect(result.matched).toBe(false)
    expect(result.reason).toContain('HTTP 503')
  })

  it('returns ok:false rather than throwing when fetch rejects', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('ECONNRESET')
    })

    const result = await confirmByRender('https://spa.example/watch/1', 'Inception')

    expect(result.ok).toBe(false)
    expect(result.matched).toBe(false)
    expect(result.reason).toContain('rendering failed')
  })

  it('turns a timeout into a plain-language reason', async () => {
    vi.stubGlobal('fetch', async () => {
      const error = new Error('aborted')
      error.name = 'TimeoutError'
      throw error
    })

    const result = await confirmByRender('https://spa.example/watch/1', 'Inception')

    expect(result.ok).toBe(false)
    expect(result.reason).toBe('rendering timed out')
  })

  it('does not cache a result when FMHY_NO_RENDER_CACHE=1, so the stub is always asked', async () => {
    const mock = stubRender(() => textResponse('Title: Inception (2010) | SPA\n'))

    await confirmByRender('https://cache.example/watch/1', 'Inception')
    await confirmByRender('https://cache.example/watch/1', 'Inception')

    expect(mock).toHaveBeenCalledTimes(2)
  })

  it('serves a second call from the cache when caching is enabled', async () => {
    const mock = stubRender(() => textResponse('Title: Inception (2010) | SPA\n'))
    vi.stubEnv('FMHY_NO_RENDER_CACHE', '')

    const first = await confirmByRender('https://cache-on.example/watch/1', 'Inception')
    const second = await confirmByRender('https://cache-on.example/watch/1', 'Inception')

    expect(mock).toHaveBeenCalledTimes(1)
    expect(second.cached).toBe(true)
    expect(second.matched).toBe(first.matched)
  })
})
