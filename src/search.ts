/**
 * Entity-level search.
 *
 * FMHY's own search index is section-level (1361 documents), which is right for
 * a website and wrong for pinpoint resolution. So we build an entity index and
 * mirror FMHY's tuned tokenizer + boosting so results still feel like the site.
 *
 * Config mirrored from the site's published `__VP_SITE_DATA__`:
 *   title x3, sub-heading x1.5, /posts x0.1, /non-english x0.5,
 *   combineWith AND, prefix on, fuzzy off.
 */

import MiniSearch from 'minisearch'
import type { Corpus, Entry } from './types.js'

const INVISIBLE = /[\u2060\u200B-\u200D\uFEFF]/g
const TOKEN_SPLIT = /[\s\-_/\\,.;:!?(){}[\]"'`<>|+=*&^%$#@~]+/
const INNER_SEPARATOR = /[_\-/]/
const CAMEL_BOUNDARY = /(?<=[a-z])(?=[A-Z])/

function decodeEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
}

function cleanTerm(t: string): string {
  return decodeEntities(t).replace(INVISIBLE, '').replace(/^\.+|\.+$/g, '')
}

function isIndexable(t: string): boolean {
  return t.length >= 2 && /[\p{L}\p{N}]/u.test(t)
}

export function tokenize(text: string): string[] {
  return decodeEntities(text)
    .replace(INVISIBLE, '')
    .split(TOKEN_SPLIT)
    .filter(Boolean)
}

export function processTerm(term: string): string | string[] | null {
  const cleaned = cleanTerm(term)
  const full = cleaned.toLowerCase()
  if (!isIndexable(full)) return null

  const out = new Set<string>([full])
  const segments = cleaned.split('.').filter(Boolean)
  for (const segment of segments) {
    const parts = segment
      .split(INNER_SEPARATOR)
      .flatMap((p) => p.split(CAMEL_BOUNDARY))
      .map((p) => p.toLowerCase())
      .filter(Boolean)
    if (segments.length > 1) out.add(segment.toLowerCase())
    if (parts.length > 1) {
      for (const part of parts) out.add(part)
      out.add(parts.join(''))
    }
  }

  const terms = [...out].filter(isIndexable)
  return terms.length > 1 ? terms : (terms[0] ?? null)
}

/** Fields we index. `name` dominates; the rest break ties. */
const FIELDS = ['name', 'tags', 'section', 'pageTitle', 'url', 'note'] as const

const STORE_FIELDS = [
  'name',
  'primaryUrl',
  'tags',
  'section',
  'page',
  'anchor',
  'fmhyUrl',
  'rank',
  'isIndex',
  'removed',
  'unsafe',
] as const

export interface SearchDoc {
  id: string
  name: string
  tags: string
  section: string
  pageTitle: string
  url: string
  note: string
  primaryUrl: string
  page: string
  anchor: string
  fmhyUrl: string
  rank: string
  isIndex: boolean
  removed: boolean
  unsafe: boolean
}

export interface SearchHit {
  id: string
  name: string
  primaryUrl: string
  tags: string[]
  section: string
  page: string
  fmhyUrl: string
  rank?: string
  isIndex: boolean
  removed: boolean
  unsafe: boolean
  score: number
}

export interface SearchOptions {
  limit?: number
  tags?: string[]
  needsDownload?: boolean
  includeRemoved?: boolean
  sort?: 'relevance' | 'recent'
}

const PAGE_TITLES = new Map<string, string>()

function toDoc(e: Entry): SearchDoc {
  return {
    id: e.id,
    name: e.name,
    tags: e.tags.join(' '),
    section: e.section,
    pageTitle: PAGE_TITLES.get(e.page) ?? e.page,
    url: e.primaryUrl,
    note: e.note ?? '',
    primaryUrl: e.primaryUrl,
    page: e.page,
    anchor: e.anchor,
    fmhyUrl: e.fmhyUrl,
    rank: e.rank ?? '',
    isIndex: e.isIndex,
    removed: Boolean(e.removed),
    unsafe: Boolean(e.unsafe),
  }
}

export class EntityIndex {
  readonly mini: MiniSearch<SearchDoc>
  readonly byId: Map<string, Entry>
  readonly corpus: Corpus
  /** Colliding ids that got a `~N` suffix. Surfaced by `doctor`. */
  readonly duplicateIds: number
  /** True when the last search had to relax AND into OR to find anything. */
  lastSearchWidened = false

