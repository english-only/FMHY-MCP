// End-to-end smoke test: connect to the real MCP server over stdio and drive it
// exactly as a client would. No mocks.
//
// Run: node scripts/smoke.mjs

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const transport = new StdioClientTransport({
  command: 'npx',
  args: ['tsx', 'src/cli.ts'],
  cwd: process.cwd(),
  stderr: 'pipe',
})
transport.stderr?.on('data', (d) => process.stderr.write(`[server] ${d}`))

const client = new Client({ name: 'smoke', version: '0.0.0' })
await client.connect(transport)

function text(res) {
  return (res.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join('\n')
}

const show = (label, body, max = 900) =>
  console.log(`\n──── ${label} ────\n${body.length > max ? body.slice(0, max) + '\n…' : body}`)

let failures = 0
const check = (label, cond, detail = '') => {
  if (!cond) {
    failures++
    console.log(`✗ ${label} ${detail}`)
  } else {
    console.log(`✓ ${label}`)
  }
}

// 1. tools
const { tools } = await client.listTools()
const names = tools.map((t) => t.name).sort()
console.log(`tools (${names.length}): ${names.join(', ')}`)
check('6 tools by default (browser is opt-in)', names.length === 6, `got ${names.length}`)
check('browser tool absent by default', !names.includes('fmhy_browser_verify'))
check('all expected tools present', [
  'fmhy_search',
  'fmhy_open',
  'fmhy_shortlist',
  'fmhy_resolve',
  'fmhy_capability',
  'fmhy_refresh',
].every((n) => names.includes(n)))

// 2. search
const search = await client.callTool({ name: 'fmhy_search', arguments: { query: 'anime streaming', limit: 5 } })
const s = text(search)
show('fmhy_search "anime streaming"', s)
check('search returns entries for the query', /Anime/i.test(s) && s.includes('<https://'))

// 3. open a page TOC
const page = await client.callTool({ name: 'fmhy_open', arguments: { page: 'video' } })
const p = text(page)
show('fmhy_open page:"video"', p, 500)
check('page TOC has sections + anchors', p.includes('fmhy.net/video/#'))

// 4. open one entry
const entry = await client.callTool({ name: 'fmhy_open', arguments: { entry: 'CineLite' } })
const e = text(entry)
show('fmhy_open entry:"CineLite"', e)
// Check the *shape* of the answer, not a hardcoded domain: FMHY rotates domains
// (cinelite.xyz -> cinelite.st during this project), and a smoke test that pins a
// domain fails for a reason that has nothing to do with the code.
check(
  'entry has url + section',
  /https:\/\/[a-z0-9.-]*cinelite\.[a-z]+/i.test(e) && /Stream Aggregators/i.test(e)
)

// 5. shortlist without verification (fast, no network to targets)
const shortlist = await client.callTool({
  name: 'fmhy_shortlist',
  arguments: { goal: 'download movies', needsDownload: true, limit: 4 },
})
const sl = text(shortlist)
show('fmhy_shortlist "download movies"', sl, 1200)
check('shortlist tells the agent to prove capability', /fmhy_capability/.test(sl))
check('shortlist ends by asking for titles', /ask the user which specific titles/i.test(sl))

// 6. resources
const { resources } = await client.listResources()
console.log(`\nresources: ${resources.map((r) => r.uri ?? r.name).join(', ')}`)
const legend = await client.readResource({ uri: 'fmhy://legend' })
show('resource fmhy://legend', legend.contents?.[0]?.text ?? '', 300)

await client.close()

console.log(`\n${failures === 0 ? 'SMOKE PASSED' : `SMOKE FAILED (${failures})`}`)
process.exit(failures === 0 ? 0 : 1)
