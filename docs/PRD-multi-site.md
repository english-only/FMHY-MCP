# PRD — Multi-site content integration for `fmhy-mcp`

**Status:** proposed, not implemented
**Author:** agent, for Raghav
**Date:** 2026-12-04
**Scope:** how to make `fmhy-mcp` resolve deep links on many more FMHY sites — torrent indexes, game repack sites, DDL, comics, books — without writing 11,713 adapters.

---

## 1. What this is, and what it is not

Today `fmhy-mcp` answers *"which site should I use?"* and resolves plain deep links for the video/TV family.

This PRD covers the next step: answering *"give me the exact page for this specific thing on that site"* across the rest of FMHY — torrents, game repacks, ROMs, comics, books, software.

**It stays a navigation layer.** It resolves a title to a page URL on a site FMHY already recommends, plus instructions for what to do there. It does **not**:

- host, mirror or proxy content
- extract stream URLs, magnet payloads as "the answer", or bypass DRM/paywalls
- create accounts, hold credentials, or solve captchas
- download anything on the user's behalf

That boundary is not squeamishness — it is what keeps the package publishable and the tool honest. Every tier below returns a **page**, never a file.

---

## 2. The problem, in numbers

Measured from the live corpus tonight (`data/index.json`, parser `fmhy-parse@1.4.0`):

| Fact | Value |
|---|---|
| Curated entries | **16,392** |
| Distinct primary domains | **11,713** |
| Entries in `/torrenting` | 101 (14 torrent sites, 20 aggregators, 22 clients) |
| Entries in `/downloading` | 133 |
| Entries in `/gaming` | 970 |
| Entries in `/reading` | 826 |
| Domains reachable in a 40-domain sample | 34 / 40 |
| Of those, WordPress with a public JSON API | 4 / 40 (10%) |

**The conclusion that shapes everything: you cannot write one adapter per site.** 11,713 domains is more than any maintenance budget, and FMHY rotates domains weekly. Any design that requires per-site code dies at roughly site 40.

---

## 3. Why per-site adapters fail

Three failure modes, each observed:

1. **Domain churn.** `cinelite.xyz` → `cinelite.st` during this project's lifetime. A hard-coded adapter breaks silently and starts returning confidently wrong links.
2. **Silent shape drift.** FMHY itself changed entry grammar (a second, unlinked "tool collection" form) and the parser dropped 81 entries without error — it took a deliberate audit to find. Site HTML drifts the same way.
3. **Coverage math.** Even at 20 minutes per adapter, 1,000 sites is 333 hours. The long tail of 11,713 is unservable by hand.

So the unit of integration must be **the stack a site runs on**, not the site.

---

## 4. The adapter model: stacks, not sites

A site is classified into an *archetype* by observing it, and one archetype implementation serves every site that matches. This is already how `src/sites.ts` works for video; this PRD extends the set.

### 4.1 Archetypes confirmed by direct probing tonight

| Archetype | Detection | Access | Measured | Covers |
|---|---|---|---|---|
| `wordpress-api` | `/wp-json/wp/v2/search` returns a JSON array | JSON | **200 OK** on steamrip, fitgirl, dodi, cracksurl, gadgeteer, steamunderground, gload | Hundreds of DDL/repack/software sites |
| `nextjs-ssr` | `__NEXT_DATA__` or `/_next/static` | HTML + embedded JSON | 200 OK on tvids, bingr, arrowtv, gog-games tried | Many video/streaming front-ends |
| `stremio-spa` | accepts `tt` ids, `/watch/:id` routes | route template + render | confirmed on cinelite | Large share of streaming |
| `tmdb-spa` | `image.tmdb.org`, numeric ids | route template | confirmed on flixer, sweetfox | Streaming |
| `torrent-index-api` | apibay-style JSON | JSON | **200 OK**, structured | TPB mirrors |
| `torrent-index-html` | search page markup | HTML | 1337x plain fetch failed (000) — needs tuning or render | 1337x and similar |
| `mangadex-api` | official REST API | JSON | **200 OK**, documented | Manga |
| `anilist` / `mal` | GraphQL / public API | JSON | already used for identity | Anime/manga |
| `opaque-spa` | bundle with no usable routes | render only | sweetfox homepage, 7movies | Long tail |

**Not** covered by any archetype, and should be treated as `site search only`:
`gog-games.to` (no wp-json, no detectable stack), Anna's Archive (unreachable from this network), YTS (all four domains returned 000).

### 4.2 Classification is cached, not recomputed

`detectSite()` already produces a `SiteProfile` with an `artifactHash`. Classification is stored per domain and invalidated when the hash changes — not on a timer. A site that changes stack reclassifies itself on next use.

---

## 5. Tiered resolution, with measured costs

The central efficiency rule: **cheapest tier first, never a browser unless nothing else can answer.**

