/** Crawl (v1.6): nome da tool, limites e padrões. Ficam aqui (e não em constants.ts) para isolar a evolução. */
export const CRAWL_TOOL_NAME = "web2md_crawl";

export const CRAWL_MAX_PAGES = 100;
export const CRAWL_DEFAULT_MAX_PAGES = 20;
export const CRAWL_MAX_DEPTH = 5;
export const CRAWL_DEFAULT_MAX_DEPTH = 2;
export const CRAWL_MAX_EXCLUDE_PATTERNS = 20;

/** Prazo total do crawl (descoberta + conversões). Páginas não concluídas até lá viram falha. */
export const CRAWL_DEADLINE_MS = 5 * 60_000;
/** Requisições simultâneas ao host do crawl (o crawl é sempre de uma única origem). */
export const CRAWL_CONCURRENCY = 2;
/** Intervalo mínimo entre o INÍCIO de duas requisições ao host (pausa educada). */
export const CRAWL_DELAY_MS = 200;
/** Teto aplicado ao Crawl-delay do robots.txt (segundos viram ms; valores maiores são reduzidos a este). */
export const CRAWL_MAX_ROBOTS_DELAY_MS = 5_000;

/** Sitemaps: no máximo 5 sitemaps de topo (linhas Sitemap: do robots.txt) e 5 filhos de sitemap index, no total. */
export const SITEMAP_MAX_TOP = 5;
export const SITEMAP_MAX_CHILDREN = 5;
/** Teto de <loc> lidos somando todos os sitemaps. */
export const SITEMAP_MAX_URLS = 5_000;

/** Entradas de `skipped` no resultado (o total vai em skipped_total). */
export const CRAWL_MAX_SKIPPED_LISTED = 200;
/** Teto de links aproveitados por página no modo "links" (páginas com milhares de links não inflam a fila). */
export const CRAWL_MAX_LINKS_PER_PAGE = 2_000;

/** Tokens de user-agent deste servidor procurados nos grupos do robots.txt (sem diferenciar maiúsculas). */
export const ROBOTS_AGENT_TOKENS: readonly string[] = ["web2md-mcp-server", "web2md"];
