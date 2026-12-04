#!/usr/bin/env node
/**
 * fmhy-mcp CLI
 *
 *   fmhy-mcp                 run the MCP server over stdio
 *   fmhy-mcp prepare         build data/index.json from the corpus (no network if cached)
 *   fmhy-mcp refresh         fetch upstream, report drift, apply only with --apply
 *   fmhy-mcp doctor          check local state; --upstream also inspects FMHY for new features
 *   fmhy-mcp verify "<q>"    resolve a title from the shell, for debugging
 */

import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

import { fetchCorpus, loadBundledCorpus, CORPUS_FILE } from './corpus.js'
import { checkInvariants, diffCorpus } from './drift.js'
import { ensureTmdb, resolveIdentity } from './identity.js'
import { EntityIndex } from './search.js'
import { createServer } from './server.js'
import { detectSite, resolveOnSite } from './sites.js'
import type { ContentType } from './types.js'

const here = dirname(fileURLToPath(import.meta.url))
const pkgRoot = join(here, '..')

async function cmdServe() {
  const server = createServer()
  const transport = new StdioServerTransport()
  await server.connect(transport)
  // stdio is the protocol channel: never write to stdout. Log to stderr.
  console.error('fmhy-mcp ready (stdio)')
}

async function cmdPrepare() {
  const corpus = await fetchCorpus()
  const idx = new EntityIndex(corpus)
  await mkdir(join(pkgRoot, 'data'), { recursive: true })
  const tmp = join(pkgRoot, 'data', 'index.json.tmp')
  await writeFile(
    tmp,
    JSON.stringify(
      {
        sourceSha: corpus.sourceSha,
        fetchedAt: corpus.fetchedAt,
        parserVersion: corpus.parserVersion,
        pages: corpus.pages,
        entries: corpus.entries,
        quarantine: corpus.quarantine,
      },
      null,
      0
    )
  )
  await rename(tmp, join(pkgRoot, 'data', 'index.json'))
  console.log(`prepared ${idx.size} entries from ${corpus.pages.length} pages`)
}

async function cmdRefresh(apply: boolean) {
  const prev = await loadBundledCorpus().catch(() => null)
  // Conditional, not forced: an unchanged upstream answers 304 in ~1.4 s.
  const next = await fetchCorpus()

  if (!prev) {
    console.log('No local corpus to compare against; writing fresh index.')
    if (apply) await cmdPrepare()
    else console.log('Dry run. Pass --apply to write.')
    return
  }

  const report = diffCorpus(prev, next)
  const inv = checkInvariants(next, { entryCount: prev.entries.length })
  report.invariants = inv

  console.log(JSON.stringify(report, null, 2))

  if (!apply) {
    console.log('\nDry run. Nothing written. Pass --apply to adopt (after user approval).')
    return
  }
  if (inv.length) {
    console.error('\nRefusing to apply: invariants failed. Local corpus untouched.')
    process.exitCode = 1
    return
  }
  await cmdPrepare()
}

async function cmdDoctor(upstream: boolean) {
  const checks: string[] = []
  let corpus
  try {
    corpus = await loadBundledCorpus()
    const s = await stat(CORPUS_FILE).catch(() => null)
    checks.push(`corpus: ${corpus.entries.length} entries, ${corpus.pages.length} pages`)
    checks.push(`sha: ${corpus.sourceSha}`)
    checks.push(`fetched: ${corpus.fetchedAt}`)
    if (s) checks.push(`cache size: ${(s.size / 1024).toFixed(0)} KB`)
    if (corpus.quarantine.length) {
      checks.push(`⚠ ${corpus.quarantine.length} bullet(s) unparsed`)
      for (const q of corpus.quarantine.slice(0, 5)) checks.push(`   ${q.slice(0, 100)}`)
    }
  } catch (err) {
    checks.push(`corpus: MISSING (${(err as Error).message})`)
    checks.push('  run: fmhy-mcp prepare')
  }
  console.log(checks.join('\n'))

  if (!upstream) return

  console.log('\n--- inspecting upstream ---')
  const next = await fetchCorpus()
  const prev = await loadBundledCorpus().catch(() => null)
  if (!prev) {
    console.log(`upstream: ${next.entries.length} entries across ${next.pages.length} pages`)
    return
  }
  const report = diffCorpus(prev, next)
  console.log(JSON.stringify(report, null, 2))
}

async function cmdVerify(title: string, site?: string) {
  const idx = new EntityIndex(await loadBundledCorpus())
  const entry = site
    ? idx.entry(site)
    : idx.byId.get(idx.search(title, { limit: 1 })[0]?.id ?? '')
  if (!entry) {
    console.error(`no FMHY entry for ${site ?? title}`)
    process.exitCode = 1
    return
  }
  const domain = new URL(entry.primaryUrl).hostname
  const profile = await detectSite(domain)
  let identity = await resolveIdentity({ title, type: 'movie' as ContentType })
  if (
    identity.tmdb === undefined &&
    [...profile.archetypeTemplates, ...profile.routes].some((t) => /\{tmdb\}|:tmdb/i.test(t))
  ) {
    identity = await ensureTmdb(identity)
  }
  const result = await resolveOnSite(identity, profile)
  console.log(JSON.stringify({ entry: entry.name, domain, profile, result }, null, 2))
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2)
  switch (cmd) {
    case undefined:
    case 'serve':
      return cmdServe()
    case 'prepare':
      return cmdPrepare()
    case 'refresh':
      return cmdRefresh(rest.includes('--apply'))
    case 'doctor':
      return cmdDoctor(rest.includes('--upstream'))
    case 'verify': {
      const title = rest[0]
      if (!title) {
        console.error('usage: fmhy-mcp verify "<title>" [site]')
        process.exitCode = 2
        return
      }
      return cmdVerify(title, rest[1])
    }
    case '--version':
    case '-v': {
      const pkg = JSON.parse(await readFile(join(pkgRoot, 'package.json'), 'utf8'))
      console.log(pkg.version)
      return
    }
    case '--help':
    case '-h':
      console.log(
        [
          'fmhy-mcp — navigate fmhy.net natively',
          '',
          '  fmhy-mcp                  run the MCP server (stdio)',
          '  fmhy-mcp prepare          build the local index',
          '  fmhy-mcp refresh          report upstream changes (--apply to adopt)',
          '  fmhy-mcp doctor           local state (--upstream to inspect FMHY)',
          '  fmhy-mcp verify <title>   resolve one title from the shell',
          '',
          'env:',
          '  FMHY_ENABLE_BROWSER=1     register the consent-gated browser tool',
        ].join('\n')
      )
      return
    default:
      console.error(`unknown command: ${cmd} (try --help)`)
      process.exitCode = 2
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack || err.message : String(err))
  process.exit(1)
})