| Tier | Method | Measured cost | When |
|---|---|---|---|
| **0** | Local catalogue (prefetched) | **0 ms, no network** | Site has an enumerable API |
| **1** | Live JSON API | **~50–300 ms** | wp-json, apibay, MangaDex, AniList |
| **2** | Server-rendered HTML | ~200–600 ms | Next.js SSR, WordPress pages |
| **3** | Route template + render confirm | 0.4–14 s | id-based SPA |
| **4** | Local headless browser | 1–15 s | Last resort; privacy only |

Measured in this project:

| Path | Site | Time |
|---|---|---|
| render.ts | cinelite | **0.4 s**, correct title + caught domain move |
| render.ts | flystream | **0.4 s**, more text than Playwright got |
| Playwright | flystream (Anubis bot wall) | 4.0 s |
| Playwright | cinelite | 14.6 s, 0 chars |
| wp-json search | steamrip | ~200 ms |
| apibay search | TPB | ~150 ms |

**The renderer beats the local browser on every URL tested.** Playwright's only remaining advantage is that the URL never leaves the machine — so it stays for token-bearing or private URLs only, exactly as `docs/BROWSER.md` says.

---

## 6. The catalogue layer — the idea that makes this fast

For any site with a paginated JSON API, the entire catalogue can be fetched **once** and searched locally forever. This is the difference between "a search proxy" and "an index".

Measured tonight, live:

| Site | Endpoint | Releases | Cost |
|---|---|---|---|
| SteamRIP | `/wp-json/wp/v2/posts?per_page=100&_fields=id,link,title,modified` | **5,099** (51 pages) | 17.5 KB/page → **~0.9 MB** |
| FitGirl | same | **8,278** (83 pages) | ~1.4 MB |
| DODI | same | **2,267** (23 pages) | ~0.4 MB |
| TPB | `apibay.org/precompiled/data_top100_{cat}.json` | 100/category × N cats | **29 KB per category** |

**~2.7 MB of one-time prefetch yields a complete, offline, instantly searchable catalogue of 15,644 game releases across the three biggest repack sites.**

Query cost after that: **0 ms, no network, works offline**, and the link is exact because it came from the site's own database.

This is the single highest-leverage thing in this document.

### 6.1 Catalogue lifecycle

```
prefetch  →  normalise  →  index locally  →  serve lookups at 0 ms
              ↑                    ↓
        nightly refresh     stale-while-revalidate
```

- Refresh in the background, never on the request path.
- Each catalogue stores `{domain, fetchedAt, sourceSha, itemCount}`.
- On refresh, diff and report added/removed titles — the same drift discipline the FMHY corpus already uses.
- Quarantine on invariant failure (item count ±20%, no empty titles) rather than serving a half-built catalogue.
- Cap: refuse to prefetch a site that would exceed a configured budget (default 5 MB), so a pathological site cannot stall the night.

---

## 7. Data contracts

Additions to `src/types.ts`. Deliberately small.

```ts
/** A site that can be asked about a specific title. */
interface SourceAdapter {
  id: string                    // 'wordpress-api'
  matches(profile: SiteProfile): boolean
  search(title: string, profile: SiteProfile): Promise<SourceHit[]>
  /** Enumerate the whole catalogue, or null when not enumerable. */
  catalogue?(profile: SiteProfile): AsyncIterable<CatalogueItem> | null
}

interface SourceHit {
  title: string
  url: string                   // the page a human opens
  year?: number
  quality?: string[]            // '1080p', '4K', 'FitGirl Repack'
  size?: string
  seeders?: number              // torrents only
  infoHash?: string             // torrents only
  proof: Proof                  // verified | constructed | candidates
  evidence: string[]
}

interface CatalogueItem {
  title: string
  url: string
  updatedAt?: string
}

/** Built from an info hash, never fetched. */
interface TorrentSummary {
  magnet: string                // built locally from infoHash
  torrentUrl?: string
  pageUrl: string               // ALWAYS the page — this is the answer
}
```

**Decision: for torrents, the answer is the page, not the magnet.** A magnet is included as a secondary field because the page will offer it anyway, but a bare magnet is not a link a non-technical user can act on, and it is what turns this from a navigation tool into something else.

---

## 8. MCP surface — and what it deliberately does not add

The server currently exposes 6 tools (1,308 tokens of definitions). **This PRD adds zero new tools.** Every integration is reached through the existing ones:

| Existing tool | Gains |
|---|---|
| `fmhy_search` | untouched |
| `fmhy_shortlist` | per-site capability now includes torrent/DDL, not just stream/download |
| `fmhy_resolve` | new archetypes resolve titles on torrent, repack, comic and book sites |
| `fmhy_capability` | reports the *access method* it found (`wp-json`, `apibay`, `SSR`) so the agent can be honest about freshness |
| `fmhy_refresh` | also refreshes catalogues, with the same approval gate |

Why no new tools: the research is unambiguous — fewer, intent-shaped tools beat exhaustive ones, and 6–8 is the reliable band. An extra 4 tools here would cost ~900 tokens in every conversation for capability the agent can already reach.

### 8.1 One new resource (free — resources cost no tool tokens)

