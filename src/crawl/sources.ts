/**
 * Fontes de descoberta "de lista" do crawl: devolvem, antes de qualquer conversão, as URLs candidatas em ordem
 * determinística. A fonte "links" é diferente (a descoberta acontece durante a conversão, nível a nível) e fica
 * em crawl.ts.
 *
 * PONTO DE EXTENSÃO: para uma fonte nova, implemente ListSource (buscando o arquivo com ctx.fetchText, que aplica política de rede, pausa educada e
 * limites), registre-a em LIST_SOURCES, inclua o nome em CRAWL_SOURCES (schemas/crawl-input.ts) e em
 * source_used, e, se fizer sentido, em AUTO_LIST_SOURCES (ordem tentada por source="auto").
 */
import { llmsTxtCandidates, looksLikeLlmsTxt, parseLlmsTxt } from "../llms-txt.js";
import type { TextResource, TextResourceKind } from "../stages/fetch.js";
import { SITEMAP_MAX_CHILDREN, SITEMAP_MAX_TOP, SITEMAP_MAX_URLS } from "./constants.js";
import type { RobotsRules } from "./robots.js";
import { parseSitemap, type ParsedSitemap } from "./sitemap.js";
import { normalizeCrawlUrl } from "./urls.js";

export interface DiscoveryContext {
  /** URL raiz normalizada. */
  root: URL;
  /** Regras do robots.txt já carregadas (com as linhas Sitemap:). */
  robots: RobotsRules;
  /** Busca um recurso de texto pelo fetch protegido (política de rede, retry, pausa entre requisições). */
  fetchText(url: string, kind: TextResourceKind): Promise<TextResource>;
}

export interface ListSource {
  /**
   * URLs candidatas (absolutas ou relativas à raiz), na ordem em que devem ser convertidas; ou null se a fonte
   * não existe no site (então source="auto" tenta a próxima). Os filtros de escopo são aplicados depois.
   */
  discover(ctx: DiscoveryContext): Promise<string[] | null>;
}

/** Lê e interpreta um sitemap; null se não existe, falhou ou não é um sitemap reconhecível. */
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
      // Sitemap index: um nível de aninhamento, no máximo SITEMAP_MAX_CHILDREN filhos no total, só da mesma origem.
      for (const raw of parsed.locs) {
        if (childBudget <= 0 || locs.length >= SITEMAP_MAX_URLS) break;
        const child = normalizeCrawlUrl(raw, ctx.root);
        if (!sameOrigin(child)) continue;
        childBudget--;
        const sub = await readSitemap(ctx, child, SITEMAP_MAX_URLS - locs.length);
        // Índice dentro de índice não é seguido (um nível só).
        if (sub?.kind === "urlset") locs.push(...sub.locs);
      }
    }
    return found ? locs : null;
  },
};

/**
 * llms.txt do site (o índice curado em Markdown): os candidatos são os mesmos de web2md_site_index
 * (`/<primeiro-dir>/llms.txt` e `/llms.txt`); vale o primeiro que for um llms.txt válido. As URLs saem na
 * ordem do arquivo; links para fora da origem são filtrados depois, como nas outras fontes.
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

/** Registro das fontes de lista. */
export const LIST_SOURCES = {
  sitemap: sitemapSource,
  llms: llmsSource,
} satisfies Record<string, ListSource>;

export type ListSourceName = keyof typeof LIST_SOURCES;

/** Ordem tentada por source="auto" antes de cair para "links". */
export const AUTO_LIST_SOURCES: readonly ListSourceName[] = ["sitemap", "llms"];
