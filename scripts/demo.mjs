import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd() })
const c = new Client({name:'demo',version:'1'}); await c.connect(t)
const call = async (n,a) => (await c.callTool({name:n,arguments:a})).content.filter(x=>x.type==='text').map(x=>x.text).join('\n')
console.log(await call('fmhy_resolve',{titles:['Dune Part Two'],site:'Flixer',type:'movie'}))
console.log('\n\n' + '='.repeat(60) + '\n')
console.log((await call('fmhy_resolve',{titles:['Inception'],site:'SweetFox',type:'movie'})).split('\n').slice(0,12).join('\n'))
await c.close()
