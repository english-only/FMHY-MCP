import { describe, expect, it } from 'vitest'
import { EntityIndex } from '../src/search.js'
import type { Corpus, Entry } from '../src/types.js'

function entry(over: Partial<Entry> & Pick<Entry, 'id' | 'name' | 'primaryUrl' | 'section' | 'page'>): Entry {
  return {
    alternates: [],
    tags: [],
    metaLinks: [],
    isIndex: false,
    anchor: over.section.toLowerCase().replace(/\s+/g, '-'),
    fmhyUrl: `https://fmhy.net/${over.page}/#${over.section.toLowerCase().replace(/\s+/g, '-')}`,
    parserVersion: 'test',
    sourceSha: 'test',
    ...over,
  }
}

function corpus(entries: Entry[]): Corpus {
  const byPage = new Map<string, Map<string, Entry[]>>()
  for (const e of entries) {
    const sections = byPage.get(e.page) ?? new Map<string, Entry[]>()
    const list = sections.get(e.section) ?? []
    list.push(e)
    sections.set(e.section, list)
    byPage.set(e.page, sections)
  }
  return {
    sourceSha: 'test',
    fetchedAt: new Date().toISOString(),
    parserVersion: 'test',
    quarantine: [],
    entries,
    pages: [...byPage.entries()].map(([slug, sections]) => ({
      slug,
      title: slug,
      description: `${slug} page`,
      notes: [],
      sections: [...sections.entries()].map(([heading, es]) => ({
        heading,
        anchor: heading.toLowerCase().replace(/\s+/g, '-'),
        depth: 2,
        entryIds: es.map((e) => e.id),
      })),
    })),
  }
}

const fixture = corpus([
  entry({
    id: 'video:stream-aggregators:cinelite',
    name: 'CineLite',
    primaryUrl: 'https://cinelite.xyz/',
    section: 'Stream Aggregators',
    page: 'video',
    tags: ['4K', 'Dual Audio', 'Ad-Toggle'],
    rank: 'super',
    metaLinks: [{ label: 'Status', url: 'https://rentry.co/cinelite' }],
  }),
  entry({
    id: 'video:anime-streaming:animepahe',
    name: 'animepahe',
    primaryUrl: 'https://animepahe.pw/',
    section: 'Anime Streaming',
    page: 'video',
    tags: ['Hard Sub', 'Dub'],
  }),
  entry({
    id: 'reading:books:annas-archive',
    name: "Anna's Archive",
    primaryUrl: 'https://annas-archive.org/',
    section: 'Books',
    page: 'reading',
    tags: ['Download'],
  }),
  entry({
    id: 'video:stream-aggregators:deadflix',
    name: 'Deadflix',
    primaryUrl: 'https://deadflix.example/',
    section: 'Stream Aggregators',
    page: 'video',
    removed: true,
  }),
])

describe('EntityIndex search', () => {
  const idx = new EntityIndex(fixture)

  it('indexes every entry', () => {
    expect(idx.size).toBe(4)
  })

  it('finds by name', () => {
    const hits = idx.search('CineLite')
    expect(hits[0]?.name).toBe('CineLite')
  })

  it('finds by partial name (prefix)', () => {
    const hits = idx.search('cine')
    expect(hits.some((h) => h.name === 'CineLite')).toBe(true)
  })

  it('finds by section words', () => {
    const hits = idx.search('anime streaming')
    expect(hits[0]?.name).toBe('animepahe')
  })

  it('filters by tag', () => {
    const hits = idx.search('stream', { tags: ['Dual Audio'] })
    expect(hits.map((h) => h.name)).toEqual(['CineLite'])
  })

  it('shows a removed entry only when it is the sole match, and flags it', () => {
    // Alone: disclosed with the flag, so the user learns it was delisted.
    const only = idx.search('deadflix')
    expect(only.map((h) => h.name)).toEqual(['Deadflix'])
    expect(only[0]?.removed).toBe(true)

    // Alongside live entries: never pads out a result set.
    const mixed = idx.search('stream aggregators')
    expect(mixed.map((h) => h.name)).toEqual(['CineLite'])

    // Explicitly requested: present.
    const explicit = idx.search('deadflix', { includeRemoved: true })
    expect(explicit.some((h) => h.name === 'Deadflix')).toBe(true)
  })

  it('needsDownload filters to download-ish sections', () => {
    const hits = idx.search('download', { needsDownload: true })
    expect(hits.some((h) => h.name === "Anna's Archive")).toBe(true)
  })

  it('respects limit', () => {
    expect(idx.search('video', { limit: 1 }).length).toBe(1)
  })

  it('returns an actionable message for no hits', () => {
    expect(idx.search('zzzzzzz')).toEqual([])
  })

  it('resolves entries by exact name, case-insensitively', () => {
    expect(idx.entry('cinelite')?.primaryUrl).toBe('https://cinelite.xyz/')
    expect(idx.entry('nope')).toBeUndefined()
  })

  it('opens a page TOC and a section', () => {
    expect(idx.page('video')?.sections).toHaveLength(2)
    const s = idx.section('video', 'Anime Streaming')
    expect(s?.entries.map((e) => e.name)).toEqual(['animepahe'])
  })

  it('lists categories with counts', () => {
    const cats = idx.categories()
    expect(cats.find((c) => c.slug === 'video')?.count).toBe(3)
    expect(cats.find((c) => c.slug === 'reading')?.count).toBe(1)
  })
})

describe('sentence queries', () => {
  const idx = new EntityIndex(fixture)

  it('falls back from AND to OR when every word cannot match', () => {
    // No single entry contains all of these words together.
    const hits = idx.search('download movies and tv shows')
    expect(hits.length).toBeGreaterThan(0)
    expect(idx.lastSearchWidened).toBe(true)
  })

  it('keeps AND semantics for short deliberate queries', () => {
    const hits = idx.search('anime streaming')
    expect(hits[0]?.name).toBe('animepahe')
    expect(idx.lastSearchWidened).toBe(false)
  })
})
