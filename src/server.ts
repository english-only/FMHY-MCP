/**
 * MCP surface.
 *
 * Seven intent tools, not endpoint mirrors. Static reference goes in resources so
 * it never costs tool-catalog tokens.
 *
 * The browser tool is deliberately absent unless `FMHY_ENABLE_BROWSER=1`: a user
 * who never opts in cannot have a browser opened on their machine.
 */

import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'

import { fetchCorpus, loadBundledCorpus } from './corpus.js'
import { diffCorpus, checkInvariants } from './drift.js'
import { IdentityError, ensureTmdb, resolveIdentity } from './identity.js'
import { EntityIndex } from './search.js'
import { buildCandidates, detectSite, probeCapability, resolveOnSite, resolveTitleOnSite } from './sites.js'
import type { Corpus, ContentType, Entry, Identity } from './types.js'

const BROWSER_ENABLED = process.env.FMHY_ENABLE_BROWSER === '1'

// ------------------------------------------------------------------ state

let index: EntityIndex | null = null

async function getIndex(): Promise<EntityIndex> {
  if (index) return index
  let corpus: Corpus
  try {
    corpus = await loadBundledCorpus()
  } catch {
    corpus = await fetchCorpus()
  }
  index = new EntityIndex(corpus)
  return index
}

function fmt(hits: Array<Record<string, unknown>>): string {
  if (!hits.length) return '_No matches._'
  return hits
    .map((h) => {
      const flags: string[] = []
      if (h.removed) flags.push('REMOVED')
      if (h.unsafe) flags.push('UNSAFE')
      if (h.isIndex) flags.push('index')
      const tail = flags.length ? `  [${flags.join(', ')}]` : ''
      return `- **${h.name}** — ${h.section} · <${h.primaryUrl}>${tail}`
    })
    .join('\n')
}

const txt = (text: string) => ({ content: [{ type: 'text' as const, text }] })

const CONTENT_TYPES = [
  'movie',
  'tv',
  'anime',
  'book',
  'comic',
  'manga',
  'music',
  'game',
  'software',
] as const

// ------------------------------------------------------------------ server

