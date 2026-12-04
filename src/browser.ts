/**
 * Consent-gated browser fallback. Only reachable when FMHY_ENABLE_BROWSER=1 and
 * the agent passed consent:true after the user explicitly agreed.
 *
 * Kept in its own file so `playwright` is an optional import: someone who never
 * opts in never loads it, and never needs it installed.
 *
 * Every operation carries a timeout and the whole run has one hard deadline, so a
 * hung page or a challenge wall can never leave the tool (or an overnight agent
 * run) waiting forever.
 */

export interface BrowserVerifyInput {
  url: string
  goal?: string
}

/** Injection seam used by tests. Production never passes this. */
export interface BrowserVerifyDeps {
  /** Resolves the `playwright` module. Throws when Playwright is not installed. */
  loadPlaywright?: () => Promise<unknown>
  /** Fallback binary tried when the bundled Chromium cannot launch. */
  executablePath?: string
  /** Hard ceiling for the whole call, including launch and close. */
  totalTimeoutMs?: number
  /** Ceiling for the navigation itself. */
  navTimeoutMs?: number
  /** How long to keep waiting for the page to render real text. */
  settleTimeoutMs?: number
}

const INSTALL = [
  'Playwright is not installed, so I cannot open a browser.',
  '',
  'To enable this permanently:',
  '  npm i -g playwright && npx playwright install chromium',
  'then set FMHY_ENABLE_BROWSER=1 in your MCP server config.',
  '',
  'Nothing was opened and nothing was downloaded.',
].join('\n')

const DEFAULT_TOTAL_TIMEOUT_MS = 30_000
const DEFAULT_NAV_TIMEOUT_MS = 15_000
const DEFAULT_SETTLE_TIMEOUT_MS = 12_000

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

// Typed loosely on purpose: `playwright` is an optional install, so importing its
// types would make the whole project fail to typecheck for users who never opt in.
type ChromiumLike = {
  launch(opts?: Record<string, unknown>): Promise<BrowserLike>
}

type BrowserLike = {
  newContext(opts?: Record<string, unknown>): Promise<any>
  close(): Promise<void>
}

