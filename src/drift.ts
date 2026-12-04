/**
 * Upstream drift and corpus invariants.
 *
 * `diffCorpus` answers "what changed upstream since the copy we trust?".
 * `checkInvariants` answers "is the copy we just parsed internally coherent?".
 * Both are pure: no I/O, no network.
 */

import type { Corpus, DriftReport, Entry } from './types.js'

function sectionKey(page: string, anchor: string): string {
  return `${page}#${anchor}`
}

function entryKey(entry: Entry): string {
  return `${entry.page}\u0000${entry.name.toLowerCase()}`
}

function entryRef(entry: Entry): { name: string; page: string; section: string } {
  return { name: entry.name, page: entry.page, section: entry.section }
}

function byId(entries: Entry[]): Map<string, Entry> {
  const map = new Map<string, Entry>()
  for (const entry of entries) {
    if (!map.has(entry.id)) map.set(entry.id, entry)
  }
  return map
}

/** Entries grouped by page#anchor, for "section exists" checks. */
function sectionKeys(corpus: Corpus): Set<string> {
  const keys = new Set<string>()
  for (const page of corpus.pages) {
    for (const section of page.sections) {
      keys.add(sectionKey(page.slug, section.anchor))
    }
  }
  return keys
}

export function diffCorpus(prev: Corpus, next: Corpus): DriftReport {
  // Same upstream commit AND same parser means the same corpus. Say so immediately
  // instead of manufacturing diffs out of duplicate names (~N suffixed ids).
  // A different parser version is a real change even when the source is identical —
  // otherwise a parser fix looks like "nothing happened".
  if (prev.sourceSha && prev.sourceSha === next.sourceSha && prev.parserVersion === next.parserVersion) {
    return {
      checkedAt: new Date().toISOString(),
      localSha: prev.sourceSha,
      upstreamSha: next.sourceSha,
      unchanged: true,
      addedPages: [],
      removedPages: [],
      addedSections: [],
      addedEntries: [],
      removedEntries: [],
      changedUrls: [],
      unknownSyntax: [],
      newFeatures: [],
      invariants: [],
    }
  }

  const prevPages = new Set(prev.pages.map((page) => page.slug))
  const nextPages = new Set(next.pages.map((page) => page.slug))

  const addedPages = [...nextPages].filter((slug) => !prevPages.has(slug)).sort()
  const removedPages = [...prevPages].filter((slug) => !nextPages.has(slug)).sort()

  const prevSections = new Set<string>()
  for (const page of prev.pages) {
    for (const section of page.sections) prevSections.add(sectionKey(page.slug, section.anchor))
  }
  const nextSections = new Set<string>()
  for (const page of next.pages) {
    for (const section of page.sections) nextSections.add(sectionKey(page.slug, section.anchor))
  }
  const addedSections = [...nextSections].filter((key) => !prevSections.has(key)).sort()

  const prevEntries = byId(prev.entries)
  const nextEntries = byId(next.entries)
  const addedEntries = next.entries
    .filter((entry) => !prevEntries.has(entry.id))
    .map(entryRef)
  const removedEntries = prev.entries
    .filter((entry) => !nextEntries.has(entry.id))
    .map(entryRef)

  // The same product can move URL without changing its id; compare name+page.
  const prevByName = new Map<string, Entry>()
  for (const entry of prev.entries) {
    const key = entryKey(entry)
    if (!prevByName.has(key)) prevByName.set(key, entry)
  }
  const changedUrls: DriftReport['changedUrls'] = []
  const seenChange = new Set<string>()
  for (const entry of next.entries) {
    const before = prevByName.get(entryKey(entry))
    if (!before || before.primaryUrl === entry.primaryUrl) continue
    const key = `${entryKey(entry)}\u0000${before.primaryUrl}`
    if (seenChange.has(key)) continue
    seenChange.add(key)
    changedUrls.push({ name: entry.name, from: before.primaryUrl, to: entry.primaryUrl })
  }

  const prevQuarantine = new Set(prev.quarantine)
  const unknownSyntax = [...new Set(next.quarantine)].filter((line) => !prevQuarantine.has(line))

  const newFeatures: string[] = []
  for (const slug of addedPages) newFeatures.push(`page: ${slug}`)
  for (const page of next.pages) {
    for (const section of page.sections) {
      if (section.depth === 1 && !prevSections.has(sectionKey(page.slug, section.anchor))) {
        newFeatures.push(`section: ${sectionKey(page.slug, section.anchor)}`)
      }
    }
  }
  for (const entry of next.entries) {
    if (entry.isIndex && !prevEntries.has(entry.id)) {
      newFeatures.push(`index: ${entry.name} (${entry.page})`)
    }
  }

  const unchanged =
    prev.sourceSha === next.sourceSha &&
    addedPages.length === 0 &&
    removedPages.length === 0 &&
    addedSections.length === 0 &&
    addedEntries.length === 0 &&
    removedEntries.length === 0 &&
    changedUrls.length === 0 &&
    unknownSyntax.length === 0

  return {
    checkedAt: new Date().toISOString(),
    localSha: prev.sourceSha,
    upstreamSha: next.sourceSha,
    unchanged,
    addedPages,
    removedPages,
    addedSections,
    addedEntries,
    removedEntries,
    changedUrls,
    unknownSyntax,
    newFeatures,
    invariants: checkInvariants(next),
  }
}

