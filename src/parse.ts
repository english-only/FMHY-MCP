/**
 * FMHY markdown -> structured entries.
 *
 * The real source is hand-maintained markdown with a decade of drift: rank
 * emoji, invisible Unicode sprinkled through link labels, bold alternates,
 * destinations containing balanced parentheses, and prose bullets that only
 * look like entries. This module is deliberately conservative: anything that
 * starts with `* ` and cannot be modelled goes to `quarantine`, never dropped.
 */

import type { Entry, LinkRef, Rank, SectionNode } from './types.js'

// Bump whenever parsing behaviour changes. The corpus cache compares this: a
// stale parse is rebuilt from cached markdown, so a parser fix reaches installed
// users without needing a new upstream download.
export const DEFAULT_PARSER_VERSION = 'fmhy-parse@1.4.0'

/** U+2060 word joiner, zero-width space/joiners and BOM, used inside link labels. */
const INVISIBLE = /[\u2060\u200B-\u200D\uFEFF]/g

/** 🌟 super, ⭐ star, 🌐 index, ↪️ section cross-link. */
const RANK = /^([\u{1F31F}\u{2B50}\u{1F310}\u{21AA}\u21A9])\uFE0F?\s*/u

/** The description separator FMHY uses: spaces around a hyphen or dash. */
const SEPARATOR = /\s+[-\u2013\u2014]\s+/

export interface ParseOptions {
  page: string
  sourceSha: string
  parserVersion?: string
  /** Rendered markdown from `notes/*-critical.md`, keyed by lowercase entry name. */
  criticalNotes?: Map<string, string>
  /** ISO date from `added-dates.json`, keyed by lowercase entry name. */
  addedDates?: Map<string, string>
  /** Lowercase names listed in `recently-removed.md`. */
  removed?: Set<string>
  /** Lowercase names listed in `unsafe.md`. */
  unsafe?: Set<string>
}

export interface ParseResult {
  sections: SectionNode[]
  notes: string[]
  entries: Entry[]
  quarantine: string[]
  /** Entries whose base id collided (same page, section and slug); they got a `~N` suffix. */
  duplicates: number
}

// ---------------------------------------------------------------- slugging

/**
 * VitePress-compatible-enough slug: keep letters and numbers (any script),
 * collapse everything else to a single hyphen. `▷` and emoji disappear, which
 * is what fmhy.net's rendered heading ids do.
 */
export function slugify(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036F]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
}

// ---------------------------------------------------------------- links

export interface LinkToken {
  label: string
  url: string
  /** Index of the opening `[`. */
  start: number
  /** Index just past the closing `)`. */
  end: number
}

function findClosingBracket(text: string, open: number): number {
  let depth = 0
  for (let i = open + 1; i < text.length; i++) {
    const char = text[i]!
    if (char === '\\') {
      i++
      continue
    }
    if (char === '[') depth++
    else if (char === ']') {
      if (depth === 0) return i
      depth--
    }
  }
  return -1
}

/**
 * Read one inline link `[label](destination)` at `start`.
 *
 * Destinations may contain balanced parentheses (`.../Generic-System-Image-(GSI)-list`),
 * which is why a plain `[^)]+` regex truncates real FMHY URLs.
 */
export function readLinkAt(text: string, start: number): LinkToken | null {
  if (text[start] !== '[') return null
  const close = findClosingBracket(text, start)
  if (close < 0 || text[close + 1] !== '(') return null

  let i = close + 2
  while (i < text.length && /\s/.test(text[i]!)) i++

  let url: string
  if (text[i] === '<') {
    const endAngle = text.indexOf('>', i + 1)
    if (endAngle < 0) return null
    url = text.slice(i + 1, endAngle)
    i = endAngle + 1
    while (i < text.length && /\s/.test(text[i]!)) i++
  } else {
    const destStart = i
    let depth = 0
    for (; i < text.length; i++) {
      const char = text[i]!
      if (char === '\\') {
        i++
        continue
      }
      if (char === '(') {
        depth++
        continue
      }
      if (char === ')') {
        if (depth === 0) break
        depth--
        continue
      }
      if (depth === 0 && /\s/.test(char)) break
    }
    url = text.slice(destStart, i)
    while (i < text.length && /\s/.test(text[i]!)) i++
  }

  // Optional title: `[x](url "title")`. Not used by FMHY today; tolerate it.
  const quote = text[i]
  if (quote === '"' || quote === "'" || quote === '(') {
    const closer = quote === '(' ? ')' : quote
    const titleEnd = text.indexOf(closer, i + 1)
    if (titleEnd < 0) return null
    i = titleEnd + 1
    while (i < text.length && /\s/.test(text[i]!)) i++
  }

  if (text[i] !== ')') return null
  return { label: text.slice(start + 1, close), url, start, end: i + 1 }
}

