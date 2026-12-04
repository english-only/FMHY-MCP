# Release

Everything below was run in this working tree. Nothing is aspirational.

## What is proven

Verified locally on 2026-12-04, Node 20/24 target (`engines: >=20`):

| Claim | Evidence |
|---|---|
| Typecheck passes | `npx tsc --noEmit` → exit 0, no output |
| Tests pass | `npx vitest run` → 5 files passed, 114 passed, 5 skipped |
| Build passes | `npm run build` → `dist/` written |
| A clean `npm ci` tree works | copied the git-tracked files to `/tmp`, `npm ci`, then typecheck + tests + build all passed there |
| The tarball contains what it needs | `npm pack --dry-run` → 36 files, 1.7 MB packed, including `dist/cli.js` and `data/index.json` |
| First run builds its own index | with only `dist/` and `package.json` present, `doctor` reported `MISSING`, and the first tool call fetched and parsed 16,358 entries in ~2 s |
| Search works | `fmhy_search "anime streaming"` → 3 real entries |
| Shortlist works | `fmhy_shortlist "download movies"` → ranked sites, FMHY warnings, real capability verdicts |
| Both resolve labels appear | `scripts/demo.mjs` → `✅ CONFIRMED — Dune Part Two` on Flixer, `⚠️ COULD NOT CONFIRM THIS LINK — Inception` on SweetFox |
| The browser tool is opt-in | `scripts/gate.mjs` → 6 tools by default, 7 with `FMHY_ENABLE_BROWSER=1` |
| The consent gate holds | calling `fmhy_browser_verify` with `consent:false` returns a refusal and opens nothing |
| Parser stays under 1% unparsed | bundled corpus: 16,358 entries, 40 quarantined → 0.24% |

## What is unproven

These are named so nobody discovers them in production.

- **The Playwright path has never shipped a working run to a real user.** It launched
  successfully here (Chromium from `~/.cache/ms-playwright`, plus `/usr/bin/chromium`
  as a fallback) and returned page titles — but `playwright` is an *optional*
  dependency. It is not in `package.json`, it is not in the lockfile, and a fresh
  `npm i -g fmhy-mcp` will not install it. What an opted-in user gets on a machine
  without Playwright is the "Playwright is not installed" message — that path is
  tested; the installed-and-launching path is not covered by any test or CI run.
- **The game titles can only be searched, not resolved.** There is deliberately no
  games identity provider (`SEARCH_ONLY_TYPES = ['game']`). Passing `type:"game"` to
  `fmhy_resolve` returns `could not identify: no identity provider is configured for
  type 'game'`. There is no fix to release here — it is a missing data source, not a
  bug. The README and the tool description both say so.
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
npm run build && npm test && npm publish
```

That is the whole command. It assumes `npm whoami` already returns a logged-in
account with publish rights to the `fmhy-mcp` name. Do not run `npm publish` from a
dirty tree: `data/index.json` is committed and is what ships, so a stale index would
go out with the release.

After publishing, verify the artefact a user would actually get:

```bash
npm i -g fmhy-mcp && fmhy-mcp doctor
```

`doctor` should print an entry count and a SHA, not `MISSING`.
