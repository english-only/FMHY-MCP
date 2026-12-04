/**
 * Offline tests for the consent-gated browser fallback.
 *
 * None of these need Playwright or a browser: the launch path is stubbed through
 * the `loadPlaywright` seam, so `npx vitest run` stays fast and hermetic. The
 * real launch is proven by `scripts/browser-probe.mjs` instead.
 */

import { describe, expect, it, vi } from 'vitest'

import { browserVerify } from '../src/browser.js'

// ---------------------------------------------------------------- helpers

const INSTALL_SENTENCE = 'Playwright is not installed, so I cannot open a browser.'

/** Records what the fake page was asked to do, so timing/close can be asserted. */
function fakeBrowser(options: { goto?: () => Promise<unknown> } = {}) {
  const closed = vi.fn(async () => {})
  const aborted: string[] = []
  let routed: ((route: any) => Promise<unknown>) | null = null

  // Stand in for the browser's own DOM: the two evaluate() bodies this module
  // sends are told apart by a marker, and answer with fixed, realistic values.
  const evaluate = async (fn: () => unknown): Promise<unknown> => {
    const source = fn.toString()
    if (source.includes('sample: text.slice')) {
      return { chars: 1_200, sample: 'A rendered page with real content' }
    }
    if (source.includes('downloadish')) {
      return {
        h1: 'A Heading',
        downloadish: ['Download'],
        links: ['magnet:?xt=urn:btih:abc'],
        bodyLength: 1_200,
      }
    }
    return undefined
  }

  const page: any = {
    url: () => 'https://example.com/',
    title: async () => 'Example',
    waitForTimeout: async () => {},
    goto: options.goto ?? (async () => ({ status: () => 200 })),
    evaluate,
    close: async () => {},
    on: () => {},
  }

  const context: any = {
    newPage: async () => page,
    route: async (_pattern: string, handler: (route: any) => Promise<unknown>) => {
      routed = handler
    },
    on: () => {},
  }

  const browser: any = {
    newContext: async () => context,
    close: closed,
  }

  const chromium = { launch: vi.fn(async () => browser) }

  return {
    browser,
    chromium,
    closed,
    aborted,
    page,
    /** Run the registered route handler against a fake request. */
    route: async (url: string, resourceType = 'document') => {
      if (!routed) throw new Error('no route handler registered')
      const req = { url: () => url, resourceType: () => resourceType }
      let outcome = 'continued'
      const routeObj = {
        request: () => req,
        abort: async () => {
          outcome = 'aborted'
          aborted.push(url)
          return undefined
        },
        continue: async () => undefined,
      }
      await routed(routeObj)
      return outcome
    },
  }
}

function playwrightFrom(fake: ReturnType<typeof fakeBrowser>) {
  return async () => ({ chromium: fake.chromium })
}

// ---------------------------------------------------------------- tests

describe('browserVerify: Playwright is optional', () => {
  it('explains how to install it instead of throwing when the module is absent', async () => {
    const result = await browserVerify(
      { url: 'https://example.com/' },
      {
        loadPlaywright: async () => {
          throw new Error("Cannot find package 'playwright'")
        },
      }
    )

    expect(result).toContain(INSTALL_SENTENCE)
    expect(result).toContain('npm i -g playwright')
    expect(result).toContain('FMHY_ENABLE_BROWSER=1')
    // It must be explicit that nothing happened.
    expect(result).toContain('Nothing was opened and nothing was downloaded.')
  })

  it('never launches anything when the import fails', async () => {
    const fake = fakeBrowser()
    await browserVerify(
      { url: 'https://example.com/' },
      {
        loadPlaywright: async () => {
          throw new Error('not installed')
        },
      }
    )
    expect(fake.chromium.launch).not.toHaveBeenCalled()
  })

  it('reports a launch failure with the underlying message rather than a bare stack', async () => {
    const result = await browserVerify(
      { url: 'https://example.com/' },
      {
        loadPlaywright: async () => ({
          chromium: {
            launch: async () => {
              throw new Error('Executable doesn\'t exist at /root/.cache/ms-playwright/chromium')
            },
          },
        }),
      }
    )

    expect(result).toContain('Launch failed:')
    expect(result).toContain('Executable doesn\'t exist')
    // The install hint is still offered, because a launch failure is usually a
    // missing `playwright install chromium`.
    expect(result).toContain('npx playwright install chromium')
  })
})

