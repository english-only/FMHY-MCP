/**
 * Confirmation for client-rendered sites, with nothing to install.
 *
 * A single-page app returns the same HTML for every path, so plain HTTP cannot
 * tell a real title page from a 404. The fix is a rendering proxy: someone else
 * runs a real browser, we get the resulting title. One request, no Playwright,
 * no Chromium download, no browser opening on the user's machine.
 *
 * Measured: 4-14 s per URL. Slow for a default path, fine for an explicit check.
 *
 * PRIVACY: the URL is sent to a third party (r.jina.ai) to be rendered. Never
 * send a URL containing a token, and disclose this whenever it is used.
 */

import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface RenderResult {
  ok: boolean
  /** `<title>` of the rendered page. */
  title?: string
  /** Where the page actually landed. Catches rotated domains. */
  finalUrl?: string
  /** Whether the expected title appears in the rendered page. */
  matched: boolean
  ms: number
  /** Served from the local cache instead of a fresh render. */
  cached?: boolean
  /** First part of the rendered text, for callers that need to scan it. */
  text?: string
  /** Why it failed, in plain language. */
  reason?: string
}

// ------------------------------------------------------------------ cache

const MEMORY = new Map<string, RenderResult>()
const TTL_MS = 24 * 60 * 60 * 1000
const EXPECTED_KEY = '__expected'

function cacheDir(): string {
  const override = process.env.FMHY_RENDER_CACHE_DIR?.trim()
  if (override) return override
  const root = dirname(fileURLToPath(import.meta.url))
  // Works from both src/ and dist/.
  let dir = root
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(join(dir, 'package.json'))) break
    dir = dirname(dir)
  }
  return join(dir, 'data', 'cache', 'render')
}

function cachePath(url: string): string {
  const hash = createHash('sha256').update(url).digest('hex').slice(0, 24)
  return join(cacheDir(), `${hash}.json`)
}

async function readRenderCache(url: string): Promise<{ expected: string; result: RenderResult } | null> {
  const memory = MEMORY.get(url)
  if (memory) return { expected: (memory as RenderResult & { [EXPECTED_KEY]?: string })[EXPECTED_KEY] ?? '', result: memory }

  try {
    const raw = await readFile(cachePath(url), 'utf8')
    const parsed = JSON.parse(raw) as { at: number; expected: string; result: RenderResult }
    if (Date.now() - parsed.at > TTL_MS) return null
    MEMORY.set(url, { ...parsed.result, [EXPECTED_KEY]: parsed.expected } as RenderResult)
    return parsed
  } catch {
    return null
  }
}

async function writeRenderCache(url: string, expected: string, result: RenderResult): Promise<void> {
  try {
    await mkdir(cacheDir(), { recursive: true })
    await writeFile(cachePath(url), JSON.stringify({ at: Date.now(), expected, result }), 'utf8')
  } catch {
    // Caching is an optimisation; never fail a resolve over it.
  }
}

const RENDERER = 'https://r.jina.ai/'

function normalize(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Loose title match: "Dune Part Two" should match "Dune: Part Two (2024)". */
export function titleMatches(rendered: string, expected: string): boolean {
  const want = normalize(expected)
  if (!want) return false
  const hay = normalize(rendered)
  if (hay.includes(want)) return true

  // Every meaningful word of the title must appear.
  const words = want.split(' ').filter((w) => w.length > 2)
  if (!words.length) return false
  return words.every((w) => hay.includes(w))
}

export async function confirmByRender(
  url: string,
  expectedTitle: string,
  opts: { timeoutMs?: number; refresh?: boolean } = {}
): Promise<RenderResult> {
  const started = Date.now()
  const timeout = opts.timeoutMs ?? 45_000

  // Rendering is the slowest thing this server does (4-30 s). A confirmed page
  // does not change minute to minute, so cache it — keyed by URL, 24 h TTL.
  // `FMHY_NO_RENDER_CACHE=1` disables it, which tests need so a stale entry for
  // the same URL cannot mask the stub.
  const useCache = !opts.refresh && process.env.FMHY_NO_RENDER_CACHE !== '1'
  const cached = useCache ? await readRenderCache(url) : null
  if (cached && cached.expected === expectedTitle) return { ...cached.result, ms: 0, cached: true }

  const result = await renderOnce(url, expectedTitle, timeout)
  if (result.ok && useCache) await writeRenderCache(url, expectedTitle, result)
  return result
}

async function renderOnce(url: string, expectedTitle: string, timeout: number): Promise<RenderResult> {
  const started = Date.now()

  try {
    const res = await fetch(`${RENDERER}${url}`, {
      headers: {
        accept: 'text/plain',
        'user-agent': 'fmhy-mcp/0.1 (+https://github.com/fmhy/edit)',
        // Ask for a short payload; we only need the head, not the content.
        'x-respond-with': 'markdown',
      },
      signal: AbortSignal.timeout(timeout),
    })

    const body = await res.text()
    const ms = Date.now() - started

    if (!res.ok) {
      return {
        ok: false,
        matched: false,
        ms,
        reason: `rendering service returned HTTP ${res.status}`,
      }
    }

    const title = /^Title:\s*(.+)$/m.exec(body)?.[1]?.trim()
    const finalUrl = /^Final URL:\s*(\S+)$/m.exec(body)?.[1]?.trim()

    const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim()
    const haystack = [title, heading, body.slice(0, 4000)].filter(Boolean).join('\n')

    return {
      ok: true,
      ...(title ? { title } : {}),
      ...(finalUrl ? { finalUrl } : {}),
      matched: titleMatches(haystack, expectedTitle),
      ms,
      text: body.replace(/\s+/g, ' ').slice(0, 4000),
      ...(title || heading ? {} : { reason: 'rendered page had no title' }),
    }
  } catch (err) {
    return {
      ok: false,
      matched: false,
      ms: Date.now() - started,
      reason:
        (err as Error).name === 'TimeoutError'
          ? 'rendering timed out'
          : `rendering failed: ${(err as Error).message}`,
    }
  }
}

/**
 * Plain-language summary, deliberately blunt. The person reading this is not
 * expected to know what a client-rendered site is.
 */
export function describeRender(r: RenderResult, expected: string, url: string): string[] {
  if (!r.ok) {
    return [
      `I could NOT confirm this link (${r.reason}).`,
      'That does not mean it is broken — it means I could not check it.',
      `Check it yourself: ${url}`,
    ]
  }
  if (r.matched) {
    const lines = [`CONFIRMED: the page really does show "${r.title ?? expected}".`]
    if (r.finalUrl && r.finalUrl !== url) {
      lines.push(`The site has moved: it now lives at ${r.finalUrl}. Use that address instead.`)
    }
    return lines
  }
  return [
    `I could NOT confirm this link. The page opened but did not mention "${expected}".`,
    `What it showed instead: ${r.title ?? '(no title)'}`,
    'The title may be spelled differently on that site, or the page may be empty.',
    `Check it yourself: ${url}`,
  ]
}
