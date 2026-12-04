import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const run = async (env) => {
  const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd(), env: { ...process.env, ...env } })
  const c = new Client({name:'g',version:'1'}); await c.connect(t)
  const { tools } = await c.listTools()
  await c.close()
  return tools.map(x=>x.name).sort()
}
const off = await run({})
const on = await run({ FMHY_ENABLE_BROWSER:'1' })
console.log('default :', off.length, off.join(', '))
console.log('opted in:', on.length, on.join(', '))
console.log('gate works:', !off.includes('fmhy_browser_verify') && on.includes('fmhy_browser_verify'))
