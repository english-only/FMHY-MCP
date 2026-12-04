// M0 spike — proves the three claims, all over plain HTTP, no browser.
//   1. Parse FMHY's markdown into entities.
//   2. Resolve a title to a pinpoint URL on an FMHY-recommended site.
//   3. Detect download capability from the site's own JS bundle.
//
// Run: node spike/m0.mjs "Inception" CineLite

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36'

const INVISIBLE = /[\u2060\u200B-\u200D\uFEFF]/g
const RANK = /^[\u{1F31F}\u{2B50}\u{1F310}\u{21AA}\u{21A9}]\uFE0F?\s*/u

async function get(url, init = {}) {
  const t = Date.now()
  const res = await fetch(url, {
    redirect: 'follow',
    headers: { 'user-agent': UA, accept: '*/*', ...init.headers },
    ...init,
  })
  const body = await res.text()
  return { res, body, status: res.status, finalUrl: res.url, ms: Date.now() - t }
}

// ---------- 1. parse ----------

function parseEntries(markdown) {
  const entries = []
  const unparsed = []
  let h1 = null
  let h2 = null

  for (const raw of markdown.replace(INVISIBLE, '').split('\n')) {
    const line = raw.trimEnd()

    const m1 = /^#\s+[^\w]*\s*(.+)$/.exec(line)
    if (m1) { h1 = m1[1].trim(); h2 = null; continue }
    const m2 = /^#{2,3}\s+[^\w]*\s*(.+)$/.exec(line)
    if (m2) { h2 = m2[1].trim(); continue }

    if (!line.startsWith('* ')) continue
    if (/^\*\s+\*\*Note\*\*/i.test(line)) continue

    let rest = line.slice(2).replace(RANK, '')
    if (rest.startsWith('↪')) continue

    const isIndex = /^\u{1F310}/u.test(line.slice(2))
    const link = /^(\*\*)?\[([^\]]+)\]\(([^)]+)\)/.exec(rest)
    if (!link) { unparsed.push(line.slice(0, 90)); continue }

    const name = link[2]
    const primaryUrl = link[3]
    let tail = rest.slice(link[0].length)
    tail = tail.replace(/^\*\*/, '')

    // descriptors begin at the first " - " after the alternate links
    const cut = tail.indexOf(' - ')
    const head = cut === -1 ? tail : tail.slice(0, cut)
    const descriptorText = cut === -1 ? '' : tail.slice(cut + 3)

    const alts = [...head.matchAll(/\[([^\]]*)\]\(([^)]+)\)/g)].map((m) => ({
      label: m[1],
      url: m[2],
    }))

    const tags = []
    const metaLinks = []
    for (const part of descriptorText.split(' / ')) {
      const p = part.trim()
      if (!p) continue
      const l = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(p)
      if (l) metaLinks.push({ label: l[1], url: l[2] })
      else tags.push(p)
    }

    entries.push({
      name, primaryUrl, alternates: alts, tags, metaLinks,
      page: h1, section: h2, isIndex,
    })
  }
  return { entries, unparsed }
}

// ---------- 2. identity ----------

async function imdbId(title) {
  const url = `https://v3-cinemeta.strem.io/catalog/movie/top/search=${encodeURIComponent(title)}.json`
  const { body } = await get(url)
  const metas = JSON.parse(body).metas || []
  const exact = metas.find((m) => m.name.toLowerCase() === title.toLowerCase())
  const hit = exact || metas[0]
  return hit ? { imdb: hit.imdb_id || hit.id, name: hit.name, year: hit.releaseInfo } : null
}

// ---------- 3. capability from the bundle ----------

