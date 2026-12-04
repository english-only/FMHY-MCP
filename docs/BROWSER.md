# Browser verification (`fmhy_browser_verify`)

The consent-gated Playwright fallback. This document records what it is, how to
install it, what it measured against real sites, and — importantly — when **not**
to use it, because the server already has a renderer that is faster.

## What it is

`src/browser.ts` exports `browserVerify({ url, goal })`. It launches headless
Chromium, navigates to `url`, waits for real text to appear, and returns a short
report: HTTP status, final URL, `<title>`, first `<h1>`, visible text length,
download-looking controls, and any torrent/magnet/file links.

The tool is only registered when `FMHY_ENABLE_BROWSER=1`, and even then it
refuses unless the call passes `consent: true`:

```ts
// src/server.ts (not changed by this work)
if (!consent) {
  return txt('Refused: this tool opens a browser on the user\'s machine. ...')
}
```

So there are two gates: the environment variable, and the per-call consent flag.

## Install (never a dependency of fmhy-mcp)

Playwright is **not** in `package.json` on purpose. It is roughly 300 MB between
the package and the Chromium build, and nobody who runs `npm i fmhy-mcp` should
pay that.

Pick one, depending on how the server is installed:

```bash
# MCP server installed globally
npm i -g playwright && npx playwright install chromium

# Running from a checkout (this is the local-only form used for testing)
npm i --no-save playwright && npx playwright install chromium

export FMHY_ENABLE_BROWSER=1
```

`--no-save` deliberately leaves `package.json` and the lockfile alone. If you
ever see `playwright` appear under `dependencies`, that is a bug.

Without the install, the tool does not throw. It returns:

```
Playwright is not installed, so I cannot open a browser.

To enable this permanently:
  npm i -g playwright && npx playwright install chromium
then set FMHY_ENABLE_BROWSER=1 in your MCP server config.

Nothing was opened and nothing was downloaded.
```

A missing Chromium build produces the same hint followed by `Launch failed:` and
the underlying message, and it tries `/usr/bin/chromium` once before giving up.

## Measured behaviour

Probed with `scripts/browser-probe.mjs` on 2026-12-04, Chromium 1255,
Playwright 1.65.2, this machine. Every run launched a real browser.

| Site | Plain HTTP | `browserVerify` | `src/render.ts` (r.jina.ai) |
|---|---|---|---|
| `miruro.cx` | 200, correct title, 2013 chars | 1.4 s, title + 3036 chars | 2.5 s, Cloudflare "Just a moment..." |
| `flystream.net` (Anubis) | Anubis wall | 4.0 s, **got past it**, real title + 615 chars | 0.4 s, real title + 4000 chars |
| `cinelite.xyz/watch/movie/27205` | generic title, 181 chars | 14.6 s, correct title, **0 chars body** | 0.4 s, correct title + moved domain |

Launch itself takes about 1.3 s before navigation starts.

### What this proves

- It **launches**, **renders**, and **beats a bot wall**: on `flystream.net` the
  Anubis interstitial was replaced by the real page title and heading within
  about 4 s, which plain HTTP never gets.
- It **confirms a client-rendered title** that plain HTTP cannot distinguish from
  a generic shell (`cinelite`: "Inception (2010) | CineLite").
- It saw **no download control on any of the three sites**. That is a property of
  those pages, not a bug, but do not promise download verification from this
  tool alone.

### What this also proves (read before choosing it)

`src/render.ts` already answers the same questions, using the `r.jina.ai`
rendering proxy, in under half a second on the sites above — and there it even
recovered the moved `cinelite.st` domain that Playwright only reported as a
redirect. For **coverage and speed, the shipped renderer wins on every URL
tested.**

The one thing Playwright does that `render.ts` cannot is keep the URL on the
user's machine. `render.ts` sends the URL to a third party; this tool does not.

## When to use it

Use `fmhy_browser_verify` only when:

1. `src/render.ts` failed or returned an empty/ambiguous title, **and**
2. the URL must not be sent to a third party (it contains a token, or the user
   asked for no external services), **and**
3. the user has agreed to a local browser opening.

Do **not** use it for ordinary verification. It is slower, heavier, and just as
blind to client-rendered content that never executes (see `cinelite`, where the
site's own JavaScript throws `isAnimeMedia is not defined` and the body stays
empty in a real browser too).

## Safety limits

- Whole call is capped at **30 s** (`totalTimeoutMs`), navigation at 15 s, and
  every Playwright call — including `page.evaluate`, which can block during an
  Anubis proof-of-work — is wrapped in the same deadline.
- The browser is closed in a `finally`, so a navigation error, a timeout, or a
  thrown evaluate cannot leak a Chromium process.
- Popups are closed on sight; ad hosts, media and fonts are aborted.
- Only ever runs headless. Nothing appears on the user's screen.

## Tests

`test/browser.test.ts` (11 tests) runs without Playwright and without a network:

- missing module -> install hint, no launch
- launch failure -> message plus hint
- consent refusal and tool registration gating (via `createServer`)
- title/controls/links reporting, redirect warning
- browser closed on navigation error and on timeout
- ad/media/font blocking and document passthrough

The live proof is not part of `vitest`; it is `scripts/browser-probe.mjs`:

```bash
npx tsx scripts/browser-probe.mjs https://flystream.net/ 'a download link'
```

## Known bug this work fixed

Running the old `src/browser.ts` under `tsx` (which is how `npm run dev` runs)
failed every time with:

```
failed: page.evaluate: ReferenceError: __name is not defined
```

esbuild's `keepNames` injects a `__name()` helper into function declarations and
arrow helpers inside the evaluated callback, and that helper does not exist in
the browser. The page-reading callback is now written without any inner function
declarations, so it works under both `tsx` and the compiled `dist/` build.
