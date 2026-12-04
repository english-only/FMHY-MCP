import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd(), env: { ...process.env, FMHY_ENABLE_BROWSER:'1' } })
const c = new Client({name:'c',version:'1'}); await c.connect(t)
const r = await c.callTool({ name:'fmhy_browser_verify', arguments:{ url:'https://example.com', consent:false } })
console.log(r.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'))
await c.close()
