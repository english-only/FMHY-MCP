/**
 * Live probe for the consent-gated Playwright fallback.
 *
 * Calls the real `browserVerify()` from src/browser.ts against a host that plain
 * HTTP clients cannot read. Run with tsx, because src/ is TypeScript:
 *
 *   npx tsx scripts/browser-probe.mjs
 *   npx tsx scripts/browser-probe.mjs https://flystream.net/
 *
 * Playwright is NOT a project dependency. Install it by hand first:
 *   npm i --no-save playwright && npx playwright install chromium
 */

const url = process.argv[2] ?? 'https://miruro.cx/'
const goal = process.argv[3] ?? 'a Download button or a watch link'

const { browserVerify } = await import('../src/browser.ts')

const started = Date.now()
const out = await browserVerify({ url, goal })
const ms = Date.now() - started

console.log(out)
console.log('')
console.log(`--- took ${ms}ms ---`)