describe('browserVerify: consent gating', () => {
  it('the tool refuses without consent and never imports Playwright', async () => {
    vi.stubEnv('FMHY_ENABLE_BROWSER', '1')
    vi.resetModules()

    const { createServer } = await import('../src/server.js')
    const server = createServer()

    // Call the registered handler directly: no transport, no browser, no network.
    const registered = (server as any)._registeredTools?.fmhy_browser_verify
    expect(registered, 'fmhy_browser_verify should be registered when enabled').toBeTruthy()

    const result = await registered.handler({
      url: 'https://example.com/',
      consent: false,
    })

    const text = (result.content as Array<{ text: string }>).map((c) => c.text).join('\n')
    expect(text).toContain('Refused')
    expect(text).toContain('Ask them first')
    expect(text).not.toContain('Playwright is not installed')

    vi.unstubAllEnvs()
    vi.resetModules()
  })

  it('does not register the tool at all unless FMHY_ENABLE_BROWSER=1', async () => {
    vi.stubEnv('FMHY_ENABLE_BROWSER', '0')
    vi.resetModules()

    const { createServer } = await import('../src/server.js')
    const server = createServer()
    expect((server as any)._registeredTools?.fmhy_browser_verify).toBeUndefined()

    vi.unstubAllEnvs()
    vi.resetModules()
  })
})

describe('browserVerify: rendering', () => {
  it('reads a title and reports what it looked for', async () => {
    const fake = fakeBrowser()
    const result = await browserVerify(
      { url: 'https://example.com/', goal: 'a Download button' },
      { loadPlaywright: playwrightFrom(fake), totalTimeoutMs: 5_000 }
    )

    expect(result).toContain('opened https://example.com/ (headless)')
    expect(result).toContain('status 200')
    expect(result).toContain('title "Example"')
    expect(result).toContain('looking for: a Download button')
    expect(fake.closed).toHaveBeenCalledTimes(1)
  })

  it('reports download controls and file links it can see', async () => {
    const fake = fakeBrowser()
    const result = await browserVerify(
      { url: 'https://example.com/' },
      { loadPlaywright: playwrightFrom(fake), totalTimeoutMs: 5_000 }
    )

    expect(result).toContain('h1 "A Heading"')
    expect(result).toContain('download controls: Download')
    expect(result).toContain('magnet:?xt=urn:btih:abc')
    expect(result).toContain('visible text 1200 chars')
  })

  it('always closes the browser, even when navigation throws', async () => {
    const fake = fakeBrowser({
      goto: async () => {
        throw new Error('net::ERR_NAME_NOT_RESOLVED')
      },
    })

    const result = await browserVerify(
      { url: 'https://nope.invalid/' },
      { loadPlaywright: playwrightFrom(fake) }
    )

    expect(result).toContain('failed: net::ERR_NAME_NOT_RESOLVED')
    expect(fake.closed).toHaveBeenCalledTimes(1)
  })

  it('formats a timeout as a readable failure and still closes the browser', async () => {
    const fake = fakeBrowser({
      goto: async () => {
        throw new Error('page.goto: Timeout 15000ms exceeded.')
      },
    })

    const result = await browserVerify(
      { url: 'https://slow.example/' },
      { loadPlaywright: playwrightFrom(fake), navTimeoutMs: 15_000 }
    )

    expect(result).toContain('failed: page.goto: Timeout 15000ms exceeded.')
    expect(fake.closed).toHaveBeenCalledTimes(1)
  })

  it('honours a zero total timeout without hanging', async () => {
    const fake = fakeBrowser()
    const started = Date.now()
    const result = await browserVerify(
      { url: 'https://example.com/' },
      { loadPlaywright: playwrightFrom(fake), totalTimeoutMs: 0 }
    )

    expect(Date.now() - started).toBeLessThan(2_000)
    expect(result).toMatch(/Launch failed:/)
    expect(fake.closed).not.toHaveBeenCalled()
  })
})

describe('browserVerify: ad and popup handling', () => {
  it('aborts known ad hosts and lets the document through', async () => {
    const fake = fakeBrowser()
    await browserVerify(
      { url: 'https://example.com/' },
      { loadPlaywright: playwrightFrom(fake), totalTimeoutMs: 5_000 }
    )

    expect(await fake.route('https://doubleclick.net/ad.js', 'script')).toBe('aborted')
    expect(await fake.route('https://example.com/index.html', 'document')).toBe('continued')
    // Media and fonts are dropped because they only slow the page down.
    expect(await fake.route('https://example.com/clip.mp4', 'media')).toBe('aborted')
    expect(await fake.route('https://example.com/font.woff2', 'font')).toBe('aborted')
  })
})
