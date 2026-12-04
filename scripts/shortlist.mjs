import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'npx', args:['tsx','src/cli.ts'], cwd: process.cwd() })
const c = new Client({name:'x',version:'1'}); await c.connect(t)
const [goal, filter] = [process.argv[2] ?? 'download movies', process.argv[3]]
const r = await c.callTool({name:'fmhy_shortlist',arguments:{goal,needsDownload:true,limit:3}})
const text = r.content.filter(x=>x.type==='text').map(x=>x.text).join('\n')
console.log(text.replace(/\n\nNext:[\s\S]*$/,''))
if (filter) console.log('\n[contains "'+filter+'":', text.includes(filter) + ']')
await c.close()
