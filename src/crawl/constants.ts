/** Crawl (v1.6): tool name, limits and defaults. They live here (and not in constants.ts) to isolate its evolution. */
export const CRAWL_TOOL_NAME = "web2md_crawl";

export const CRAWL_MAX_PAGES = 100;
export const CRAWL_DEFAULT_MAX_PAGES = 20;
export const CRAWL_MAX_DEPTH = 5;
export const CRAWL_DEFAULT_MAX_DEPTH = 2;
export const CRAWL_MAX_EXCLUDE_PATTERNS = 20;

/** Total crawl deadline (discovery + conversions). Pages not finished by then become failures. */
export const CRAWL_DEADLINE_MS = 5 * 60_000;
/** Simultaneous requests to the crawl host (the crawl always covers a single origin). */
export const CRAWL_CONCURRENCY = 2;
/** Minimum interval between the START of two requests to the host (polite pause). */
export const CRAWL_DELAY_MS = 200;
/** Cap applied to the robots.txt Crawl-delay (seconds become ms; larger values are reduced to this one). */
export const CRAWL_MAX_ROBOTS_DELAY_MS = 5_000;

/** Sitemaps: at most 5 top-level sitemaps (Sitemap: lines of robots.txt) and 5 sitemap index children, in total. */
export const SITEMAP_MAX_TOP = 5;
export const SITEMAP_MAX_CHILDREN = 5;
/** Cap on <loc> read across all sitemaps. */
export const SITEMAP_MAX_URLS = 5_000;

/** Entries of `skipped` in the result (the total goes in skipped_total). */
export const CRAWL_MAX_SKIPPED_LISTED = 200;
/** Cap on links used per page in "links" mode (pages with thousands of links do not inflate the queue). */
export const CRAWL_MAX_LINKS_PER_PAGE = 2_000;

/** User-agent tokens of this server looked up in the robots.txt groups (case-insensitive). */
export const ROBOTS_AGENT_TOKENS: readonly string[] = ["web2md-mcp-server", "web2md"];
