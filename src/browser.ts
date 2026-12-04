/**
 * Consent-gated browser fallback. Only reachable when FMHY_ENABLE_BROWSER=1 and
 * the agent passed consent:true after the user explicitly agreed.
 *
 * Kept in its own file so `playwright` is an optional import: someone who never
 * opts in never loads it, and never needs it installed.
 */

export interface BrowserVerifyInput {
  url: string
  goal?: string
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

// Typed loosely on purpose: `playwright` is an optional install, so importing its
// types would make the whole project fail to typecheck for users who never opt in.
type ChromiumLike = {
  launch(opts?: Record<string, unknown>): Promise<{
    newContext(opts?: Record<string, unknown>): Promise<any>
    close(): Promise<void>
  }>
}

export async function browserVerify(input: BrowserVerifyInput): Promise<string> {
  let chromium: ChromiumLike['launch'] extends never ? never : any
  try {
    const specifier = 'playwright'
    const mod = (await import(/* @vite-ignore */ specifier)) as { chromium: any }
    chromium = mod.chromium
  } catch {
    return INSTALL
  }

  const launchArgs: Record<string, unknown> = {
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  }

  let browser
  try {
    browser = await chromium.launch(launchArgs)
  } catch {
    // Fall back to a system Chromium if the bundled browser is missing.
    try {
      browser = await chromium.launch({ ...launchArgs, executablePath: '/usr/bin/chromium' })
    } catch (err) {
      return `${INSTALL}\n\nLaunch failed: ${(err as Error).message}`
    }
  }

  const context = await browser.newContext({
    userAgent:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  })

  // These hosts are popup farms. Close anything the page tries to open.
  context.on('page', (p: any) => {
    if (p !== context.pages()[0]) p.close().catch(() => {})
  })

  // Block the usual ad/redirect networks so the page measures something real.
  await context.route('**/*', (route: any) => {
    const host = new URL(route.request().url()).hostname
    const blocked = /(doubleclick|googlesyndication|adservice|popads|popcash|propeller|onclickads|exoclick|juicyads|trafficjunky|mgid|revcontent|taboola|outbrain)/i
    return blocked.test(host) ? route.abort() : route.continue()
  })

  const page = await context.newPage()
  const out: string[] = [`opened ${input.url} (headless)`]

  try {
    const res = await page.goto(input.url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    out.push(`status ${res?.status() ?? 'unknown'}`)
    out.push(`final url ${page.url()}`)
    if (page.url() !== input.url) out.push('⚠ redirected — the stored link may be stale')
    out.push(`title ${JSON.stringify(await page.title())}`)

    await page.waitForTimeout(1500)

    const summary = await page.evaluate(() => {
      const text = (el: Element | null) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim()
      const h1 = text(document.querySelector('h1'))
      const buttons = [...document.querySelectorAll('button,a,[role=button]')]
        .map((b) => text(b))
        .filter((t) => t && t.length < 60)
      const downloadish = [
        ...new Set(
          buttons.filter((t) => /download|magnet|torrent|save/i.test(t)).slice(0, 10)
        ),
      ]
      const links = [...document.querySelectorAll('a[href]')]
        .map((a) => (a as HTMLAnchorElement).href)
        .filter((h) => /\.(torrent|m3u8|mkv|mp4|zip)$/i.test(h) || h.startsWith('magnet:'))
        .slice(0, 10)
      return { h1, downloadish, links, bodyLength: document.body?.innerText.length ?? 0 }
    })

    out.push(`h1 ${JSON.stringify(summary.h1)}`)
    out.push(`visible text ${summary.bodyLength} chars`)
    out.push(
      summary.downloadish.length
        ? `download controls: ${summary.downloadish.join(' | ')}`
        : 'download controls: none visible'
    )
    if (summary.links.length) out.push(`file/torrent links: ${summary.links.join(' | ')}`)
    if (input.goal) out.push(`looking for: ${input.goal}`)
    if (summary.bodyLength < 50) out.push('⚠ page looks empty — possible challenge or block')
  } catch (err) {
    out.push(`failed: ${(err as Error).message}`)
  } finally {
    await browser.close().catch(() => {})
  }

  return out.join('\n')
}
