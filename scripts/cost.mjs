import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
const t = new StdioClientTransport({ command:'node', args:['dist/cli.js'], cwd: process.cwd() })
const c = new Client({name:'c',version:'1'}); await c.connect(t)
const { tools } = await c.listTools()
console.log('tool definitions:', Math.round(JSON.stringify(tools).length/4), 'tokens for', tools.length, 'tools')
const instr = t.stderr ? '' : ''
await c.close()