```
fmhy://sources            → what archetypes exist, what each can resolve, what it cannot
fmhy://catalogue/{domain} → item count, last refresh, coverage
```

### 8.2 Output contract for the agent

For each resolved title, the text must say:

1. **The page URL** — big, first, always.
2. The proof label (`CONFIRMED` / `COULD NOT CONFIRM`) in the same words already in use.
3. For torrent indexes: seeders, size, and "this is a torrent — you need a torrent client" when true.
4. For repacks: the edition and version string as the site writes it.
5. What to click next, derived from what the adapter actually found.

No new vocabulary. The user already learned two labels; they stay.

---

## 9. Efficiency budget

| Operation | Budget | Enforced by |
|---|---|---|
| Tool call, catalogue hit | **0 ms** | local index |
| Tool call, live JSON | **< 400 ms p50** | 4 s timeout |
| Tool call, HTML | **< 800 ms p50** | 8 s timeout |
| Tool call, render | **< 15 s p95** | 45 s cap, cached 24 h |
| Catalogue prefetch | **< 5 MB / site** | hard cap, skipped above |
| Concurrency per domain | **4** | semaphore (already in `sites.ts`) |
| Corpus parse | 84 ms | measured |
| Server cold start | 187 ms | measured |

Rules:

- **Batch, don't loop.** One `fmhy_resolve` call with 20 titles must cost one round trip, not 20.
- **Cache by artifact, not by clock.** Re-verify when a page's ETag or bundle hash changes.
- **Never render what JSON can answer.** Tier 3 is a fallback, not a default.
- **Fail fast and say why.** A blocked site must return in < 1 s with a reason, not hang for 45 s.

---

## 10. Politeness and safety

- Per-domain concurrency cap of 4, jittered.
- Respect `Retry-After`; back off on 429 rather than retrying.
- A descriptive `User-Agent` identifying the client and linking to the project.
- No captcha solving, no bot-wall circumvention beyond what the site itself permits; Anubis/Cloudflare → report `unverifiable`.
- Torrent metadata comes from public APIs; we never join a swarm, never download payload, never scrape private trackers (FMHY lists them; we do not authenticate).
- Every adapter reports the exact URL it used as evidence.

---

## 11. Build order

Each phase ships alone and is revertible.

| Phase | Work | Done when |
|---|---|---|
| **A** | `SourceAdapter` interface + registry + `wordpress-api` adapter | SteamRIP/FitGirl/DODI resolve a game title to a page URL |
| **B** | Catalogue layer with cap, diff, quarantine | SteamRIP catalogue prefetches, serves 0 ms lookups, refreshes nightly |
| **C** | `torrent-index-api` (apibay) | A film resolves to a torrent page with seeders/size |
| **D** | `mangadex-api` + reading-section archetypes | Manga title → chapter page |
| **E** | `fmhy://sources` resource + capability reporting of access method | Agent can explain *why* it trusts a result |
| **F** | Extend `detectSite` classification for the new stacks | 20 sampled sites classify correctly, 0 misclassified as `verified` |

Phases A–C are the value. D–F are polish.

---

## 12. Risks

| Risk | Mitigation |
|---|---|
| Sites change stack; classification goes stale | Cache by artifact hash, reclassify on change |
| Catalogue prefetch hammers a site | Hard 5 MB cap, 4-way concurrency, nightly not hourly |
| A "verified" link is actually a soft 404 | Reuse the existing rendered-text check; never trust a status code |
| WordPress API disabled by a plugin | Detect 404/403 on `/wp-json` and fall back to HTML, then render |
| Legal exposure of shipping a piracy index | Unchanged from today: navigation only, no hosting, no extraction. Documented in `RELEASE.md`. |
| Maintenance burden | Adapters match *stacks*, not sites. New site = zero new code if the stack is known. |

---

## 13. Open questions for you

1. **Torrents: page or magnet?** My recommendation is page-first with magnet as metadata. A bare magnet is not actionable for your target user and changes what the tool is.
2. **Catalogue prefetch: on by default?** It makes game lookups instant and offline, but it means the server downloads ~3 MB at first run. I lean "on for the 3 biggest, off otherwise".
3. **Private trackers:** FMHY lists 9. Resolving them needs credentials, which I will not store. Confirm we skip them.
4. **Scope of "done"** for phase A–C: the three repack sites + TPB + MangaDex, or do you want a number?

---

## Appendix — what was measured, and what was not

**Measured live tonight:** all timings above; wp-json availability on 7 sites; 40-domain reachability sample; SteamRIP/FitGirl/DODI catalogue counts; apibay JSON shape; MangaDex API; renderer vs Playwright comparison; 1337x fetch failure; YTS and Anna's Archive unreachable from this network.

**Not measured / unknown:** whether 1337x is reachable with better headers; how many of FMHY's 11,713 domains are WordPress (sampled 10%, not extrapolated); whether apibay stays available; render-service rate limits at volume; how the catalogue behaves at 50k items.
