import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterAll, describe, expect, it } from 'vitest'

import {
  CORPUS_FILE,
  CORPUS_UNAVAILABLE_MESSAGE,
  CorpusUnavailableError,
  buildCorpus,
  fetchCorpus,
  loadBundledCorpus,
  readCorpusFile,
  selectSources,
  untarGz,
  writeCorpusFiles,
} from '../src/corpus.js'
import { checkInvariants, diffCorpus } from '../src/drift.js'
import type { Corpus, Entry, PageNode } from '../src/types.js'

// ---------------------------------------------------------------- tar helpers

function tarBlock(name: string, content: string): Buffer {
  const body = Buffer.from(content, 'utf8')
  const header = Buffer.alloc(512)
  header.write(name, 0, 100, 'utf8')
  header.write('0000644\0', 100, 'ascii')
  header.write('0000000\0', 108, 'ascii')
  header.write('0000000\0', 116, 'ascii')
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii')
  header.write('00000000000\0', 136, 'ascii')
  header.write('0', 156, 'ascii')
  header.write('ustar\0', 257, 'ascii')
  header.write('00', 263, 'ascii')
  header.fill(' ', 148, 156)
  let checksum = 0
  for (const byte of header) checksum += byte
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii')
  const padding = Buffer.alloc((512 - (body.length % 512)) % 512)
  return Buffer.concat([header, body, padding])
}

