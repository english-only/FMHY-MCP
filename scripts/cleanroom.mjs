#!/usr/bin/env node
/**
 * Cleanroom acceptance test for the shipped package.
 *
 * Proves the single promise this phase makes: a fresh `npm i fmhy-mcp` works on
 * the first tool call, offline, with no `prepare` step, because the index ships
 * inside the tarball.
 *
 * What it does, in order:
 *   1. `npm pack` this package (runs prepack: build + prepare, so both
 *      data/index.json and data/index.json.gz are fresh).
 *   2. Inspect the tarball and fail if either index file is missing.
 *   3. Install the tarball into a brand-new directory.
 *   4. Launch the installed server over stdio from that directory, with
 *      FMHY_OFFLINE=1 so only the shipped files can satisfy it.
 *   5. Call `fmhy_search` and require real entries back.
 *
 * Usage: node scripts/cleanroom.mjs
 *        KEEP=1 node scripts/cleanroom.mjs   # keep temp dirs for debugging
 */

import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.env.KEEP === '1'
const work = mkdtempSync(path.join(tmpdir(), 'fmhy-cleanroom-'))
const installDir = path.join(work, 'consumer')

const step = (message) => console.log(`\n▸ ${message}`)
const ok = (message) => console.log(`  ✓ ${message}`)

function fail(reason) {
  console.log(`\nFAIL ${reason}`)
  console.log(`  temp dir: ${work}`)
  if (!keep) rmSync(work, { recursive: true, force: true })
  process.exit(1)
}

function run(command, args, options = {}) {
  return execFileSync(command, args, {
    cwd: packageRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
    ...options,
  })
}

function textOf(result) {
  return (result.content ?? [])
    .filter((part) => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

async function searchFromInstalledPackage(label, { expectError = false } = {}) {
  const cli = path.join(installDir, 'node_modules', 'fmhy-mcp', 'dist', 'cli.js')
  if (!existsSync(cli)) fail(`${label}: installed package has no dist/cli.js at ${cli}`)

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli],
    cwd: installDir,
    env: { FMHY_OFFLINE: '1' },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString()
  })

  const client = new Client({ name: 'fmhy-cleanroom', version: '0.0.0' })
  try {
    await client.connect(transport)
    const result = await client.callTool({
      name: 'fmhy_search',
      arguments: { query: 'anime streaming', limit: 5 },
    })
    const text = textOf(result)

    if (expectError) {
      const expected = 'I could not load the FMHY index; run `npx fmhy-mcp prepare` once with internet'
      if (text.trim() !== expected) {
        fail(`${label}: expected the plain-language corpus message, got:\n${text || '(empty)'}`)
      }
      if (/MISSING|at \/|\.ts:\d|Error:/i.test(text)) {
        fail(`${label}: error text leaks an internal path or stack trace:\n${text}`)
      }
      ok(`${label}: plain-language message, no path or stack trace`)
      return 0
    }

    if (result.isError) {
      fail(`${label}: fmhy_search returned an error: ${text || '(empty)'}`)
    }
    if (/MISSING|No corpus at|could not load/i.test(text)) {
      fail(`${label}: tool output leaks a corpus-loading failure:\n${text}`)
    }

    const entries = text.split('\n').filter((line) => /^- \*\*.+ — .+ · <https?:\/\//.test(line))
    if (entries.length < 3) {
      fail(`${label}: expected at least 3 real entries, got ${entries.length}:\n${text.slice(0, 1200)}`)
    }
    if (!/matches? for "anime streaming"/i.test(text)) {
      fail(`${label}: unexpected response shape:\n${text.slice(0, 800)}`)
    }
    ok(`${label}: ${entries.length} real entries, e.g. ${entries[0].slice(0, 110)}`)
    return entries.length
  } finally {
    await client.close().catch(() => {})
    if (stderr.trim()) console.log(`  [server stderr] ${stderr.trim().split('\n').slice(0, 6).join('\n  [server stderr] ')}`)
  }
}

async function main() {
  console.log(`cleanroom root: ${work}`)

  // 1. Pack. `npm pack` runs prepack, which builds and prepares both index files.
  step('npm pack (runs prepack: build + prepare)')
  run('npm', ['pack', '--pack-destination', work, '--loglevel=error'])
  const tarball = readdirSync(work).find((file) => file.endsWith('.tgz'))
  if (!tarball) fail('npm pack produced no .tgz')
  const tarballPath = path.join(work, tarball)
  const tarballBytes = readFileSync(tarballPath).length
  ok(`${tarball} (${(tarballBytes / 1024 / 1024).toFixed(2)} MB)`)

  // 2. Inspect the tarball contents without installing anything yet.
  step('inspect tarball contents')
  const listing = run('tar', ['-tzf', tarballPath], { cwd: work })
  const names = listing.split('\n').map((line) => line.trim()).filter(Boolean)
  for (const required of ['package/dist/cli.js', 'package/data/index.json', 'package/data/index.json.gz']) {
    if (!names.includes(required)) fail(`tarball is missing ${required}`)
    ok(required)
  }
  if (names.some((name) => name.startsWith('package/data/corpus/') || name.startsWith('package/data/cache/'))) {
    fail('tarball contains local caches (data/corpus or data/cache)')
  }
  ok('no local caches in the tarball')

  // 3. Install into a fresh consumer directory.
  step('install tarball into a fresh consumer directory')
  mkdirSync(installDir, { recursive: true })
  writeFileSync(
    path.join(installDir, 'package.json'),
    JSON.stringify({ name: 'fmhy-cleanroom-consumer', private: true, type: 'module' }, null, 2),
  )
  run('npm', ['install', tarballPath, '--no-audit', '--no-fund', '--loglevel=error'], { cwd: installDir })
  const installed = path.join(installDir, 'node_modules', 'fmhy-mcp')
  if (!existsSync(path.join(installed, 'data', 'index.json'))) {
    fail('installed package has no data/index.json')
  }
  ok('installed package contains data/index.json')

  // 4 + 5. Launch over stdio from the consumer dir and search.
  step('launch installed server over stdio (FMHY_OFFLINE=1, no prepare) and search')
  await searchFromInstalledPackage('first run, plain index')

  // 6. Same package, plain index moved aside: the .gz twin must take over.
  step('remove the plain index from the installed package and search again')
  renameSync(path.join(installed, 'data', 'index.json'), path.join(work, 'index.json.moved'))
  await searchFromInstalledPackage('gz fallback')

  // 7. Both files gone: the user must see one plain sentence, never a stack trace.
  step('remove both index files and confirm the failure is actionable')
  renameSync(path.join(installed, 'data', 'index.json.gz'), path.join(work, 'index.json.gz.moved'))
  await searchFromInstalledPackage('missing corpus', { expectError: true })

  console.log('\nPASS cleanroom: shipped index serves real entries with zero setup')
  if (!keep) rmSync(work, { recursive: true, force: true })
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error))
})