export function checkInvariants(
  corpus: Corpus,
  baseline?: { entryCount: number },
): DriftReport['invariants'] {
  const failures: DriftReport['invariants'] = []

  const missingNames = corpus.entries.filter((entry) => !entry.name.trim())
  if (missingNames.length > 0) {
    failures.push({
      check: 'entry-name',
      expected: 'every entry has a non-empty name',
      actual: `${missingNames.length} without a name (first id: ${missingNames[0]!.id})`,
    })
  }

  const badUrls = corpus.entries.filter((entry) => !/^https?:\/\/\S+$/i.test(entry.primaryUrl))
  if (badUrls.length > 0) {
    const sample = badUrls
      .slice(0, 3)
      .map((entry) => `${entry.name}=${entry.primaryUrl || '(empty)'}`)
      .join(', ')
    failures.push({
      check: 'entry-url',
      expected: 'every entry has an http(s) primaryUrl',
      actual: `${badUrls.length} invalid (${sample})`,
    })
  }

  const bullets = corpus.entries.length + corpus.quarantine.length
  const rate = bullets === 0 ? 0 : (corpus.quarantine.length / bullets) * 100
  if (rate >= 1) {
    failures.push({
      check: 'quarantine-rate',
      expected: 'quarantined bullets < 1% of all bullets',
      actual: `${rate.toFixed(2)}% (${corpus.quarantine.length}/${bullets})`,
    })
  }

  if (baseline) {
    const expected = baseline.entryCount
    if (expected > 0) {
      const delta = ((corpus.entries.length - expected) / expected) * 100
      if (Math.abs(delta) > 20) {
        failures.push({
          check: 'entry-count',
          expected: `entry count within ±20% of ${expected}`,
          actual: `${corpus.entries.length} (${delta >= 0 ? '+' : ''}${delta.toFixed(1)}%)`,
        })
      }
    }
  }

  const sections = sectionKeys(corpus)
  const orphaned = corpus.entries.filter(
    (entry) => !sections.has(sectionKey(entry.page, entry.anchor)),
  )
  if (orphaned.length > 0) {
    failures.push({
      check: 'entry-section',
      expected: 'every entry belongs to an existing section on its page',
      actual: `${orphaned.length} orphaned (e.g. ${orphaned[0]!.name} on ${orphaned[0]!.page}#${orphaned[0]!.anchor})`,
    })
  }

  return failures
}
