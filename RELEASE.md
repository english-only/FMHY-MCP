# Release

Everything below was run in this working tree. Nothing is aspirational.

## What is proven

Verified locally on 2026-12-04, Node 20/24 target (`engines: >=20`):

| Claim | Evidence |
|---|---|
| Typecheck passes | `npx tsc --noEmit` → exit 0, no output |
| Tests pass | `npx vitest run` → 7 files passed, 168 passed, 5 skipped |
| Build passes | `npm run build` → `dist/` written |
| A clean `npm ci` tree works | copied the git-tracked files to `/tmp`, `npm ci`, then typecheck + tests + build all passed there |
| The tarball contains what it needs | `npm pack --dry-run` → 27 files, 2.0 MB packed, including `dist/cli.js`, `data/index.json` (8.4 MB) and `data/index.json.gz` (972 kB) |
| The published config block runs | installed the packed tarball into an empty project and via `npx --package <tarball> fmhy-mcp`: `doctor` printed a real entry count and SHA |
| First run builds its own index | with only `dist/` and `package.json` present, `doctor` reported `MISSING`, and the first tool call fetched and parsed the corpus in ~2 s |
| Search works | `fmhy_search "anime streaming"` → 3 real entries |
| Shortlist works | `fmhy_shortlist "download movies"` → ranked sites, FMHY warnings, real capability verdicts |
| Both resolve labels appear | `scripts/demo.mjs` → `✅ CONFIRMED — Dune Part Two` on Flixer, `⚠️ COULD NOT CONFIRM THIS LINK — Inception` on SweetFox |
| The browser tool is opt-in | `scripts/gate.mjs` → 6 tools by default, 7 with `FMHY_ENABLE_BROWSER=1` |
| The consent gate holds | calling `fmhy_browser_verify` with `consent:false` returns a refusal and opens nothing |
| A real browser launch works | `browserVerify()` and the tool itself, with `consent:true`, opened `fmhy.net` (status 200, title read) and `sweetfox.st` headless |
| Parser stays under 1% unparsed | bundled corpus: 16,392 entries, 6 quarantined → 0.04% |

## What is unproven

These are named so nobody discovers them in production.

- **The Playwright path is not a shipped feature.** It was launched by hand here
  (Chromium from `~/.cache/ms-playwright`, `/usr/bin/chromium` as fallback) and returned
  page titles from `fmhy.net` and `sweetfox.st`, both through `browserVerify()` directly
  and through the registered `fmhy_browser_verify` tool with `consent:true`. But
  `playwright` is **not** in `package.json`, is **not** in `package-lock.json`, and is
  `extraneous` in this checkout. A fresh `npm i -g fmhy-mcp` therefore gets the
  "Playwright is not installed" message, not a browser. That message path is covered by
  `test/browser.test.ts`; the real launch is only covered by the manual
  `scripts/browser-probe.mjs` and by no CI run at all.
- **Game titles can only be searched, not resolved.** There is deliberately no games
  identity provider (`SEARCH_ONLY_TYPES = ['game']`). Passing `type:"game"` to
  `fmhy_resolve` returns `no identity provider is configured for type 'game'` and then a
  `🔎 SEARCH THIS SITE` block with that site's search URL (verified against SteamRIP).
  There is no fix to release here — it is a missing data source, not a bug. The README
  and the tool description both say so.
- **Live network checks do not run in CI.** `FMHY_LIVE=1 npx vitest run` is opt-in and
  was not part of the release gate. Upstream FMHY rate limits, layout changes and
  site-side Cloudflare challenges can break live behaviour without failing CI.
- **Confirmations depend on a third party.** Client-rendered sites are confirmed via
  `r.jina.ai`. It was working when run, but its availability, rate limits and output
  are outside our control; when it fails, the tool reports "could not confirm" rather
  than claiming success.
- **Windows and macOS were not tested.** Only Linux was run.
- **No publisher account exists.** `npm view fmhy-mcp version` returns `404 Not
  Found`, so the name is unclaimed at the time of writing. It may not be by the time
  you publish.

## Publishing

The owner must do this, once, from a clean tree:

```bash
npm publish
```

That is the single command. `prepack` runs `npm run build && node dist/cli.js prepare`
for you, so the tarball always carries a freshly built `data/index.json` and its `.gz`
twin; you do not build by hand first. It assumes `npm whoami` already returns a
logged-in account with publish rights to the `fmhy-mcp` name. Run it from a clean tree
so the commit you tag matches the artefact you publish.

Before publishing, one manual gate that CI cannot do for you:

```bash
npx tsc --noEmit && npx vitest run
```

After publishing, verify the artefact a user would actually get:

```bash
npm i -g fmhy-mcp && fmhy-mcp doctor
```

`doctor` should print an entry count and a SHA, not `MISSING`.
