# Contributing

Two kinds of change live here: **content** (what FMHY says) and **code** (how this
tool reads it). Content is not edited in this repo — it comes from
[`fmhy/edit`](https://github.com/fmhy/edit) and flows through a fixed pipeline. Code
is edited here, and one rule keeps it honest.

## How an FMHY entry gets in

```
fmhy/edit markdown  →  parser (src/parse.ts)  →  corpus (src/corpus.ts)  →  index (src/search.ts)  →  tools
```

1. **Markdown.** Every page is `docs/<slug>.md` in `fmhy/edit` — plain markdown
   bullets, not HTML. `src/corpus.ts` downloads the repo tarball once (or re-uses the
   cached copy when the ETag says nothing changed) and keeps only `docs/*.md`, the
   notes under `docs/.vitepress/notes/`, and `added-dates.json`.
2. **Parser.** `src/parse.ts` walks the markdown: headings become sections, `* …`
   bullets become entries, and the first link in a bullet becomes the entry's
   `primaryUrl`. A bullet it cannot model goes into `quarantine` — it is **never**
   silently dropped. A bullet we cannot model is not the same as a bad URL; both are
   reported, separately.
3. **Corpus.** `src/corpus.ts` stitches pages, sections, entries and notes into one
   `Corpus`, attaches critical warnings by following each entry's note links, and
   marks entries that appear on `unsafe.md` or `recently-removed.md`.
4. **Index.** `src/search.ts` builds the search index FMHY's own site uses
   (tokenizer, term processing, field boosts). `data/index.json` (plus a compressed
   `data/index.json.gz` twin) is the built artefact; `fmhy-mcp prepare` writes both.

If a page starts using syntax the parser does not understand, it shows up in
`quarantine`, in `fmhy-mcp doctor`, and in the drift report — not as a silent gap.

## Run it

```bash
npm ci               # exact versions from package-lock.json
npm test             # vitest, offline, ~3 s
npx tsc --noEmit     # types only
npm run build        # dist/
npm run dev          # the server over stdio, from source
```

Useful scripts while working:

```bash
node scripts/shortlist.mjs "download movies"   # see the shortlist text
node scripts/resolve.mjs "Inception" SweetFox  # see one resolve, both labels
node scripts/gate.mjs                          # prove the browser tool is opt-in
node dist/cli.js doctor                        # local corpus state
```

Live network checks are opt-in and never run in CI:

```bash
FMHY_LIVE=1 npx vitest run
```

## The one rule

> **If you change the parser, the unparsed-bullet rate must stay under 1%.**

The corpus is `entries + quarantine` bullets. `src/drift.ts` refuses an update when
`quarantine / (entries + quarantine) >= 1%`, and `fmhy-mcp refresh --apply` will
decline to write a corpus that fails it. A parser change that pushes the rate up is a
regression even if every test still passes, because it means real FMHY entries became
invisible to search.

Check it before and after:

```bash
node dist/cli.js doctor          # prints the quarantined bullet count
npm run drift                    # full invariant report against upstream
```

Current state of the bundled corpus: `16392 entries`, `6 quarantined` → `0.04%`.

Other invariants that will block an apply:

- every entry has a non-empty name;
- every entry has an `http(s)` primary URL;
- entry count stays within ±20% of the previous corpus.

## Changing a tool

Tool names, parameters and behaviour are a public contract. If you change a
description in `src/server.ts`, keep it to what the tool actually does — the whole
point of this server is that it never claims a check it did not run. New behaviour
needs a test in `test/`.

## Pull requests

- `npx tsc --noEmit`, `npm test` and `npm run build` must pass. CI runs exactly those
  on Node 20 with no secrets.
- Keep the diff focused; do not reformat files you are not changing.
- Do not commit `data/corpus/` or `data/cache/` — they are generated and gitignored.
  The built index (`data/index.json`, or its compressed twin) is committed on purpose so
  an install works offline.
- Never commit a token, a `.env` file, or a real user's search history.