export function createServer(): McpServer {
  const server = new McpServer(
    { name: 'fmhy-mcp', version: '0.1.0' },
    {
      instructions: [
        'fmhy.net (Free Media Heck Yeah) is a hand-curated list of free media sites, tools and',
        'downloads. It does not host files, and neither does this server.',
        '',
        'The person you are helping may never have used a terminal and may not know what a URL,',
        'an API or a torrent is. Use plain words, say what a thing is the first time you name',
        'it, and never make them decode jargon to get an answer.',
        '',
        'When they want something, follow this order:',
        '',
        '1. Call fmhy_shortlist with what they asked for, in their own words.',
        '2. If they want to download, only call a site "downloadable" when its download status',
        '   is exactly "yes". If it is "unknown", say you could not check it. Never imply it',
        '   works, and never let "probably" sound like "yes".',
        '3. Before you show any link, repeat the critical warning FMHY recorded about that site.',
        '   Put it above the link, not in a footnote.',
        '4. Give the steps for getting the file on that specific site, numbered, naming what',
        '   they will actually see on screen. If the button is inside a panel, say so.',
        '5. Ask which specific titles they want before resolving anything.',
        '6. Then call fmhy_resolve and repeat each label exactly as it comes back:',
        '   - "CONFIRMED" means a real browser opened the page and the title was there. You may',
        '     say the link is good.',
        '   - "COULD NOT CONFIRM" means the link is probably right but unproven. Say that',
        '     plainly and in full. Never soften it, and never present it as checked.',
        '   - Offer the site search link as the reliable way in.',
        '',
        'Games can be searched but not resolved: there is no reliable public list of game IDs',
        'to match against. Tell the person to search on the site instead.',
        '',
        'Never invent a URL. Never claim a check you did not run.',
        'Resolving a site that builds its pages in the browser uses a third-party rendering',
        'service (r.jina.ai), which means the page URL is sent to it. Never send a URL that',
        'contains a token, and tell the person whenever that service is used.',
        'If a site needs a real browser and rendering failed, ask before opening one. That tool',
        'does not exist unless the person switched it on themselves.',
        'Never apply an update to the FMHY list without asking first.',
      ].join('\n'),
    }
  )

  // ---------------------------------------------------------------- search

  server.registerTool(
    'fmhy_search',
    {
      title: 'Search FMHY',
      description:
        'Search the whole FMHY list for sites, tools and categories, and get back entries ' +
        'rather than whole pages. Use it when you need to look something up. When the person ' +
        'describes a goal like "I want to watch something", prefer fmhy_shortlist.',
      inputSchema: {
        query: z.string().min(1).describe('What to look for, e.g. "anime streaming" or "youtube downloader"'),
        category: z
          .string()
          .optional()
          .describe('Restrict to one FMHY page slug, e.g. "video", "audio", "reading", "gaming"'),
        tags: z.array(z.string()).optional().describe('Require these descriptors, e.g. ["4K","Dual Audio"]'),
        needsDownload: z.boolean().optional().describe('Only entries in download-ish sections'),
        includeRemoved: z.boolean().optional().describe('Include entries FMHY has delisted'),
        sort: z.enum(['relevance', 'recent']).optional().describe('"recent" = newest additions first'),
        limit: z.number().int().min(1).max(100).optional().default(20),
        detail: z.enum(['compact', 'full']).optional().default('compact'),
      },
    },
    async ({ query, category, tags, needsDownload, includeRemoved, sort, limit, detail }) => {
      const idx = await getIndex()
      let hits = idx.search(query, { tags, needsDownload, includeRemoved, sort, limit })
      if (category) {
        const slug = category.replace(/^\//, '')
        hits = hits.filter((h) => h.page === slug)
      }
      if (!hits.length) {
        return txt(
          `No entry matched "${query}". Try fewer words or a broader term; ` +
            `FMHY has pages for: ${idx.categories().map((c) => c.slug).join(', ')}.`
        )
      }
      const head = `${hits.length} match${hits.length === 1 ? '' : 'es'} for "${query}"\n\n`
      if (detail === 'full') {
        const rows = hits.map((h) => {
          const e = idx.byId.get(h.id)!
          const alts = e.alternates.map((a) => `<${a.url}>`).join(', ')
          const meta = e.metaLinks.map((m) => `${m.label}: <${m.url}>`).join(' · ')
          return [
            `### ${e.name}`,
            `- section: ${e.section} (${e.page})`,
            `- url: <${e.primaryUrl}>`,
            alts ? `- mirrors: ${alts}` : '',
            e.tags.length ? `- tags: ${e.tags.join(', ')}` : '',
            meta ? `- links: ${meta}` : '',
            e.criticalNote ? `- ⚠ critical: ${e.criticalNote}` : '',
            e.removed ? '- REMOVED from FMHY' : '',
            e.unsafe ? '- listed under Unsafe' : '',
          ]
            .filter(Boolean)
            .join('\n')
        })
        return txt(head + rows.join('\n\n'))
      }
      return txt(head + fmt(hits as unknown as Array<Record<string, unknown>>))
    }
  )

  // ------------------------------------------------------------------ open

  server.registerTool(
    'fmhy_open',
    {
      title: 'Read an FMHY page, section or entry',
      description:
        'Open one part of the FMHY list: a page\'s table of contents, a single section, or the ' +
        'full detail of one entry. Use it to read more about something you already found.',
      inputSchema: {
        page: z.string().optional().describe('Page slug, e.g. "video"'),
        section: z.string().optional().describe('Section heading or anchor'),
        entry: z.string().optional().describe('Entry name, e.g. "CineLite"'),
        url: z.string().optional().describe('Any fmhy.net URL to open'),
        detail: z.enum(['compact', 'full']).optional().default('compact'),
      },
    },
    async ({ page, section, entry, url, detail }) => {
      const idx = await getIndex()

      if (url) {
        const m = /fmhy\.net\/([^/#?]+)(?:#([^?]+))?/.exec(url)
        if (!m) return txt(`Not an fmhy.net URL: ${url}`)
        page = m[1]
        section = section ?? m[2]
      }

      if (entry) {
        const e = idx.entry(entry)
        if (!e) return txt(`No entry named "${entry}". Use fmhy_search first.`)
        return txt(renderEntry(idx, e))
      }

      if (!page) {
        return txt(
          idx
            .categories()
            .map((c) => `- **${c.slug}** — ${c.title}: ${c.description} (${c.count} entries)`)
            .join('\n')
        )
      }

      if (section) {
        const found = idx.section(page, section)
        if (!found) return txt(`No section "${section}" on /${page}. Try fmhy_open with just page:"${page}".`)
        const list = found.entries.map((e) => `- **${e.name}** — <${e.primaryUrl}>`)
        return txt(
          `## ${found.page.title} › ${found.section.heading}\n` +
            `https://fmhy.net/${page}/#${found.section.anchor}\n\n${list.join('\n')}`
        )
      }

      const p = idx.page(page)
      if (!p) return txt(`No page "${page}".`)
      const visible = p.sections.filter((s) => s.entryIds.length > 0)
      const toc = visible
        .map((s) => `- ${s.heading} (${s.entryIds.length}) — https://fmhy.net/${p.slug}/#${s.anchor}`)
        .join('\n')
      return txt(`## ${p.title}\n${p.description}\n\n${toc}`)
    }
  )

  // ------------------------------------------------------------- shortlist

  server.registerTool(
    'fmhy_shortlist',
    {
      title: 'Shortlist sites for a goal',
      description:
        'Turn a goal like "download movies" or "read manga" into a short ranked list of sites ' +
        'FMHY recommends. Each one comes with the warnings FMHY recorded about it, whether it ' +
        'looks like you can actually download from it, and steps for doing so. This is the tool ' +
        'to use whenever someone asks what they should use to watch, read or get something.',
      inputSchema: {
        goal: z.string().min(1).describe('e.g. "download movies", "read manga", "stream live sports"'),
        needsDownload: z.boolean().optional().describe('User needs to save files, not just stream'),
        region: z.string().optional().describe('ISO country or region hint, e.g. "IN", "US"'),
        limit: z.number().int().min(1).max(20).optional().default(6),
        verify: z
          .boolean()
          .optional()
          .describe('Probe download capability for the top results. Defaults to true; set false for a fast, unverified list.'),
      },
    },
    async ({ goal, needsDownload, region, limit, verify }) => {
      const idx = await getIndex()
      let hits = idx.search(goal, { needsDownload, limit: limit * 4 })

      // A region-specific list is a poor default answer for a general goal.
      const wantsRegional = /non[- ]?english|hindi|tamil|telugu|regional|spanish|french|german|arabic|russian/i.test(goal)
      if (!wantsRegional) hits = hits.filter((h) => h.page !== 'non-english')
      hits = hits.slice(0, limit * 3)

      if (!hits.length) {
        return txt(
          `Nothing in FMHY matches "${goal}".\n\n` +
            `Try one or two words instead of a sentence — for example "movies", "anime", ` +
            `"books", or "games".`
        )
      }
      const widenedNote = idx.lastSearchWidened
        ? `${hits.length} loose matches for "${goal}" (no entry contained every word, so I searched for any of them):\n\n`
        : null

      const picked = hits.slice(0, limit)
      const rows: string[] = []

      const shouldVerify = verify ?? true
      let probes = 0

      for (const h of picked) {
        const e = idx.byId.get(h.id)!
        const lines = [`### ${e.name}`, `<${e.primaryUrl}>`, `section: ${e.section} (${e.page})`]
        if (e.tags.length) lines.push(`tags: ${e.tags.join(', ')}`)
        if (e.criticalNote) lines.push(`⚠ **critical (from FMHY):** ${e.criticalNote}`)
        if (e.removed) lines.push('⚠ **FMHY has removed this entry.**')
        if (e.unsafe) lines.push('⚠ **Listed under Unsafe.**')

        if (shouldVerify && probes < 3) {
          probes++
          try {
            const domain = new URL(e.primaryUrl).hostname
            const cap = await probeCapability(domain)
            lines.push(
              `download: **${cap.supported}**` +
                (cap.needsBrowser ? ` (needs browser: ${cap.needsBrowser.reason})` : '')
            )
            for (const s of cap.signals) lines.push(`  - ${s.label} (tier ${s.tier})`)
            if (cap.recipe?.length) {
              lines.push('how to download:')
              cap.recipe.forEach((step, i) => lines.push(`  ${i + 1}. ${step}`))
            }
            if (needsDownload && cap.supported === 'no') {
              lines.push('  ⚠ no download support found on this site — do not present it as downloadable')
            }
            if (needsDownload && cap.supported === 'unknown') {
              lines.push('  ⚠ could not verify download support — say it is unverified, not that it works')
            }
          } catch (err) {
            lines.push(`download: unverified (${(err as Error).message})`)
          }
        } else if (shouldVerify) {
          lines.push('download: not probed (probe budget reached) — call fmhy_capability if needed')
        } else {
          lines.push('download: not checked — call fmhy_capability to prove it before promising it')
        }
        rows.push(lines.join('\n'))
      }

      const note = region
        ? `\n\n_Region hint "${region}" applied as a preference only; FMHY records geo-restrictions in the entry tags._`
        : ''
      const ask =
        '\n\nNext: ask the user which specific titles they want, then call fmhy_resolve with that list.'

      return txt((widenedNote ?? '') + rows.join('\n\n') + note + ask)
    }
  )

  // --------------------------------------------------------------- resolve

  server.registerTool(
    'fmhy_resolve',
    {
      title: 'Resolve titles to pinpoint links',
      description:
        'Turn a specific film, show, book, manga or album name into the exact page for it on ' +
        'one site. You can pass several titles at once. Every result comes back as either ' +
        'CONFIRMED (checked and correct) or COULD NOT CONFIRM (probably right, not proven), ' +
        'and you must report it exactly as labelled.',
      inputSchema: {
        titles: z.array(z.string().min(1)).min(1).max(25).describe('Titles, e.g. ["Inception","Dune Part Two"]'),
        site: z.string().optional().describe('FMHY entry name or domain. Defaults to the best match for the titles.'),
        type: z.enum(CONTENT_TYPES).optional().default('movie'),
        season: z.number().int().min(0).optional(),
        episode: z.number().int().min(0).optional(),
        verify: z.boolean().optional().default(true).describe('Fetch to confirm; never opens a browser'),
      },
    },
    async ({ titles, site, type, season, episode, verify }) => {
      const idx = await getIndex()

      let domain: string
      let siteName: string

      if (site) {
        const direct = /^https?:\/\//.test(site) ? site : null
        if (direct) {
          domain = new URL(direct).hostname
          siteName = domain
        } else {
          const e = idx.entry(site)
          if (!e) return txt(`No FMHY entry named "${site}". Use fmhy_search to find it.`)
          domain = new URL(e.primaryUrl).hostname
          siteName = e.name
        }
      } else {
        const hits = idx.search(titles[0]!, { limit: 1 })
        const first = hits[0]
        if (!first) return txt(`Could not find a site for "${titles[0]}".`)
        domain = new URL(first.primaryUrl).hostname
        siteName = first.name
      }

      const profile = await detectSite(domain)
      const out: string[] = [`Site: **${siteName}** (${profile.archetype}${profile.softHost ? ', client-rendered' : ''})`, '']

      for (const title of titles) {
        let identity: Identity
        let direct: Awaited<ReturnType<typeof resolveTitleOnSite>> | null = null
        try {
          identity = await resolveIdentity({ title, type: type as ContentType, season, episode })
        } catch (err) {
          // No provider for this content type (games today). Never surface a stack
          // trace or a dead end: fall through to the site's own search.
          direct = await resolveTitleOnSite(
            { title, type: type as ContentType, season, episode },
            profile,
            { confirm: Boolean(verify) },
          )
          const msg = err instanceof IdentityError ? err.message : (err as Error).message
          out.push(`### ${title}\n_${msg}_`)
          identity = direct.identity
        }

        if (direct) {
          const primary = direct.candidates[0]
          if (primary) {
            out.push(
              [
                `### 🔎 SEARCH THIS SITE — ${title}`,
                `**${primary.url}**`,
                '',
                'I could not identify this title in a database, so I am sending you to the',
                'site\'s own search instead of guessing a page address.',
                ...(direct.evidence.length ? ['', `Why: ${direct.evidence[0]}`] : []),
              ].join('\n')
            )
          } else {
            out.push(`### ${title}\n_No search address could be built for this site._`)
          }
          continue
        }

        // This site keys its routes on TMDB? Pay one keyless request to get one,
        // but only now — not on every identity lookup.
        const needsTmdb = [...profile.archetypeTemplates, ...profile.routes].some((t) => /\{tmdb\}|:tmdb/i.test(t))
        if (needsTmdb && identity.tmdb === undefined) {
          identity = await ensureTmdb(identity)
        }

        if (!verify) {
          const cands = buildCandidates(profile, identity)
          out.push(
            `### ${title}\n- id: ${describeId(identity)}\n` +
              (cands.length ? cands.map((c) => `- <${c.url}> (${c.proof})`).join('\n') : '- no route template matched')
          )
          continue
        }

        const r = await resolveOnSite(identity, profile, { confirm: Boolean(verify) })
        const primary = r.candidates[0]

        if (r.proof === 'verified' && primary) {
          out.push(
            [
              `### ✅ CONFIRMED — ${title}`,
              `**${primary.url}**`,
              '',
              'I opened this page in a real browser and it does show this title.',
              ...(r.evidence.some((e) => e.includes('has moved'))
                ? [``, ...r.evidence.filter((e) => e.includes('has moved'))]
                : []),
            ].join('\n')
          )
        } else if (primary) {
          out.push(
            [
              `### ⚠️ COULD NOT CONFIRM THIS LINK — ${title}`,
              '',
              '**⚠️ I could not verify this link. It is probably right, but I have not proven it.**',
              '',
              `**${primary.url}**`,
              '',
              'Why: this site builds its pages inside your browser, so I cannot read them from here.',
              ...(r.evidence.length ? ['', `What I tried: ${r.evidence.join(' ')}`] : []),
              '',
              'Open it yourself to be sure. If it does not load the title, ask me for another site.',
              ...(r.needsBrowser
                ? ['', `I can also open it in a real browser if you want me to double-check.`]
                : []),
            ].join('\n')
          )
        } else {
          out.push(
            [
              `### ⚠️ NO LINK COULD BE BUILT — ${title}`,
              '',
              'I could not work out this site\'s address format for this title.',
              'Try a different site, or give me the exact title as the site spells it.',
            ].join('\n')
          )
        }

        if (r.candidates.length > 1) {
          out.push(
            `Other addresses on the same site (try these if the first one fails):\n` +
              r.candidates
                .slice(1)
                .map((c) => `- ${c.url}`)
                .join('\n')
          )
        }

        // When a link cannot be confirmed, the site's own search is the reliable
        // way in. Better an honest route than a confident wrong link.
        if (r.proof !== 'verified') {
          const searchTemplate = [...profile.archetypeTemplates, ...profile.routes].find(
            (t) => /\{q\}|:query\b/.test(t)
          )
          const query = encodeURIComponent(title)
          const searchUrl = searchTemplate
            ? `${new URL(profile.domain.startsWith('http') ? profile.domain : `https://${profile.domain}`).origin}${searchTemplate
                .replace(/\{q\}|:query\b/g, query)
                .replace(/^\/?/, '/')}`
            : null
          out.push(
            [
              searchUrl ? `**Search ${siteName} directly:** ${searchUrl}` : `**Open ${siteName} and search for "${title}".**`,
              searchUrl ? '' : '',
              '_That is the reliable way in when I cannot confirm a direct link._',
            ]
              .filter(Boolean)
              .join('\n')
          )
        }
        if (r.proof !== 'verified' && r.evidence.length) {
          out.push(`_Technical detail: ${r.evidence.join(' · ')}_`)
        }
        out.push(`_Identified as: ${describeId(identity)}_`)
      }

      // Website-specific "how to download" instructions belong next to the links,
      // not only in the shortlist.
      let recipeBlock = ''
      try {
        const cap = await probeCapability(domain)
        const steps = cap.recipe ?? []
        const lookFor = new Set(cap.signals.map((s) => s.label))
        const guide: string[] = []

        if (lookFor.has('download button') || lookFor.has('downloads dialog') || lookFor.has('per-episode download')) {
          guide.push(`Open the link above on **${siteName}**.`)
          guide.push('Start the video, then look for a **Download** button near the player.')
          if (lookFor.has('downloads dialog')) {
            guide.push('A **Downloads** panel opens — pick the season and episode you want.')
          }
          if (lookFor.has('per-episode download')) {
            guide.push('Each episode row has its own small download icon.')
          }
          if (lookFor.has('downloads endpoint')) {
            guide.push('The file comes from the site itself, so the download starts straight away.')
          }
        } else if (lookFor.has('torrent link')) {
          guide.push('Open the link, then follow the magnet/torrent link on the page.')
          guide.push('Your torrent app handles the rest.')
        } else if (cap.supported === 'yes') {
          guide.push('Open the link above and look for a Download or Save option on the page.')
        }

        if (guide.length) {
          recipeBlock = `### How to download from ${siteName}\n` + guide.map((g, i) => `${i + 1}. ${g}`).join('\n')
        } else if (cap.supported !== 'yes') {
          recipeBlock =
            `### How to use ${siteName}\n` +
            `I could not find a download option on this site, so treat it as **streaming only** unless you can see one yourself.`
        }
      } catch {
        // A recipe is a bonus; never fail a resolve over it.
      }

      return txt([out.join('\n\n'), recipeBlock].filter(Boolean).join('\n\n'))
    }
  )

  // ------------------------------------------------------------ capability

  server.registerTool(
    'fmhy_capability',
    {
      title: 'Check what a site can do',
      description:
        'Check what one site can actually do: let you download, use torrents, or only stream. ' +
        'Returns the evidence it found and, when it can, the steps to get the file. It only ' +
        'reads the site\'s ordinary pages, so if the site blocks that, it says it could not ' +
        'check instead of guessing.',
      inputSchema: {
        domain: z.string().min(1).describe('Domain or URL, e.g. "cinelite.xyz"'),
        refresh: z.boolean().optional().describe('Ignore the cache and probe again'),
        deep: z
          .boolean()
          .optional()
          .describe('Slower: render the page elsewhere to check sites that build their pages in the browser'),
      },
    },
    async ({ domain, refresh, deep }) => {
      const host = domain.replace(/^https?:\/\//, '').split('/')[0]!
      const cap = await probeCapability(host, { refresh, deep })
      const lines = [
        `## ${host}`,
        `download: **${cap.supported}**`,
        cap.needsBrowser ? `needs browser: ${cap.needsBrowser.reason}` : '',
        cap.signals.length ? 'evidence:' : 'no signals found',
        ...cap.signals.map((s) => `- ${s.label} — tier ${s.tier} — \`${s.evidence.slice(0, 80)}\``),
        cap.recipe?.length ? '\nhow to download:' : '',
        ...(cap.recipe ?? []).map((s, i) => `${i + 1}. ${s}`),
        `\n_checked ${cap.verifiedAt}_`,
      ].filter(Boolean)
      return txt(lines.join('\n'))
    }
  )

  // -------------------------------------------------------------- refresh

  server.registerTool(
    'fmhy_refresh',
    {
      title: 'Check for FMHY updates',
      description:
        'Check whether the FMHY list has changed since the copy on this machine was made, and ' +
        'report what is new, removed or moved. Nothing is changed unless you pass apply:true, ' +
        'and you may only do that after the person agrees.',
      inputSchema: {
        check: z.boolean().optional().default(true),
        apply: z.boolean().optional().default(false).describe('Apply the update. Requires prior user approval.'),
      },
    },
    async ({ apply }) => {
      const idx = await getIndex()
      const next = await fetchCorpus()
      const report = diffCorpus(idx.corpus, next)
      const inv = checkInvariants(next, { entryCount: idx.corpus.entries.length })
      report.invariants = inv

      const lines = [
        `upstream: ${report.upstreamSha ?? 'unknown'}`,
        `local:    ${report.localSha ?? 'unknown'}`,
        report.unchanged ? 'no changes' : '',
        report.addedPages.length ? `new pages: ${report.addedPages.join(', ')}` : '',
        report.addedSections.length ? `new sections: ${report.addedSections.slice(0, 20).join(' | ')}` : '',
        report.addedEntries.length
          ? `new entries (${report.addedEntries.length}): ${report.addedEntries.slice(0, 15).map((e) => e.name).join(', ')}`
          : '',
        report.removedEntries.length
          ? `removed (${report.removedEntries.length}): ${report.removedEntries.slice(0, 15).map((e) => e.name).join(', ')}`
          : '',
        report.changedUrls.length
          ? `moved (${report.changedUrls.length}): ${report.changedUrls.slice(0, 10).map((c) => `${c.name} → ${c.to}`).join(', ')}`
          : '',
        report.newFeatures.length ? `new upstream features: ${report.newFeatures.join(', ')}` : '',
        report.unknownSyntax.length ? `unparsed syntax (${report.unknownSyntax.length}): see report` : '',
        inv.length ? `\n⚠ invariant failures:\n${inv.map((i) => `- ${i.check}: expected ${i.expected}, got ${i.actual}`).join('\n')}` : '',
      ].filter(Boolean)

      if (!apply) {
        lines.push('\nNothing applied. Ask the user before passing apply:true.')
        return txt(lines.join('\n'))
      }

      if (inv.length) {
        return txt(
          lines.join('\n') +
            '\n\nRefusing to apply: invariants failed, so the parse is not trustworthy. ' +
            'The previous corpus is still in use.'
        )
      }

      index = new EntityIndex(next)
      lines.push(`\nApplied. Now serving ${next.entries.length} entries from ${next.sourceSha}.`)
      return txt(lines.join('\n'))
    }
  )

  // --------------------------------------------------------------- browser

  if (BROWSER_ENABLED) {
    server.registerTool(
      'fmhy_browser_verify',
      {
        title: 'Verify a page in a real browser (consent required)',
        description:
          'Last resort, and it opens a browser on the person\'s own computer. Use it only to ' +
          'check a page that ordinary requests cannot reach, and only after they have said yes ' +
          'out loud. Then pass consent:true. Without that, it refuses and opens nothing.',
        inputSchema: {
          url: z.string().url(),
          consent: z.boolean().describe('Must be true, and only after the user agreed'),
          goal: z.string().optional().describe('What to look for, e.g. "a Download button"'),
        },
      },
      async ({ url, consent, goal }) => {
        if (!consent) {
          return txt(
            'Refused: this tool opens a browser on the user\'s machine. ' +
              'Ask them first, then call again with consent:true.'
          )
        }
        const { browserVerify } = await import('./browser.js')
        const result = await browserVerify({ url, goal })
        return txt(result)
      }
    )
  }

  // ------------------------------------------------------------- resources

  server.registerResource(
    'categories',
    'fmhy://categories',
    { title: 'FMHY categories', description: 'Every page FMHY covers, with entry counts', mimeType: 'text/markdown' },
    async () => {
      const idx = await getIndex()
      return {
        contents: [
          {
            uri: 'fmhy://categories',
            text: idx
              .categories()
              .map((c) => `- /${c.slug} — ${c.title}: ${c.description} (${c.count})`)
              .join('\n'),
          },
        ],
      }
    }
  )

  server.registerResource(
    'legend',
    'fmhy://legend',
    { title: 'Emoji legend', description: 'What FMHY\'s markers mean', mimeType: 'text/markdown' },
    async () => ({
      contents: [
        {
          uri: 'fmhy://legend',
          text: [
            '- 🌐 third-party index — the entry points at a list, not content',
            '- ↪️ section cross-link',
            '- ⭐ community recommendation',
            '- 🌟 top recommendation',
            '- ⚠ critical note — FMHY recorded a caveat (malware, ads, broken feature)',
            '',
            'FMHY does not host files.',
          ].join('\n'),
        },
      ],
    })
  )

  server.registerResource(
    'entry',
    new ResourceTemplate('fmhy://entry/{id}', { list: undefined }),
    { title: 'FMHY entry', description: 'One curated entry, full detail', mimeType: 'text/markdown' },
    async (uri, vars) => {
      const idx = await getIndex()
      const e = idx.entry(String(vars.id))
      return {
        contents: [{ uri: uri.href, text: e ? renderEntry(idx, e) : `No entry "${String(vars.id)}".` }],
      }
    }
  )

  return server
}

// ------------------------------------------------------------------ helpers

function describeId(i: Identity): string {
  const bits = [i.source, i.type]
  if (i.imdb) bits.push(`imdb:${i.imdb}`)
  if (i.tmdb) bits.push(`tmdb:${i.tmdb}`)
  if (i.anilist) bits.push(`anilist:${i.anilist}`)
  if (i.mal) bits.push(`mal:${i.mal}`)
  if (i.openlibrary) bits.push(`ol:${i.openlibrary}`)
  if (i.season != null) bits.push(`s${i.season}`)
  if (i.episode != null) bits.push(`e${i.episode}`)
  return bits.join(' · ')
}

function renderEntry(idx: EntityIndex, e: Entry): string {
  const lines = [
    `# ${e.name}`,
    `- page: /${e.page} › ${e.section}`,
    `- url: <${e.primaryUrl}>`,
  ]
  if (e.alternates.length) {
    lines.push(`- mirrors: ${e.alternates.map((a) => `${a.label || 'alt'} <${a.url}>`).join(', ')}`)
  }
  if (e.tags.length) lines.push(`- tags: ${e.tags.join(', ')}`)
  if (e.metaLinks.length) {
    lines.push(`- links: ${e.metaLinks.map((m) => `${m.label} <${m.url}>`).join(' · ')}`)
  }
  if (e.addedAt) lines.push(`- added: ${e.addedAt}`)
  if (e.isIndex) lines.push('- this entry is a third-party index, not a source')
  if (e.criticalNote) lines.push(`\n⚠ **critical:** ${e.criticalNote}`)
  if (e.removed) lines.push('\n⚠ **removed from FMHY.**')
  if (e.unsafe) lines.push('\n⚠ **listed under Unsafe.**')
  lines.push(`\n- fmhy: ${e.fmhyUrl}`)
  return lines.join('\n')
}