function collectLinks(text: string): LinkToken[] {
  const links: LinkToken[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '[') continue
    const link = readLinkAt(text, i)
    if (link) {
      links.push(link)
      i = link.end - 1
    }
  }
  return links
}

function reduceLinksToLabels(text: string): string {
  let out = ''
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '[') {
      const link = readLinkAt(text, i)
      if (link) {
        out += link.label
        i = link.end - 1
        continue
      }
    }
    out += text[i]!
  }
  return out
}

// ---------------------------------------------------------------- headings

function headingLabel(raw: string): string {
  const text = raw.replace(/^[►▷\u25B6\u25B7]+\s*/u, '').trim()
  return reduceLinksToLabels(text)
    .replace(/<[^>]*>/g, '')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function uniqueAnchor(base: string, counts: Map<string, number>): string {
  const seen = counts.get(base) ?? 0
  counts.set(base, seen + 1)
  return seen === 0 ? base : `${base}-${seen}`
}

// ---------------------------------------------------------------- entries

function rankFor(char: string): Rank {
  switch (char) {
    case '\u{1F31F}':
      return 'super'
    case '\u{2B50}':
      return 'star'
    case '\u{1F310}':
      return 'index'
    default:
      return 'section'
  }
}

/** Split the text after the primary link into alternates and a description. */
function splitDescription(tail: string): { head: string; descriptor: string } {
  const links = collectLinks(tail)
  let end = 0
  for (const link of links) {
    const gap = tail.slice(end, link.start)
    const separator = SEPARATOR.exec(gap)
    if (separator) {
      const cut = end + separator.index
      return {
        head: tail.slice(0, cut),
        descriptor: tail.slice(cut + separator[0].length),
      }
    }
    end = link.end
  }
  const trailing = tail.slice(end)
  const separator = SEPARATOR.exec(trailing)
  if (separator) {
    const cut = end + separator.index
    return {
      head: tail.slice(0, cut),
      descriptor: tail.slice(cut + separator[0].length),
    }
  }
  return { head: tail, descriptor: '' }
}

function soleLink(part: string): LinkToken | null {
  let text = part.trim()
  const bold = /^\*\*(.+)\*\*$/.exec(text)
  if (bold) text = bold[1]!.trim()
  const link = readLinkAt(text, 0)
  if (!link || link.end !== text.length) return null
  return link
}

function cleanTag(part: string): string {
  return part
    .trim()
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .replace(/^\*+|\*+$/g, '')
    .trim()
}

function parseDescriptor(descriptor: string): { tags: string[]; metaLinks: LinkRef[] } {
  const tags: string[] = []
  const metaLinks: LinkRef[] = []
  for (const rawPart of descriptor.split(' / ')) {
    const part = rawPart.trim()
    if (!part) continue
    const link = soleLink(part)
    if (link) {
      metaLinks.push({ label: link.label.trim(), url: link.url.trim() })
      continue
    }
    const tag = cleanTag(part)
    if (tag) tags.push(tag)
  }
  return { tags, metaLinks }
}

function normalizePage(page: string): string {
  return page
    .replace(/\\/g, '/')
    .replace(/^docs\//, '')
    .replace(/\.md$/i, '')
    .replace(/^\/+|\/+$/g, '')
}

/**
 * Parse the "tool collection" grammar, where the entry name is unlinked and the
 * parts are links:
 *
 *   **Spotify Tools** - [Friend Activity](…) / [Mute Ads](…)
 *   IPFS Tools - [Resources](…) / [Extension](…)
 *   Human Interface Guidelines: [Windows](…) / [Gnome](…)
 *
 * Returns the collection name and the remainder after the separator, so the
 * normal link/alternate/descriptor parsing can take over.
 */
function parseCollection(
  bullet: string,
): { name: string; tail: string; prefix: string } | null {
  const text = bullet.trim()
  if (!text) return null

  // Bold name: `**Something**` followed by ` - ` or `: `.
  // The rank emoji can sit *inside* the fence: `⭐ **Foobar2000 Tools** - …`
  const bold = /^\*\*\s*([^*]+?)\s*\*\*\s*(?:[-\u2013\u2014:]\s+)?(.*)$/.exec(text)
  if (bold) {
    const name = (bold[1] ?? '').trim()
    const tail = (bold[2] ?? '').trim()
    // The name must not itself contain a link; this branch is for unlinked names.
    if (name && !/\[[^\]]*\]\(/.test(name) && /\[[^\]]*\]\(/.test(tail)) {
      return { name, tail, prefix: '' }
    }
  }

  // Bold name that also carries a label: `**Streaming: [Stream Site List](url)**`
  // The link is the whole value, inside the bold fence.
  const boldLabel = /^\*\*([^*\[\]]+?):\s*(\[[^\]]*\]\([^)]+\)[^*]*)\*\*$/.exec(text)
  if (boldLabel) {
    const name = (boldLabel[1] ?? '').trim()
    const tail = (boldLabel[2] ?? '').trim()
    if (name && /^\[[^\]]*\]\(/.test(tail)) return { name, tail, prefix: '' }
  }

  // Plain name then ` - `: `IPFS Tools - [Resources](…)`
  // Also tolerates a trailing bold fence left behind by the earlier unwrap step:
  // `Foobar2000 Tools** - [Components](…)`.
  const plain = /^([^*\[]{1,60}?)\*{0,2}\s+-\s+(.*)$/.exec(text)
  if (plain) {
    const name = (plain[1] ?? '').trim()
    const tail = (plain[2] ?? '').trim()
    if (name && name.length <= 60 && /\[[^\]]*\]\(/.test(tail)) {
      return { name, tail, prefix: '' }
    }
  }

  // Prefix form: `Human Interface Guidelines: [Windows](…) / [Gnome](…)`
  const prefixed = /^([^*\[]+?):\s+(.*)$/.exec(text)
  if (prefixed) {
    const name = (prefixed[1] ?? '').trim()
    const tail = (prefixed[2] ?? '').trim()
    if (name && name.length <= 60 && /^\[[^\]]*\]\(/.test(tail)) {
      return { name, tail, prefix: '' }
    }
  }

  return null
}

// ---------------------------------------------------------------- main

export function parseMarkdown(markdown: string, opts: ParseOptions): ParseResult {
  const page = normalizePage(opts.page)
  const parserVersion = opts.parserVersion ?? DEFAULT_PARSER_VERSION
  const lines = markdown.replace(INVISIBLE, '').split('\n')

  const sections: SectionNode[] = []
  const entries: Entry[] = []
  const notes: string[] = []
  const quarantine: string[] = []

  const anchorCounts = new Map<string, number>()
  /** Base id -> occurrences seen. FMHY genuinely lists some sites twice in one section. */
  const idCounts = new Map<string, number>()
  let duplicates = 0
  let current: { heading: string; anchor: string; depth: number } | null = null
  let currentSection: SectionNode | null = null

  for (const rawLine of lines) {
    const line = rawLine.trimEnd()

    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading) {
      const depth = heading[1]!.length
      const text = headingLabel(heading[2] ?? '')
      const anchor = uniqueAnchor(slugify(text) || 'section', anchorCounts)
      currentSection = { heading: text, anchor, depth, entryIds: [] }
      sections.push(currentSection)
      current = { heading: text, anchor, depth }
      continue
    }

    if (!line.startsWith('* ')) continue

    const bullet = line.slice(2)
    const note = /^\*\*Note\*\*\s*(?:[-\u2013\u2014:]\s*)?(.*)$/i.exec(bullet)
    if (note) {
      const prose = (note[1] ?? '').trim()
      if (prose) notes.push(prose)
      continue
    }

    let rest = bullet.replace(/^\s+/, '')
    let rank: Rank | undefined
    const rankMatch = RANK.exec(rest)
    if (rankMatch) {
      rank = rankFor(rankMatch[1]!)
      rest = rest.slice(rankMatch[0].length)
    }

    // Section cross-links point at another list; they are navigation, not entries.
    if (rank === 'section' || rest.startsWith('\u21AA') || rest.startsWith('\u21A9')) continue

    // Drop bold fencing around the primary link: `**[Name](url)**`.
    if (!rest.startsWith('[')) {
      const stripped = rest.replace(/^\*\*\s*/, '')
      if (stripped !== rest) rest = stripped
    }

    // Some bullets hide the link behind a label: `**Streaming: [List](url)**`.
    // Unwrap to the link so the normal path handles it. The link's own label is a
    // better entry name than the category prefix, so the prefix is dropped.
    const labelForm = /^([^*\[\]]{1,40}?):\s*(\[[^\]]*\]\([^)]+\)[^*]*?)\*\*$/.exec(rest)
    if (labelForm && labelForm[1] && labelForm[2] && readLinkAt(labelForm[2].trim(), 0)) {
      rest = labelForm[2].trim()
    }

    const primary = readLinkAt(rest, 0)
    if (!primary || !primary.label.trim()) {
      // The rank emoji can sit *inside* the bold fence: `⭐ **Foobar2000 Tools** - …`
      // so try again with it removed rather than losing the entry.
      const insideRank = /^\*\*\s*([\u{1F31F}\u{2B50}\u{1F310}])\uFE0F?\s+([^*]+?)\s*\*\*/u.exec(rest)
      const retry = insideRank ? rest.replace(insideRank[0], `**${insideRank[2]}**`) : null
      const retryPrimary = retry ? readLinkAt(retry.replace(/^\*\*\s*/, ''), 0) : null
      // Second, common grammar: a tool collection whose name is not a link and
      // whose parts are. e.g. `**Spotify Tools** - [Friend Activity](…) / [Mute Ads](…)`
      // or `IPFS Tools - [Resources](…) / [Extension](…)`.
      // Dropping these loses real, useful entries, so model the first part link as
      // the primary and keep the rest as alternates.
      const collection = parseCollection(retry ?? rest)
      if (collection) {
        const { head, descriptor } = splitDescription(collection.tail)
        const links = collectLinks(head)
        const first = links[0]
        if (first) {
          const { tags, metaLinks } = parseDescriptor(descriptor)
          const alternates: LinkRef[] = links.slice(1).map((link) => ({
            label: link.label.trim(),
            url: link.url.trim(),
          }))

          const anchor = current?.anchor ?? (slugify(page) || 'page')
          const section = current?.heading ?? page
          const lower = collection.name.toLowerCase()
          const baseId = `${page}:${anchor}:${slugify(collection.name) || 'entry'}`
          const seen = idCounts.get(baseId) ?? 0
          idCounts.set(baseId, seen + 1)
          let id = baseId
          if (seen > 0) {
            id = `${baseId}~${seen + 1}`
            duplicates++
          }

          const entry: Entry = {
            id,
            name: collection.name,
            primaryUrl: first.url.trim(),
            alternates,
            tags,
            metaLinks,
            isIndex: rank === 'index',
            page,
            section,
            anchor,
            fmhyUrl: `https://fmhy.net/${page}/#${anchor}`,
            parserVersion,
            sourceSha: opts.sourceSha,
          }
          if (rank) entry.rank = rank
          if (collection.prefix) entry.note = collection.prefix

          const critical = opts.criticalNotes?.get(lower)
          if (critical) entry.criticalNote = critical
          const added = opts.addedDates?.get(lower)
          if (added) entry.addedAt = added
          if (opts.removed?.has(lower)) entry.removed = true
          if (opts.unsafe?.has(lower)) entry.unsafe = true

          entries.push(entry)
          currentSection?.entryIds.push(id)
          continue
        }
      }

      quarantine.push(line)
      continue
    }

    let tail = rest.slice(primary.end)
    // Closing bold (and the comma after it) belongs to the primary name.
    tail = tail.replace(/^\s*\*\*/, '')

    const { head, descriptor } = splitDescription(tail)
    const alternates: LinkRef[] = collectLinks(head).map((link) => ({
      label: link.label.trim(),
      url: link.url.trim(),
    }))
    const { tags, metaLinks } = parseDescriptor(descriptor)

    const name = primary.label.trim()
    const anchor = current?.anchor ?? (slugify(page) || 'page')
    const section = current?.heading ?? page
    const lower = name.toLowerCase()
    const baseId = `${page}:${anchor}:${slugify(name) || 'entry'}`
    const seen = idCounts.get(baseId) ?? 0
    idCounts.set(baseId, seen + 1)
    let id = baseId
    if (seen > 0) {
      id = `${baseId}~${seen + 1}`
      duplicates++
    }

    const entry: Entry = {
      id,
      name,
      primaryUrl: primary.url.trim(),
      alternates,
      tags,
      metaLinks,
      isIndex: rank === 'index',
      page,
      section,
      anchor,
      fmhyUrl: `https://fmhy.net/${page}/#${anchor}`,
      parserVersion,
      sourceSha: opts.sourceSha,
    }
    if (rank) entry.rank = rank

    const critical = opts.criticalNotes?.get(lower)
    if (critical) entry.criticalNote = critical
    const added = opts.addedDates?.get(lower)
    if (added) entry.addedAt = added
    if (opts.removed?.has(lower)) entry.removed = true
    if (opts.unsafe?.has(lower)) entry.unsafe = true

    entries.push(entry)
    currentSection?.entryIds.push(id)
  }

  return { sections, notes, entries, quarantine, duplicates }
}