export async function browserVerify(
  input: BrowserVerifyInput,
  deps: BrowserVerifyDeps = {}
): Promise<string> {
  const deadline = Date.now() + (deps.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS)
  const remaining = () => Math.max(0, deadline - Date.now())

  let chromium: ChromiumLike
  try {
    const mod = (await (deps.loadPlaywright ?? loadPlaywright)()) as { chromium: ChromiumLike }
    chromium = mod.chromium
  } catch {
    return INSTALL
  }

  const launchArgs: Record<string, unknown> = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  }

  let browser: BrowserLike
  try {
    browser = await withTimeout(
      chromium.launch(launchArgs),
      remaining(),
      'launch'
    )
  } catch {
    // Fall back to a system Chromium if the bundled browser is missing.
    try {
      browser = await withTimeout(
        chromium.launch({ ...launchArgs, executablePath: deps.executablePath ?? '/usr/bin/chromium' }),
        remaining(),
        'launch (system chromium)'
      )
    } catch (err) {
      return `${INSTALL}\n\nLaunch failed: ${message(err)}`
    }
  }

  const out: string[] = [`opened ${input.url} (headless)`]

  // The browser is closed in `finally`, so an error anywhere below still cleans up.
  try {
    const context = await withTimeout(
      browser.newContext({ userAgent: USER_AGENT }),
      remaining(),
      'new context'
    )

    const page: any = await withTimeout<any>(context.newPage(), remaining(), 'new page')

    // These hosts are popup farms. Close anything the page tries to open.
    context.on('page', (p: any) => {
      if (p !== page) p.close().catch(() => {})
    })

    // Drop ads, media and fonts: they cost seconds and tell us nothing about
    // whether the page renders. Anything failing to parse just loads normally.
    await context.route('**/*', (route: any) => {
      try {
        const req = route.request()
        const host = new URL(req.url()).hostname
        const blocked =
          /(doubleclick|googlesyndication|adservice|popads|popcash|propeller|onclickads|exoclick|juicyads|trafficjunky|mgid|revcontent|taboola|outbrain)/i
        const type = req.resourceType()
        if (blocked.test(host) || type === 'media' || type === 'font') {
          return route.abort().catch(() => {})
        }
      } catch {
        // about:blank, data: URLs and anything unparseable: just let it through.
      }
      return route.continue().catch(() => {})
    })

    let status: number | undefined
    try {
      const res = await page.goto(input.url, {
        waitUntil: 'domcontentloaded',
        timeout: Math.min(deps.navTimeoutMs ?? DEFAULT_NAV_TIMEOUT_MS, remaining()),
      })
      status = res?.status()
    } catch (err) {
      out.push(`failed: ${message(err)}`)
      out.push(`final url ${page.url()}`)
      return out.join('\n')
    }

    out.push(`status ${status ?? 'unknown'}`)

    // Wait for the page to actually put content on screen. Bot walls and
    // client-rendered shells finish well after `domcontentloaded`, and the
    // evaluate below throws if it runs mid-navigation.
    const settleBudget = () =>
      Math.min(deps.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS, remaining())

    let state = await settleText(page, settleBudget())

    let summary = await readSummary(page, remaining())

    // A challenge page often navigates under us once. Re-read after it settles.
    if (!summary) {
      state = await settleText(page, settleBudget())
      summary = await readSummary(page, remaining())
    }

    out.push(`final url ${page.url()}`)
    if (normaliseUrl(page.url()) !== normaliseUrl(input.url)) {
      out.push('⚠ redirected — the stored link may be stale')
    }

    const title = await withTimeout(page.title(), remaining(), 'reading the title').catch(
      () => '(unreadable)'
    )
    out.push(`title ${JSON.stringify(title)}`)

    if (!summary) {
      out.push('failed: the page kept navigating, so its content could not be read')
      return out.join('\n')
    }

    out.push(`h1 ${JSON.stringify(summary.h1)}`)
    out.push(`visible text ${summary.bodyLength} chars`)
    out.push(
      summary.downloadish.length
        ? `download controls: ${summary.downloadish.join(' | ')}`
        : 'download controls: none visible'
    )
    if (summary.links.length) out.push(`file/torrent links: ${summary.links.join(' | ')}`)
    if (input.goal) out.push(`looking for: ${input.goal}`)

    if (state === 'wall') {
      out.push('⚠ stopped at a bot/challenge wall — the browser never reached the page itself')
    } else if (state === 'empty') {
      out.push('⚠ the page is an empty shell — its content is built in the browser and did not appear')
    } else if (input.goal && !summary.downloadish.length) {
      out.push(`⚠ the page rendered, but nothing matching "${input.goal}" was visible`)
    }

    return out.join('\n')
  } catch (err) {
    out.push(`failed: ${message(err)}`)
    return out.join('\n')
  } finally {
    // Never leave a browser process behind, even if close itself hangs.
    await withTimeout(browser.close(), 5_000, 'close').catch(() => {})
  }
}

// ------------------------------------------------------------------ helpers

function loadPlaywright(): Promise<unknown> {
  const specifier = 'playwright'
  return import(/* @vite-ignore */ specifier)
}

function message(err: unknown): string {
  if (err instanceof Error) return err.message.split('\n')[0] ?? err.message
  return String(err)
}

function normaliseUrl(raw: string): string {
  try {
    const u = new URL(raw)
    u.hash = ''
    return u.href.replace(/\/$/, '')
  } catch {
    return raw
  }
}

