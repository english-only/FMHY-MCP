import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd() })
const c = new Client({name:'tv',version:'1'}); await c.connect(t)
const r = await c.callTool({name:'fmhy_resolve',arguments:{titles:['Breaking Bad'],site:'Flixer',type:'tv',season:1,episode:1}})
console.log(r.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'))
await c.close()
