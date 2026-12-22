/**
 * "List" discovery sources of the crawl: they return, before any conversion, the candidate URLs in deterministic
 * order. The "links" source is different (discovery happens during conversion, level by level) and lives
 * in crawl.ts.
 *
 * EXTENSION POINT: for a new source, implement ListSource (fetching the file with ctx.fetchText, which applies the network policy, polite pause and
 * limits), register it in LIST_SOURCES, add its name to CRAWL_SOURCES (schemas/crawl-input.ts) and to
 * source_used, and, if it makes sense, to AUTO_LIST_SOURCES (order tried by source="auto").
 */
import { llmsTxtCandidates, looksLikeLlmsTxt, parseLlmsTxt } from "../llms-txt.js";
import type { TextResource, TextResourceKind } from "../stages/fetch.js";
import { SITEMAP_MAX_CHILDREN, SITEMAP_MAX_TOP, SITEMAP_MAX_URLS } from "./constants.js";
import type { RobotsRules } from "./robots.js";
import { parseSitemap, type ParsedSitemap } from "./sitemap.js";
import { normalizeCrawlUrl } from "./urls.js";

export interface DiscoveryContext {
  /** Normalized root URL. */
  root: URL;
  /** robots.txt rules already loaded (with the Sitemap: lines). */
  robots: RobotsRules;
  /** Fetches a text resource through the protected fetch (network policy, retry, pause between requests). */
  fetchText(url: string, kind: TextResourceKind): Promise<TextResource>;
}

export interface ListSource {
  /**
   * Candidate URLs (absolute or relative to the root), in the order they should be converted; or null if the source
   * does not exist on the site (then source="auto" tries the next one). Scope filters are applied afterwards.
   */
  discover(ctx: DiscoveryContext): Promise<string[] | null>;
}

/** Reads and parses a sitemap; null if it does not exist, failed or is not a recognizable sitemap. */
async function readSitemap(ctx: DiscoveryContext, url: URL, budget: number): Promise<ParsedSitemap | null> {
  try {
    const res = await ctx.fetchText(url.href, "xml");
    const parsed = parseSitemap(res.text, budget);
    return parsed.kind === "unknown" ? null : parsed;
  } catch {
    return null;
  }
}

export const sitemapSource: ListSource = {
  async discover(ctx) {
    const sameOrigin = (u: URL | null): u is URL => u !== null && u.origin === ctx.root.origin;
    const seenTop = new Set<string>();
    let top = ctx.robots.sitemaps
      .map((s) => normalizeCrawlUrl(s, ctx.root))
      .filter(sameOrigin)
      .filter((u) => !seenTop.has(u.href) && Boolean(seenTop.add(u.href)))
      .slice(0, SITEMAP_MAX_TOP);
    if (top.length === 0) top = [new URL("/sitemap.xml", ctx.root)];

    const locs: string[] = [];
    let found = false;
    let childBudget = SITEMAP_MAX_CHILDREN;
    for (const sitemap of top) {
      const remaining = SITEMAP_MAX_URLS - locs.length;
      if (remaining <= 0) break;
      const parsed = await readSitemap(ctx, sitemap, remaining);
      if (!parsed) continue;
      found = true;
      if (parsed.kind === "urlset") {
        locs.push(...parsed.locs);
        continue;
      }
      // Sitemap index: one level of nesting, at most SITEMAP_MAX_CHILDREN children in total, same origin only.
      for (const raw of parsed.locs) {
        if (childBudget <= 0 || locs.length >= SITEMAP_MAX_URLS) break;
        const child = normalizeCrawlUrl(raw, ctx.root);
        if (!sameOrigin(child)) continue;
        childBudget--;
        const sub = await readSitemap(ctx, child, SITEMAP_MAX_URLS - locs.length);
        // An index inside an index is not followed (one level only).
        if (sub?.kind === "urlset") locs.push(...sub.locs);
      }
    }
    return found ? locs : null;
  },
};

/**
 * The site's llms.txt (the curated Markdown index): the candidates are the same as web2md_site_index
 * (`/<first-dir>/llms.txt` and `/llms.txt`); the first one that is a valid llms.txt is used. URLs come out in
 * file order; links outside the origin are filtered later, as in the other sources.
 */
export const llmsSource: ListSource = {
  async discover(ctx) {
    for (const candidate of llmsTxtCandidates(ctx.root.href)) {
      let res: TextResource;
      try {
        res = await ctx.fetchText(candidate, "llms");
      } catch {
        continue;
      }
      if (!looksLikeLlmsTxt(res.text)) continue;
      const parsed = parseLlmsTxt(res.text, res.finalUrl, { maxLinks: SITEMAP_MAX_URLS });
      return parsed.sections.flatMap((s) => s.links.map((l) => l.url));
    }
    return null;
  },
};

/** Registry of the list sources. */
export const LIST_SOURCES = {
  sitemap: sitemapSource,
  llms: llmsSource,
} satisfies Record<string, ListSource>;

export type ListSourceName = keyof typeof LIST_SOURCES;

/** Order tried by source="auto" before falling back to "links". */
export const AUTO_LIST_SOURCES: readonly ListSourceName[] = ["sitemap", "llms"];