/** Rejects (and so caps) a promise that takes longer than `ms`. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  if (ms <= 0) return Promise.reject(new Error(`timed out before ${label}`))
  let timer: NodeJS.Timeout | undefined
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out during ${label}`)), Math.min(ms, 2 ** 31 - 1))
  })
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer)
  }) as Promise<T>
}

/**
 * What the browser ended up looking at.
 * - `content` — real page text on screen.
 * - `wall`    — a bot/challenge interstitial (Anubis, Cloudflare, ...) that never cleared.
 * - `empty`   — a shell whose body has no text at all; content never rendered.
 */
type PageState = 'content' | 'wall' | 'empty'

const WALL_MARKERS =
  /making sure you.re not a bot|checking your browser|verify you are human|just a moment|enable javascript and cookies|ddos-guard|attention required/i

/**
 * Poll until the page has content, the challenge clears, or the budget runs out.
 *
 * A challenge page puts its own text on screen, so "has text" is not enough to
 * call it rendered: the wall marker is checked on every poll and the page is
 * given the full budget to move past it.
 */
async function settleText(page: any, budgetMs: number): Promise<PageState> {
  const until = Date.now() + budgetMs
  let sawText = false

  for (;;) {
    // The evaluate itself is capped: during an Anubis proof-of-work the renderer
    // can block long enough that the budget would otherwise be meaningless.
    const probe = await withTimeout<{ chars: number; sample: string }>(
      page.evaluate(() => {
        const body = document.body
        const text = body ? body.innerText : ''
        return { chars: text.length, sample: text.slice(0, 400) }
      }),
      Math.max(1, Math.min(5_000, until - Date.now())),
      'reading the page'
    )
      // A navigation destroys the execution context; wait and read the new one.
      .catch(() => null)

    if (probe) {
      if (probe.chars > 0) sawText = true
      const walled = WALL_MARKERS.test(probe.sample)
      if (probe.chars > 200 && !walled) return 'content'
      // Past the deadline, report what is actually on screen right now.
      if (Date.now() >= until) return walled ? 'wall' : sawText ? 'content' : 'empty'
    } else if (Date.now() >= until) {
      return sawText ? 'content' : 'empty'
    }

    await page.waitForTimeout(Math.min(500, Math.max(0, until - Date.now()))).catch(() => {})
  }
}

interface PageSummary {
  h1: string
  downloadish: string[]
  links: string[]
  bodyLength: number
}

/**
 * Read the page. Written without any inner function declarations or arrow
 * helpers: esbuild's `keepNames` (used by tsx) injects a `__name()` call into
 * those, and that helper does not exist in the browser, so the evaluate would
 * fail with "ReferenceError: __name is not defined".
 */
async function readSummary(page: any, budgetMs: number): Promise<PageSummary | null> {
  try {
    const value = await withTimeout(
      page.evaluate(() => {
        const h1El = document.querySelector('h1')
        const h1 = (h1El && h1El.textContent ? h1El.textContent : '').replace(/\s+/g, ' ').trim()

        const buttons: string[] = []
        const controls = Array.from(document.querySelectorAll('button,a,[role=button]'))
        for (const el of controls) {
          const text = (el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim()
          if (text && text.length < 60) buttons.push(text)
        }

        const downloadish: string[] = []
        for (const text of buttons) {
          if (/download|magnet|torrent|save/i.test(text) && downloadish.indexOf(text) === -1) {
            downloadish.push(text)
          }
          if (downloadish.length >= 10) break
        }

        const links: string[] = []
        const anchors = Array.from(document.querySelectorAll('a[href]')) as HTMLAnchorElement[]
        for (const a of anchors) {
          const href = a.href
          if (links.indexOf(href) !== -1) continue
          if (/\.(torrent|m3u8|mkv|mp4|zip)$/i.test(href) || href.indexOf('magnet:') === 0) {
            links.push(href)
          }
          if (links.length >= 10) break
        }

        return {
          h1,
          downloadish,
          links,
          bodyLength: document.body ? document.body.innerText.length : 0,
        }
      }),
      Math.max(1, budgetMs),
      'summarising the page'
    )
    return value as PageSummary
  } catch {
    return null
  }
}
