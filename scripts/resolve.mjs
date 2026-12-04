import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd() })
const c = new Client({name:'x',version:'1'}); await c.connect(t)
const [title, site] = [process.argv[2] ?? 'Inception', process.argv[3] ?? 'CineLite']
const r = await c.callTool({name:'fmhy_resolve',arguments:{titles:[title],site,type:'movie'}})
console.log(r.content.filter(x=>x.type==='text').map(x=>x.text).join('\n'))
await c.close()
