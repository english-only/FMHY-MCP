# fmhy-mcp

Navigate [fmhy.net](https://fmhy.net) natively: search its 17,000 curated entries as structured data,
resolve a title to the **exact page** on an FMHY-recommended site, and find out whether that site
actually lets you download — with evidence, not vibes.

```
you:    find me a site to download movies
agent:  [fmhy_shortlist] → 6 sites, with FMHY's critical warnings and capability status
agent:  here's the site, here's how to download from it, which titles do you want?
you:    Inception, Dune Part Two
agent:  [fmhy_resolve] → two pinpoint links
```

## Why it isn't a scraper

FMHY is markdown in [`fmhy/edit`](https://github.com/fmhy/edit), not HTML. So this reads the source
directly — no crawling, no rate limits, no broken selectors.

- **The corpus is one request**: `codeload.github.com/fmhy/edit/tar.gz/main` → 6.5 MB, 196 files.
  Conditional `GET` returns `304` in ~1.4 s when nothing changed.
- **Parsing is 84 ms** for 2.0 MB (~17k entries).
- **Search mirrors FMHY's own tuning** — the site publishes its `tokenize` / `processTerm` /
  `boostDocument` config, so results behave like the site's search box.
- **Capability is read from the site's own JS bundle.** `cinelite.xyz` renders an empty 11 KB shell;
  its `Downloads` dialog and `/downloads?` endpoint exist only in the 244 KB bundle. Reading the
  bundle answers the question in ~50 ms, without a browser.

## Install

**You need Node.js 20 or newer. Nothing else.**

```bash
npm i -g fmhy-mcp
fmhy-mcp prepare      # build the local index (one download, ~20 s, done once)
```

Add it to your MCP client (OpenCode, Claude Desktop, Cursor):

```json
{
  "mcpServers": {
    "fmhy": {
      "command": "fmhy-mcp"
    }
  }
}
```

Restart the client. Ask it:

> *"Find me a site to download movies, then give me the link for Dune Part Two."*

That's it. No API keys, no accounts, no browser install.

## What it answers, and how it words it

Every link comes back with one of two labels. Both are plain words on purpose.

**✅ CONFIRMED** — a real browser opened the page and the title was really there.

```
### ✅ CONFIRMED — Dune Part Two
https://flixer.gd/watch/movie/693134
I opened this page in a real browser and it does show this title.
```

**⚠️ COULD NOT CONFIRM** — the link is probably right, but it is unproven.

```
### ⚠️ COULD NOT CONFIRM THIS LINK — Inception
⚠️ I could not verify this link. It is probably right, but I have not proven it.
https://sweetfox.st/movie/27205
Why: this site builds its pages inside your browser, so I cannot read them from here.
Open it yourself to be sure.
**Open SweetFox and search for "Inception".**
```

The second label is not a failure — it is the truth. When a site hides its pages behind
in-browser rendering, the tool says so instead of pretending. You always get the site's own
search link as a reliable fallback.

Every recommendation also carries **click-by-click steps for that specific site**:

```
### How to download from CineLite
1. Open the link above on CineLite.
2. Start the video, then look for a Download button near the player.
3. A Downloads panel opens — pick the season and episode you want.
4. Each episode row has its own small download icon.
```

## Confirming client-rendered sites, with nothing installed

Half the best sites build their pages in the browser, so the HTML they send is the same
empty shell for every URL. Reading the `HTML` proves nothing. The tool solves this by using
a rendering service (`r.jina.ai`) that runs a real browser elsewhere and returns the page
title — one request, no Playwright, no Chromium, nothing opened on your machine.

It also catches sites that have moved:

```
The site has moved: it now lives at https://cinelite.st/watch/movie/tt1375666
```

**Privacy:** that service receives the page URL. Never use it on a URL containing a token,
and the server tells you whenever it is used.

Confirmations are cached for 24 hours, so repeat questions are instant.


## Tools

| Tool | What it does |
|---|---|
| `fmhy_search` | Full-text over every page; returns entries, not pages |
| `fmhy_open` | Read a page TOC, a section, or one entry |
| `fmhy_shortlist` | Goal → ranked sites + critical warnings + capability + how-to |
| `fmhy_resolve` | Titles → pinpoint links, batched, with a proof level |
| `fmhy_capability` | Does this site download / torrent / stream? Evidence + recipe |
| `fmhy_refresh` | Report upstream changes; applies only with `apply: true` |
| `fmhy_browser_verify` | **Opt-in, consent-gated.** Last resort for Cloudflare-challenged sites |

Static reference lives in resources (`fmhy://categories`, `fmhy://legend`, `fmhy://entry/{id}`) so it
costs no tool-catalog tokens.

## The browser is opt-in, twice

`fmhy_browser_verify` is not registered unless you set `FMHY_ENABLE_BROWSER=1`. And even then it
refuses to run without `consent: true`, which the agent may only pass after you agree.

When a site blocks plain HTTP, the answer is *"this needs a browser — may I?"*, not a silent tab
opening on your machine.

```bash
npm i -g playwright && npx playwright install chromium
export FMHY_ENABLE_BROWSER=1
```

## What "verified" actually means

Every resolve carries a proof level. It never guesses.

| Proof | Meaning |
|---|---|
| `verified` | Fetched, and the response genuinely refers to the title |
| `constructed` | Built from a known route template, not confirmed |
| `candidates` | Several plausible pages — the agent asks you to pick |
| `unverifiable` | Blocked to plain HTTP (403 / challenge / geo) |
| `dead` | 404 / 410 |

**HTTP 200 is not proof.** On `cinelite.xyz`, `/watch/tt1375666`, `/watch/tt0000000` and
`/watch/nonsense` all return byte-identical HTML. Anything that treats 200 as success is lying to
you. So the resolver detects "soft hosts" and reports `constructed`, never `verified`.

## Staying in sync

FMHY changes daily, in three ways:

- **Content** — `fmhy-mcp refresh` diffs upstream at entry level and prints what's new.
- **Shape** — golden fixtures plus invariants (unparsed-bullet rate < 1%, entry count within ±20%,
  every entry has a name and URL). If they trip, the corpus is **quarantined**: the last good
  snapshot keeps serving and the drift is reported. A half-parsed corpus never ships.
- **Features** — `fmhy-mcp doctor --upstream` reports upstream things this tool doesn't model yet (a
  new page, a new marker, a new index). It proposes; it never applies. Adoption needs `--apply`
  after you approve.

## Commands

```bash
fmhy-mcp              # run the server
fmhy-mcp prepare      # build/refresh the local index
fmhy-mcp refresh      # dry-run drift report  (--apply to adopt)
fmhy-mcp doctor       # local state          (--upstream to inspect FMHY)
fmhy-mcp verify "Inception" CineLite
```

## Limits, stated plainly

- Client-rendered sites can't have their deep links confirmed over HTTP; you get `constructed` plus
  an offer to check in a browser.
- Roughly a third of streaming sites answer 403 to everything. That is reported as `unverifiable`.
- Domains rotate weekly; FMHY's `Status` and `Mirrors` links are followed before calling a link dead.
- This is an index and navigation layer. It does not host, extract or download anything, and it will
  not fetch a stream or a torrent for you. FMHY doesn't host files either.
