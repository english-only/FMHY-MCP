/**
 * Shared contracts. Every module codes against these types; nothing here does I/O.
 *
 * Source of truth for the corpus is fmhy/edit's markdown. The parser turns
 * bullets into `Entry` records. Everything downstream (search, resolve,
 * capability) reads these.
 */

/** How much we trust a result. Never upgrade this without evidence. */
export type Proof =
  | 'declared' // from FMHY metadata / archetype declaration only
  | 'constructed' // URL built from a known route template, not fetched
  | 'verified' // fetched and the response actually refers to the entity
  | 'unverifiable' // blocked to plain HTTP (403 / challenge / geo)
  | 'dead' // 404 / 410
  | 'candidates' // several plausible matches; a human must pick

export interface LinkRef {
  label: string
  url: string
}

export type Rank = 'super' | 'star' | 'index' | 'section'

/** One curated list entry — a single bullet in the FMHY markdown. */
export interface Entry {
  /** Stable, content-derived: `${page}:${anchor}:${slug(name)}`. */
  id: string
  name: string
  primaryUrl: string
  /** `[2]`, `[Mirrors]`, or alternative product names. */
  alternates: LinkRef[]
  /** Quality/feature descriptors: `4K`, `Dual Audio`, `Ad-Toggle`. */
  tags: string[]
  /** Labelled outbound links: `Status`, `Discord`, `Telegram`, `Grading`. */
  metaLinks: LinkRef[]
  rank?: Rank
  /** 🌐 third-party index: this entry points at a list, not content. */
  isIndex: boolean
  /** Rendered markdown from `notes/*-critical.md`. Always surfaced. */
  criticalNote?: string
  /** ISO date from `added-dates.json`, when known. */
  addedAt?: string
  /** Trailing prose that was not a tag or a labelled link. */
  note?: string
  page: string
  section: string
  anchor: string
  /** Canonical human URL on fmhy.net. */
  fmhyUrl: string
  /** Present in `recently-removed.md`. Flagged, never silently recommended. */
  removed?: boolean
  /** Present in `unsafe.md`. Flagged. */
  unsafe?: boolean
  parserVersion: string
  sourceSha: string
}

export interface SectionNode {
  heading: string
  anchor: string
  depth: number
  entryIds: string[]
}

export interface PageNode {
  slug: string
  title: string
  description: string
  sections: SectionNode[]
  /** Markdown prose that is not an entry (tips, notes, warnings). */
  notes: string[]
}

export interface Corpus {
  sourceSha: string
  fetchedAt: string
  parserVersion: string
  pages: PageNode[]
  entries: Entry[]
  /** Bullets the parser could not model. Must never be silently dropped. */
  quarantine: string[]
}

// ---------------------------------------------------------------- identity

export type ContentType =
  | 'movie'
  | 'tv'
  | 'anime'
  | 'book'
  | 'comic'
  | 'manga'
  | 'music'
  | 'game'
  | 'software'

export interface Identity {
  type: ContentType
  title: string
  year?: number
  /** IMDb `tt…` id. */
  imdb?: string
  /** TMDB numeric id. */
  tmdb?: number
  /** AniList id. */
  anilist?: number
  /** MyAnimeList id. */
  mal?: number
  /** Open Library work/edition key. */
  openlibrary?: string
  /** MusicBrainz release-group id. */
  musicbrainz?: string
  season?: number
  episode?: number
  /** Which provider produced this. */
  source: string
  proof: Proof
}

// ---------------------------------------------------------------- sites

export type ArchetypeName =
  | 'stremio-spa' // accepts `tt` ids, client-rendered
  | 'tmdb-spa' // numeric TMDB ids in the path
  | 'nextjs-ssr' // server-rendered, data in __NEXT_DATA__
  | 'anilist'
  | 'mal'
  | 'wordpress'
  | 'unknown'

export interface Archetype {
  name: ArchetypeName
  /**
   * Values may interpolate `{imdb}`, `{tmdb}`, `{anilist}`, `{mal}`,
   * `{slug}`, `{season}`, `{episode}`.
   */
  urlTemplates: string[]
  /** Path to the site's own search, with `{q}`. */
  searchTemplate?: string
  /** A path known to be invalid, used to detect soft-404s on SPAs. */
  bogusProbe?: string
}

export interface SiteProfile {
  domain: string
  archetype: ArchetypeName
  /** Detected from the page/bundle, cached by artifact hash. */
  detectedAt: string
  artifactHash: string
  archetypeTemplates: string[]
  /** Absolute URLs of the site's own JS bundles, if any. */
  bundles: string[]
  /** Route templates pulled out of the bundle, e.g. `/watch/:id`. */
  routes: string[]
  /** True when every path returns a byte-identical shell. */
  softHost: boolean
}

export type CapabilityKind = 'download' | 'torrent' | 'stream' | 'signup' | 'geoblock'

export interface CapabilitySignal {
  kind: CapabilityKind
  /** Human label, e.g. `downloads dialog`. */
  label: string
  /** Tier that produced it. Higher is weaker. */
  tier: number
  /** What was matched: a bundle string, a DOM selector, an HTTP header. */
  evidence: string
}

export interface CapabilityVerdict {
  domain: string
  kind: CapabilityKind
  supported: 'yes' | 'no' | 'unknown'
  signals: CapabilitySignal[]
  /** Short numbered how-to, from notes + discovered labels. */
  recipe?: string[]
  verifiedAt: string
  artifactHash?: string
  /** Set when plain HTTP cannot decide and a browser would be needed. */
  needsBrowser?: { reason: string }
}

export interface ResolveCandidate {
  url: string
  label?: string
  proof: Proof
}

export interface ResolveResult {
  title: string
  identity: Identity
  site: string
  candidates: ResolveCandidate[]
  proof: Proof
  /** Why we believe it, or why we could not. */
  evidence: string[]
  needsBrowser?: { url: string; reason: string }
}

// ---------------------------------------------------------------- drift

export interface DriftReport {
  checkedAt: string
  localSha?: string
  upstreamSha?: string
  unchanged: boolean
  addedPages: string[]
  removedPages: string[]
  addedSections: string[]
  addedEntries: Array<{ name: string; page: string; section: string }>
  removedEntries: Array<{ name: string; page: string; section: string }>
  changedUrls: Array<{ name: string; from: string; to: string }>
  /** New syntax or markers the parser does not model. */
  unknownSyntax: string[]
  /** New top-level capabilities upstream (pages, hooks, indexes). */
  newFeatures: string[]
  /** Invariant failures; when non-empty the corpus is quarantined. */
  invariants: Array<{ check: string; expected: string; actual: string }>
}
