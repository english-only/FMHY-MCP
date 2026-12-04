import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

import { parseMarkdown } from '../src/parse.js'

const fixture = (name: string): string =>
  readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')

const video = () => parseMarkdown(fixture('video.md'), { page: 'video', sourceSha: 'fixture-sha' })
const sample = () => fixture('sample.md')

describe('parseMarkdown: real video.md', () => {
  it('parses more than 950 entries and leaves at most 2 bullets unmodelled', () => {
    const { entries, quarantine } = video()
    expect(entries.length).toBeGreaterThan(950)
    expect(quarantine.length).toBeLessThanOrEqual(2)
  })

  it('captures the SweetFox grammar in full', () => {
    const { entries } = video()
    const entry = entries.find((candidate) => candidate.name === 'SweetFox')
    expect(entry).toBeDefined()
    expect(entry!.rank).toBe('super')
    expect(entry!.primaryUrl).toBe('https://sweetfox.st/')
    expect(entry!.alternates.map((link) => link.url)).toEqual([
      'http://sweetfox.app/',
      'https://111flix.net/',
    ])
    expect(entry!.tags).toEqual(['4K', 'Dual Audio', 'External Subs', 'Ad-Toggle'])
    expect(entry!.metaLinks).toEqual([])
    expect(entry!.section).toBe('Stream Aggregators')
    expect(entry!.anchor).toBe('stream-aggregators')
    expect(entry!.fmhyUrl).toBe('https://fmhy.net/video/#stream-aggregators')
    expect(entry!.id).toBe('video:stream-aggregators:sweetfox')
    expect(entry!.isIndex).toBe(false)
    expect(entry!.parserVersion).toBe('fmhy-parse@1.4.0')
  })

  it('splits descriptor links into metaLinks', () => {
    const { entries } = video()
    const cineLite = entries.find((candidate) => candidate.name === 'CineLite')
    expect(cineLite).toBeDefined()
    expect(cineLite!.tags).toEqual(['4K', 'Dual Audio', 'Ad-Toggle'])
    expect(cineLite!.metaLinks).toEqual([
      { label: 'Status', url: 'https://rentry.co/cinelite' },
      { label: 'Discord', url: 'https://discord.gg/x8EZ4mpdCA' },
    ])
  })

  it('marks 🌐 entries as indexes without downgrading their rank', () => {
    const { entries } = video()
    const everythingMoe = entries.find((candidate) => candidate.name === 'EverythingMoe')
    expect(everythingMoe).toBeDefined()
    expect(everythingMoe!.isIndex).toBe(true)
    expect(everythingMoe!.rank).toBe('index')
  })

  it('separates Note prose from entries', () => {
    const { notes, entries } = video()
    expect(notes.length).toBeGreaterThan(10)
    expect(notes.some((note) => note.includes('adblocker'))).toBe(true)
    expect(entries.every((entry) => !/^Note\b/i.test(entry.name))).toBe(true)
  })

  it('parses every bullet in video.md, including Nyaa Tools', () => {
    const { quarantine, entries } = video()
    expect(quarantine).toEqual([])
    // `* ⭐ **Nyaa Tools** - [Add Features](…) / [TUI](…)` used to be dropped.
    const nyaa = entries.find((e) => e.name === 'Nyaa Tools')
    expect(nyaa).toBeDefined()
    expect(nyaa!.primaryUrl).toContain('Nyaa-Enhancer')
  })

  it('builds sections with anchors and entry ids', () => {
    const { sections, entries } = video()
    const streaming = sections.find((section) => section.anchor === 'stream-aggregators')
    expect(streaming).toBeDefined()
    expect(streaming!.depth).toBe(2)
    expect(streaming!.entryIds.length).toBeGreaterThan(10)
    const ids = new Set(entries.map((entry) => entry.id))
    expect(streaming!.entryIds.every((id) => ids.has(id))).toBe(true)
    expect(sections.some((section) => section.depth === 1 && section.anchor === 'streaming-sites')).toBe(
      true,
    )
  })

  it('gives every entry a unique id, suffixing real upstream duplicates', () => {
    const { entries, duplicates } = video()
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(entries.length)
    expect(duplicates).toBeGreaterThan(0)
  })

  it('gives every entry a name, http url, page and section', () => {
    const { entries } = video()
    for (const entry of entries) {
      expect(entry.name.length).toBeGreaterThan(0)
      expect(entry.primaryUrl).toMatch(/^https?:\/\//)
      expect(entry.page).toBe('video')
      expect(entry.section.length).toBeGreaterThan(0)
      expect(entry.fmhyUrl).toBe(`https://fmhy.net/video/#${entry.anchor}`)
    }
  })
})

describe('parseMarkdown: grammar edge cases', () => {
  const opts = {
    page: 'demo',
    sourceSha: 'abc123',
    criticalNotes: new Map([['alpha', 'Read this before using Alpha.']]),
    addedDates: new Map([['alpha', '2025-01-02']]),
    removed: new Set(['beta']),
    unsafe: new Set(['gamma']),
  }
  const parsed = () => parseMarkdown(sample(), opts)
  const byName = (name: string) => {
    const entry = parsed().entries.find((candidate) => candidate.name === name)
    expect(entry, `expected entry ${name}`).toBeDefined()
    return entry!
  }

  it('parses rank, bold name, alternates, tags and metaLinks', () => {
    const alpha = byName('Alpha')
    expect(alpha.rank).toBe('super')
    expect(alpha.alternates).toEqual([
      { label: '2', url: 'https://alpha2.example/' },
      { label: 'AlphaAlt', url: 'https://alphaalt.example/' },
    ])
    expect(alpha.tags).toEqual(['4K', 'Dual Audio'])
    expect(alpha.metaLinks).toEqual([{ label: 'Discord', url: 'https://discord.gg/a' }])
    expect(alpha.criticalNote).toBe('Read this before using Alpha.')
    expect(alpha.addedAt).toBe('2025-01-02')
    expect(alpha.removed).toBeUndefined()
    expect(alpha.unsafe).toBeUndefined()
  })

  it('keeps balanced parentheses inside a destination', () => {
    const beta = byName('Beta')
    expect(beta.primaryUrl).toBe('https://beta.example/(x)')
    expect(beta.tags).toEqual(['Ads'])
    expect(beta.metaLinks.map((link) => link.label)).toEqual(['Status', 'Grading'])
    expect(beta.removed).toBe(true)
  })

  it('flags indexes without treating them as ordinary links', () => {
    const gamma = byName('Gamma')
    expect(gamma.isIndex).toBe(false)
    expect(gamma.unsafe).toBe(true)
    const index = byName('Index Site')
    expect(index.isIndex).toBe(true)
    expect(index.rank).toBe('index')
  })

  it('treats a sole labelled link in the tail as a metaLink', () => {
    expect(byName('Delta').metaLinks).toEqual([
      { label: 'Mirrors', url: 'https://mirrors.example/' },
    ])
    expect(byName('Delta').tags).toEqual([])
  })

  it('strips invisible characters from link labels', () => {
    expect(byName('Zeta').primaryUrl).toBe('https://zeta.example/')
  })

  it('uses the deepest heading as the section and keeps h3 depth', () => {
    const eta = byName('Eta')
    expect(eta.section).toBe('Sub Section')
    expect(eta.anchor).toBe('sub-section')
    expect(eta.tags).toEqual(['Tag with [inline](https://inline.example/) link'])
    const sections = parsed().sections
    expect(sections.find((section) => section.anchor === 'sub-section')!.depth).toBe(3)
    expect(byName('Theta').anchor).toBe('notes-tips-1')
  })

  it('skips ↪️ cross-links instead of inventing entries', () => {
    expect(parsed().entries.some((entry) => entry.name === 'Elsewhere')).toBe(false)
  })

  it('quarantines bullets it cannot model, never silently dropping them', () => {
    const { quarantine } = parsed()
    expect(quarantine).toHaveLength(2)
    expect(quarantine[0]).toContain('**Warning**')
    expect(quarantine[1]).toBe('* not an entry at all')
  })

  it('puts Note lines in notes, not entries', () => {
    const { notes } = parsed()
    expect(notes).toHaveLength(1)
    expect(notes[0]).toContain('prose note')
  })

  it('is deterministic', () => {
    expect(parseMarkdown(sample(), opts)).toEqual(parseMarkdown(sample(), opts))
  })
})

describe('duplicate entry names', () => {
  const markdown = [
    '# ► AI',
    '',
    '## ▷ Multiple Model Sites',
    '',
    '* [Arena](https://arena-a.example/) - Chat',
    '* [Arena](https://arena-b.example/) - Chat',
    '* [Arena](https://arena-c.example/) - Chat',
  ].join('\n')

  it('suffixes colliding ids and keeps every entry', () => {
    const { entries, duplicates } = parseMarkdown(markdown, { page: 'ai', sourceSha: 'x' })
    expect(entries).toHaveLength(3)
    expect(entries.map((entry) => entry.id)).toEqual([
      'ai:multiple-model-sites:arena',
      'ai:multiple-model-sites:arena~2',
      'ai:multiple-model-sites:arena~3',
    ])
    expect(duplicates).toBe(2)
    expect(entries.map((entry) => entry.primaryUrl)).toEqual([
      'https://arena-a.example/',
      'https://arena-b.example/',
      'https://arena-c.example/',
    ])
  })

  it('reports one duplicate for a single collision', () => {
    const two = markdown.split('\n').slice(0, 6).join('\n')
    const { entries, duplicates } = parseMarkdown(two, { page: 'ai', sourceSha: 'x' })
    expect(entries).toHaveLength(2)
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(2)
    expect(duplicates).toBe(1)
  })
})

describe('second entry grammar (unlinked tool collections)', () => {
  const md = [
    '## Tools',
    '',
    '* **Spotify Tools** - [Friend Activity](https://spotivity.me/) / [Mute Ads](https://play.google.com/store/apps/x)',
    '* IPFS Tools - [Resources](https://awesome.ipfs.tech/) / [Extension](https://github.com/ipfs/ipfs-companion)',
    '* **Streaming: [Stream Site List](https://example.com/video/)**',
    '* Human Interface Guidelines: [Windows](https://learn.microsoft.com/) / [Gnome](https://developer.gnome.org/)',
  ].join('\n')

  const result = parseMarkdown(md, { page: 'misc', sourceSha: 'test' })

  it('models an unlinked bold name with linked parts', () => {
    const e = result.entries.find((x) => x.name === 'Spotify Tools')
    expect(e).toBeDefined()
    expect(e!.primaryUrl).toBe('https://spotivity.me/')
    expect(e!.alternates.map((a) => a.url)).toContain('https://play.google.com/store/apps/x')
  })

  it('models an unlinked plain name with a dash separator', () => {
    const e = result.entries.find((x) => x.name === 'IPFS Tools')
    expect(e).toBeDefined()
    expect(e!.primaryUrl).toBe('https://awesome.ipfs.tech/')
    expect(e!.alternates).toHaveLength(1)
  })

  it('unwraps a labelled bold link', () => {
    const e = result.entries.find((x) => x.name === 'Stream Site List')
    expect(e).toBeDefined()
    expect(e!.primaryUrl).toBe('https://example.com/video/')
  })

  it('models a colon-prefixed collection', () => {
    const e = result.entries.find((x) => x.name === 'Human Interface Guidelines')
    expect(e).toBeDefined()
    expect(e!.alternates).toHaveLength(1)
  })

  it('leaves nothing quarantined for these shapes', () => {
    expect(result.quarantine).toEqual([])
  })
})