async function bundleOf(siteUrl) {
  const home = await get(siteUrl)
  const srcs = [...home.body.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
  const bundles = srcs
    .map((s) => new URL(s, siteUrl).href)
    .filter((s) => /\.js(\?|$)/.test(s) && !/googletagmanager|gstatic/.test(s))
  if (!bundles.length) return { home, bundles: [], js: '' }

  const js = (await Promise.all(bundles.map((b) => get(b).then((r) => r.body)))).join('\n')
  return { home, bundles, js }
}

function routes(js) {
  return [...new Set([...js.matchAll(/"(\/[a-z][a-z0-9-]*\/?(?::[a-zA-Z]+[/:]?)*)"/g)]
    .map((m) => m[1])
    .filter((p) => p.includes(':') || /^\/(watch|search|movie|tv|anime)\b/.test(p)))]
    .sort()
}

function downloadSignals(js) {
  const signals = []
  const checks = [
    ['button label', /title:"Download"/i],
    ['downloads dialog', /"Downloads"/],
    ['downloads endpoint', /\/downloads\?/],
    ['per-episode download', /onDownloadEpisode|onDownload\b/],
    ['torrent link', /magnet:\?xt=/],
    ['hls manifest', /\.m3u8/],
  ]
  for (const [label, re] of checks) if (re.test(js)) signals.push(label)
  return signals
}

// ---------- main ----------

const [, , titleArg = 'Inception', entryArg = 'CineLite'] = process.argv

const out = []
const log = (s) => { out.push(s); console.log(s) }

const { body: md } = await get('https://raw.githubusercontent.com/fmhy/edit/main/docs/video.md')
const { entries, unparsed } = parseEntries(md)

log(`\n[1] PARSER`)
log(`    video.md entries parsed : ${entries.length}`)
log(`    bullets not understood  : ${unparsed.length}`)
if (unparsed.length) log(`    sample: ${unparsed.slice(0, 2).join(' | ')}`)

const entry = entries.find((e) => e.name.toLowerCase() === entryArg.toLowerCase())
if (!entry) {
  log(`    FAIL: "${entryArg}" not found`)
  process.exit(1)
}
log(`    found "${entry.name}" in [${entry.section}]`)
log(`    primary   : ${entry.primaryUrl}`)
log(`    alternates: ${entry.alternates.length}${entry.alternates.length ? ' -> ' + entry.alternates.map((a) => a.url).join(', ') : ''}`)
log(`    tags      : ${entry.tags.join(' | ') || '(none)'}`)
log(`    metaLinks : ${entry.metaLinks.map((m) => m.label).join(', ') || '(none)'}`)

const id = await imdbId(titleArg)
log(`\n[2] IDENTITY`)
log(`    "${titleArg}" -> imdb ${id.imdb}  (${id.name} ${id.year})`)

const base = new URL(entry.primaryUrl)
const { js, bundles } = await bundleOf(entry.primaryUrl)
log(`\n[3] SITE`)
log(`    bundle(s): ${bundles.length} -> ${bundles.map((b) => new URL(b).pathname).join(', ')}`)
log(`    bundle bytes: ${js.length.toLocaleString()}`)

const r = routes(js)
log(`    routes: ${r.join('  ')}`)

const candidates = []
if (r.some((p) => p.startsWith('/watch/movie'))) {
  candidates.push(new URL(`/watch/movie/${id.imdb}`, base).href)
  candidates.push(new URL(`/watch/movie/${id.imdb}#player`, base).href)
  log(`\n[4] RESOLVE (constructed from route template, no browser)`)
  log(`    ${candidates[0]}`)
  for (const c of candidates.slice(0, 1)) {
    const head = await get(c, { method: 'GET' })
    log(`    GET -> ${head.status} ${head.ms}ms  final=${head.finalUrl === c ? 'same' : head.finalUrl}`)
    log(`    body bytes ${head.body.length} (SPA shell expected)`)
  }
} else {
  log(`\n[4] RESOLVE: no /watch/movie template found in bundle`)
}

const sig = downloadSignals(js)
log(`\n[5] CAPABILITY (from bundle, no browser)`)
log(`    signals: ${sig.length ? sig.join(', ') : 'NONE'}`)
log(`    verdict: ${sig.length ? 'downloads supported' : 'unverified'}`)

log(`\nALL FROM PLAIN HTTP — no browser opened.\n`)