  constructor(corpus: Corpus) {
    // FMHY legitimately lists the same site twice in one section, which makes a
    // content-derived id collide. No entry is ever dropped: colliding ids get a
    // `~N` suffix so every curated bullet survives into the index.
    const unique: Entry[] = []
    const seen = new Set<string>()
    let duplicates = 0
    for (const e of corpus.entries) {
      if (!seen.has(e.id)) {
        unique.push(e)
        seen.add(e.id)
        continue
      }
      duplicates++
      let n = 2
      let id = `${e.id}~${n}`
      while (seen.has(id)) id = `${e.id}~${++n}`
      unique.push({ ...e, id })
      seen.add(id)
    }

    this.corpus = { ...corpus, entries: unique }
    this.duplicateIds = duplicates
    this.byId = new Map(unique.map((e) => [e.id, e]))

    for (const p of corpus.pages) PAGE_TITLES.set(p.slug, p.title)

    this.mini = new MiniSearch<SearchDoc>({
      fields: [...FIELDS],
      storeFields: [...STORE_FIELDS],
      tokenize,
      processTerm,
      searchOptions: {
        boost: { name: 3, section: 1.5, pageTitle: 1.2, url: 1.5, tags: 1.2 },
        combineWith: 'AND',
        prefix: true,
        fuzzy: false,
      },
    })
    this.mini.addAll(unique.map(toDoc))
  }

  get size(): number {
    return this.corpus.entries.length
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100)

    // AND is right for short, deliberate queries ("anime streaming") and wrong for
    // a sentence ("download movies and tv shows"), where requiring every word
    // returns nothing. So: try AND first, and fall back to OR when it finds
    // nothing. OR results rank lower naturally because fewer terms match.
    const run = (combine: 'AND' | 'OR') =>
      this.mini.search(query, {
        boost: { name: 3, section: 1.5, pageTitle: 1.2, url: 1.5, tags: 1.2 },
        combineWith: combine,
        prefix: true,
        fuzzy: false,
      })

    let raw = run('AND')
    let widened = false
    if (!raw.length) {
      const loose = run('OR')
      if (loose.length) {
        raw = loose
        widened = true
      }
    }
    this.lastSearchWidened = widened

    let hits: SearchHit[] = raw.map((r) => {
      const doc = r as unknown as SearchDoc
      const entry = this.byId.get(doc.id)
      return {
        id: doc.id,
        name: doc.name,
        primaryUrl: doc.primaryUrl,
        tags: entry?.tags ?? [],
        section: doc.section,
        page: doc.page,
        fmhyUrl: doc.fmhyUrl,
        rank: doc.rank || undefined,
        isIndex: Boolean(doc.isIndex),
        removed: Boolean(doc.removed),
        unsafe: Boolean(doc.unsafe),
        score: r.score,
      }
    })

    if (opts.tags?.length) {
      const want = opts.tags.map((t) => t.toLowerCase())
      hits = hits.filter((h) => {
        const have = h.tags.join(' ').toLowerCase()
        return want.every((w) => have.includes(w))
      })
    }

    if (opts.needsDownload) {
      const dl = ['download', 'torrent', 'direct download', 'ddl']
      hits = hits.filter((h) => {
        const hay = `${h.name} ${h.section} ${h.tags.join(' ')}`.toLowerCase()
        return dl.some((d) => hay.includes(d))
      })
    }

    // Removed and unsafe entries are disclosed, never silently hidden — but they
    // never pad out a result set. If the only match is a delisted entry we still
    // show it (flagged), so "Deadflix" answers instead of looking nonexistent.
    if (!opts.includeRemoved) {
      const keep = hits.filter((h) => !h.removed)
      if (keep.length) hits = keep
    }

    if (opts.sort === 'recent') {
      const at = (h: SearchHit) => this.byId.get(h.id)?.addedAt ?? ''
      hits.sort((a, b) => at(b).localeCompare(at(a)))
    }

    return hits.slice(0, limit)
  }

  entry(nameOrId: string): Entry | undefined {
    const direct = this.byId.get(nameOrId)
    if (direct) return direct
    const lower = nameOrId.toLowerCase()
    return this.corpus.entries.find((e) => e.name.toLowerCase() === lower)
  }

  page(slug: string) {
    return this.corpus.pages.find((p) => p.slug === slug.replace(/^\//, ''))
  }

  section(slug: string, section: string) {
    const page = this.page(slug)
    if (!page) return undefined
    const want = section.toLowerCase()
    const node = page.sections.find(
      (s) => s.heading.toLowerCase() === want || s.anchor === section
    )
    if (!node) return undefined
    const entries = node.entryIds
      .map((id) => this.byId.get(id))
      .filter((e): e is Entry => Boolean(e))
    return { page, section: node, entries }
  }

  categories(): Array<{ slug: string; title: string; description: string; count: number }> {
    return this.corpus.pages.map((p) => ({
      slug: p.slug,
      title: p.title,
      description: p.description,
      count: p.sections.reduce((n, s) => n + s.entryIds.length, 0),
    }))
  }
}