function makeTarGz(files: Array<[string, string]>): Buffer {
  const blocks = files.map(([name, content]) => tarBlock(name, content))
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

const scratch = mkdtempSync(path.join(tmpdir(), 'fmhy-corpus-test-'))
afterAll(() => rmSync(scratch, { recursive: true, force: true }))

// ---------------------------------------------------------------- corpus cache

describe('corpus cache contract', () => {
  it('exposes an absolute data/index.json path', () => {
    expect(path.isAbsolute(CORPUS_FILE)).toBe(true)
    expect(CORPUS_FILE.endsWith(`${path.sep}data${path.sep}index.json`)).toBe(true)
  })

  it('loadBundledCorpus reads only the local file', async () => {
    if (!existsSync(CORPUS_FILE)) {
      await expect(loadBundledCorpus()).rejects.toThrow(/No corpus at/)
      return
    }
    const corpus = await loadBundledCorpus()
    expect(Array.isArray(corpus.entries)).toBe(true)
    expect(corpus.entries.length).toBeGreaterThan(0)
  })

  it('reports a missing or malformed corpus clearly', async () => {
    const missing = path.join(scratch, 'missing.json')
    await expect(readCorpusFile(missing)).rejects.toThrow(/No corpus at/)

    const malformed = path.join(scratch, 'malformed.json')
    writeFileSync(malformed, '{not json')
    await expect(readCorpusFile(malformed)).rejects.toThrow(/not valid JSON/)

    const wrongShape = path.join(scratch, 'shape.json')
    writeFileSync(wrongShape, JSON.stringify({ entries: 'nope' }))
    await expect(readCorpusFile(wrongShape)).rejects.toThrow(/wrong shape/)
  })
})

// ---------------------------------------------------------------- tar walker

describe('tar reader', () => {
  it('walks 512-byte headers and reads file contents', () => {
    const gz = makeTarGz([
      ['edit-main/docs/video.md', '# ► Video\n* [A](https://a.example/)\n'],
      ['edit-main/README.md', 'ignored'],
    ])
    const files = untarGz(gz)
    expect(files.map((file) => file.path)).toEqual([
      'edit-main/docs/video.md',
      'edit-main/README.md',
    ])
    expect(files[0]!.data.toString('utf8')).toContain('[A](https://a.example/)')
  })

  it('extracts only docs pages, notes and added-dates.json', () => {
    const files = untarGz(
      makeTarGz([
        ['edit-main/docs/video.md', 'page'],
        ['edit-main/docs/.vitepress/notes/alpha-critical.md', 'note'],
        ['edit-main/docs/.vitepress/added-dates.json', '{}'],
        ['edit-main/docs/.vitepress/config.mts', 'ignored'],
        ['edit-main/docs/sub/nested.md', 'ignored'],
        ['edit-main/.github/README.md', 'ignored'],
      ]),
    )
    const sources = selectSources(files)
    expect([...sources.keys()].sort()).toEqual([
      'docs/.vitepress/added-dates.json',
      'docs/.vitepress/notes/alpha-critical.md',
      'docs/video.md',
    ])
  })
})

// ---------------------------------------------------------------- build offline

describe('buildCorpus', () => {
  const sources = new Map<string, string>([
    [
      'docs/video.md',
      [
        '# ► Video',
        '',
        '## ▷ Aggregators',
        '',
        '* 🌟 **[Alpha](https://alpha.example/)**, [2](https://alpha2.example/) - 4K / [Warning](https://github.com/fmhy/edit/blob/main/docs/.vitepress/notes/alpha-critical.md)',
        '* [Beta](https://beta.example/) - Ads',
        '* broken bullet',
      ].join('\n'),
    ],
    ['docs/unsafe.md', '# Unsafe\n\n* Beta - Caught with malware\n* Other - Caught with [malware](https://x.example/)\n'],
    ['docs/.vitepress/notes/alpha-critical.md', 'Do not use Alpha.'],
    [
      'docs/.vitepress/added-dates.json',
      JSON.stringify({
        'video.md|https://alpha.example/': '2024-12-01',
        'video.md|https://beta.example/': '2025-03-04',
        'not a key': 'ignored',
        'video.md|https://future.example/': 7,
      }),
    ],
  ])
  const corpus = buildCorpus(sources, 'deadbeef', '2026-01-01T00:00:00.000Z')

  it('parses entry pages and excludes non-entry pages', () => {
    expect(corpus.pages.map((page) => page.slug)).toEqual(['video'])
    expect(corpus.pages[0]!.title).toBe('Video')
    expect(corpus.entries).toHaveLength(2)
    expect(corpus.quarantine).toEqual(['* broken bullet'])
    expect(corpus.sourceSha).toBe('deadbeef')
    expect(corpus.fetchedAt).toBe('2026-01-01T00:00:00.000Z')
  })

  it('attaches critical notes, added dates and unsafe flags', () => {
    const alpha = corpus.entries.find((entry) => entry.name === 'Alpha')!
    const beta = corpus.entries.find((entry) => entry.name === 'Beta')!
    expect(alpha.criticalNote).toBe('Do not use Alpha.')
    expect(alpha.addedAt).toBe('2024-12-01')
    expect(beta.addedAt).toBe('2025-03-04')
    expect(beta.unsafe).toBe(true)
    expect(alpha.unsafe).toBeUndefined()
  })

  it('has no invariant failures except the expected tiny-corpus quarantine rate', () => {
    // One deliberate junk bullet out of three is 33%; the same corpus at real
    // FMHY scale (~16k bullets) is far below the 1% threshold.
    expect(checkInvariants(corpus).map((failure) => failure.check)).toEqual(['quarantine-rate'])
    expect(
      checkInvariants({ ...corpus, quarantine: [] }),
    ).toEqual([])
  })
})

// ---------------------------------------------------------------- drift

function entry(id: string, name: string, url: string, section: string): Entry {
  return {
    id,
    name,
    primaryUrl: url,
    alternates: [],
    tags: [],
    metaLinks: [],
    isIndex: false,
    page: 'video',
    section,
    anchor: section.toLowerCase(),
    fmhyUrl: `https://fmhy.net/video/#${section.toLowerCase()}`,
    parserVersion: 'test',
    sourceSha: 'sha',
  }
}

function page(slug: string, sections: Array<[string, number]>): PageNode {
  return {
    slug,
    title: slug,
    description: '',
    notes: [],
    sections: sections.map(([heading, depth]) => ({
      heading,
      anchor: heading.toLowerCase(),
      depth,
      entryIds: [],
    })),
  }
}

function corpus(overrides: Partial<Corpus>): Corpus {
  return {
    sourceSha: 'sha',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    parserVersion: 'test',
    pages: [],
    entries: [],
    quarantine: [],
    ...overrides,
  }
}

describe('diffCorpus', () => {
  const prev = corpus({
    sourceSha: 'prev',
    pages: [page('video', [['A', 1], ['B', 2]])],
    entries: [
      entry('video:a:one', 'One', 'https://one.example/', 'A'),
      entry('video:b:two', 'Two', 'https://two.example/', 'B'),
      entry('video:a:gone', 'Gone', 'https://gone.example/', 'A'),
    ],
    quarantine: ['* old junk'],
  })
  const next = corpus({
    sourceSha: 'next',
    pages: [page('video', [['A', 1], ['B', 2], ['C', 2]]), page('audio', [['D', 1]])],
    entries: [
      entry('video:a:one', 'One', 'https://one.example/', 'A'),
      entry('video:b:two', 'Two', 'https://two-new.example/', 'B'),
      entry('video:c:three', 'Three', 'https://three.example/', 'C'),
    ],
    quarantine: ['* old junk', '* new junk'],
  })

  it('reports pages, sections and entries that appeared or vanished', () => {
    const report = diffCorpus(prev, next)
    expect(report.addedPages).toEqual(['audio'])
    expect(report.removedPages).toEqual([])
    expect(report.addedSections).toEqual(['audio#d', 'video#c'])
    expect(report.addedEntries).toEqual([
      { name: 'Three', page: 'video', section: 'C' },
    ])
    expect(report.removedEntries).toEqual([{ name: 'Gone', page: 'video', section: 'A' }])
    expect(report.changedUrls).toEqual([
      { name: 'Two', from: 'https://two.example/', to: 'https://two-new.example/' },
    ])
    expect(report.unknownSyntax).toEqual(['* new junk'])
    expect(report.unchanged).toBe(false)
    expect(report.localSha).toBe('prev')
    expect(report.upstreamSha).toBe('next')
    expect(report.newFeatures).toContain('page: audio')
  })

  it('reports no drift for identical corpora', () => {
    const report = diffCorpus(prev, prev)
    expect(report.unchanged).toBe(true)
    expect(report.addedEntries).toEqual([])
    expect(report.removedEntries).toEqual([])
    expect(report.changedUrls).toEqual([])
  })
})

describe('checkInvariants', () => {
  it('accepts a coherent corpus', () => {
    const good = corpus({
      pages: [page('video', [['A', 1]])],
      entries: [entry('video:a:one', 'One', 'https://one.example/', 'A')],
    })
    expect(checkInvariants(good)).toEqual([])
  })

  it('fails on empty names, bad urls and orphaned sections', () => {
    const bad = corpus({
      pages: [page('video', [['A', 1]])],
      entries: [
        entry('video:a:noname', '   ', 'https://one.example/', 'A'),
        entry('video:a:badurl', 'Bad', 'magnet:?xt=urn:btih:1', 'Missing'),
      ],
    })
    const checks = checkInvariants(bad).map((failure) => failure.check)
    expect(checks).toContain('entry-name')
    expect(checks).toContain('entry-url')
    expect(checks).toContain('entry-section')
  })

  it('fails when quarantine reaches 1% of bullets', () => {
    const noisy = corpus({
      pages: [page('video', [['A', 1]])],
      entries: [entry('video:a:one', 'One', 'https://one.example/', 'A')],
      quarantine: ['* junk'],
    })
    const failure = checkInvariants(noisy).find((item) => item.check === 'quarantine-rate')
    expect(failure).toBeDefined()
    expect(failure!.actual).toContain('50.00%')
  })

  it('checks entry count against a baseline', () => {
    const small = corpus({
      pages: [page('video', [['A', 1]])],
      entries: [entry('video:a:one', 'One', 'https://one.example/', 'A')],
    })
    expect(checkInvariants(small, { entryCount: 100 }).map((item) => item.check)).toContain(
      'entry-count',
    )
    expect(checkInvariants(small, { entryCount: 1 })).toEqual([])
  })
})

// ---------------------------------------------------------------- shipped index

describe('shipped index resolution', () => {
  const tiny: Corpus = {
    sourceSha: 'sha',
    fetchedAt: '2026-01-01T00:00:00.000Z',
    parserVersion: 'test',
    pages: [],
    entries: [],
    quarantine: [],
  }

  function tempPaths(label: string): { dir: string; plain: string; gz: string } {
    const dir = mkdtempSync(path.join(scratch, `${label}-`))
    const plain = path.join(dir, 'index.json')
    return { dir, plain, gz: `${plain}.gz` }
  }

  it('prefers the plain index when both plain and .gz exist', async () => {
    const { plain, gz } = tempPaths('both')
    writeFileSync(plain, JSON.stringify({ ...tiny, sourceSha: 'plain' }))
    writeFileSync(gz, gzipSync(Buffer.from(JSON.stringify({ ...tiny, sourceSha: 'gz' }))))

    const corpus = await loadBundledCorpus({ plain, gz, allowNetwork: false })
    expect(corpus.sourceSha).toBe('plain')
  })

  it('falls back to the .gz twin when the plain index is absent', async () => {
    const { plain, gz } = tempPaths('gz-only')
    expect(existsSync(plain)).toBe(false)
    writeFileSync(gz, gzipSync(Buffer.from(JSON.stringify({ ...tiny, sourceSha: 'only-gz' }))))

    const corpus = await loadBundledCorpus({ plain, gz, allowNetwork: false })
    expect(corpus.sourceSha).toBe('only-gz')
  })

  it('throws a typed, plain-language error instead of a MISSING path', async () => {
    const { dir, plain, gz } = tempPaths('none')
    const error = await loadBundledCorpus({ plain, gz, allowNetwork: false }).then(
      () => null,
      (err: unknown) => err,
    )

    expect(error).toBeInstanceOf(CorpusUnavailableError)
    const err = error as CorpusUnavailableError
    expect(err.code).toBe('corpus_unavailable')
    expect(err.message).toBe(CORPUS_UNAVAILABLE_MESSAGE)
    expect(err.message).not.toMatch(/MISSING/)
    expect(err.message).not.toContain(dir)
    // The sentence names a command a non-technical user can actually run.
    expect(err.message).toContain('npx fmhy-mcp prepare')
  })

  it('turns a corrupt .gz into the same actionable error', async () => {
    const { plain, gz } = tempPaths('bad-gz')
    writeFileSync(gz, 'not gzip at all')

    const error = await loadBundledCorpus({ plain, gz, allowNetwork: false }).then(
      () => null,
      (err: unknown) => err,
    )

    expect(error).toBeInstanceOf(CorpusUnavailableError)
    expect((error as CorpusUnavailableError).message).not.toMatch(/MISSING/)
  })

  it('writeCorpusFiles writes both the plain index and the .gz twin', async () => {
    const { plain, gz } = tempPaths('write')
    const prepared = { ...tiny, sourceSha: 'prepared' }

    await writeCorpusFiles(prepared, { plain, gz })

    expect(existsSync(plain)).toBe(true)
    expect(existsSync(gz)).toBe(true)
    const corpus = await loadBundledCorpus({ plain, gz, allowNetwork: false })
    expect(corpus.sourceSha).toBe('prepared')
  })

  it('fetchCorpus refuses the network under FMHY_OFFLINE with the same plain message', async () => {
    const previous = process.env.FMHY_OFFLINE
    process.env.FMHY_OFFLINE = '1'
    try {
      const error = await fetchCorpus().then(
        () => null,
        (err: unknown) => err,
      )
      expect(error).toBeInstanceOf(CorpusUnavailableError)
      expect((error as CorpusUnavailableError).message).toBe(CORPUS_UNAVAILABLE_MESSAGE)
    } finally {
      if (previous === undefined) delete process.env.FMHY_OFFLINE
      else process.env.FMHY_OFFLINE = previous
    }
  })
})

// ---------------------------------------------------------------- live

describe.runIf(process.env.FMHY_LIVE === '1')('live corpus', () => {
  it(
    'fetches, parses and caches the real upstream corpus',
    async () => {
      const corpus = await fetchCorpus({ force: true })
      // eslint-disable-next-line no-console
      console.error(
        `[test] live corpus: ${corpus.entries.length} entries, ${corpus.pages.length} pages, ` +
          `${corpus.quarantine.length} quarantined, sha ${corpus.sourceSha}`,
      )
      expect(corpus.pages.length).toBeGreaterThanOrEqual(20)
      expect(corpus.entries.length).toBeGreaterThan(10_000)
      expect(corpus.quarantine.length).toBeLessThan(corpus.entries.length * 0.01)
      expect(corpus.sourceSha).toMatch(/^[a-f0-9]{40}([a-f0-9]{24})?$/)
      expect(checkInvariants(corpus, { entryCount: corpus.entries.length })).toEqual([])

      const again = await fetchCorpus()
      expect(again.sourceSha).toBe(corpus.sourceSha)
      expect(again.entries.length).toBe(corpus.entries.length)
    },
    180_000,
  )
})
