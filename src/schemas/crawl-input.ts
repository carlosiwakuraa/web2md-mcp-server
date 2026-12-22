import * as z from "zod/v4";
import {
  CRAWL_DEFAULT_MAX_DEPTH,
  CRAWL_DEFAULT_MAX_PAGES,
  CRAWL_MAX_DEPTH,
  CRAWL_MAX_EXCLUDE_PATTERNS,
  CRAWL_MAX_PAGES,
} from "../crawl/constants.js";
import { httpUrl } from "./input.js";

/**
 * Accepted discovery sources. Extension point: a new source (e.g. "llms", built on parseLlmsTxt)
 * goes here and in the LIST_SOURCES registry in src/crawl/sources.ts.
 */
export const CRAWL_SOURCES = ["auto", "sitemap", "llms", "links"] as const;

export const CrawlInputSchema = z
  .object({
    url: httpUrl.describe("Root URL of the crawl (http:// or https://). Only pages from its SAME origin are included."),
    source: z
      .enum(CRAWL_SOURCES)
      .default("auto")
      .describe(
        'Where the pages come from. "auto" (default): sitemap if there is one with pages within the scope; otherwise llms.txt; otherwise links. "sitemap": Sitemap: lines of robots.txt or /sitemap.xml (sitemap index with one level). "llms": links in the site\'s llms.txt (the same one as web2md_site_index). "links": follows the links of the converted pages, breadth-first, from the root, up to max_depth.',
      ),
    max_pages: z
      .number()
      .int()
      .min(1)
      .max(CRAWL_MAX_PAGES)
      .default(CRAWL_DEFAULT_MAX_PAGES)
      .describe(`Maximum number of pages fetched (1–${CRAWL_MAX_PAGES}, default ${CRAWL_DEFAULT_MAX_PAGES}). Failures count. When the limit is reached, truncated=true.`),
    max_depth: z
      .number()
      .int()
      .min(0)
      .max(CRAWL_MAX_DEPTH)
      .default(CRAWL_DEFAULT_MAX_DEPTH)
      .describe(`Only for source "links": maximum depth from the root (0–${CRAWL_MAX_DEPTH}, default ${CRAWL_DEFAULT_MAX_DEPTH}; 0 = root only).`),
    path_prefix: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('Only URLs whose path starts with this prefix (e.g. "/docs/guide/"). Default: the directory of the root URL.'),
    exclude_patterns: z
      .array(z.string().min(1).max(200))
      .max(CRAWL_MAX_EXCLUDE_PATTERNS)
      .default([])
      .describe(
        `Up to ${CRAWL_MAX_EXCLUDE_PATTERNS} patterns of URLs to skip. Without a wildcard: substring of the path+query (e.g. "/changelog"). With * or ?: glob of the entire path (* does not cross "/", ** does; e.g. "/blog/**").`,
      ),
    mode: z
      .enum(["article", "full"])
      .default("article")
      .describe('Extraction mode for each page: "article" (default) only the main content; "full" the entire <body>.'),
    include_links: z
      .boolean()
      .default(false)
      .describe('If true, appends "## Page links" to each saved file. Default false.'),
  })
  .strict();

export type CrawlInput = z.infer<typeof CrawlInputSchema>;

export const CRAWL_SKIP_REASONS = ["robots", "prefix", "origin", "limit", "pattern"] as const;

export const CrawlOutputSchema = z.object({
  root: z.string().describe("Normalized root URL (no fragment)."),
  source_used: z.enum(["sitemap", "llms", "links"]).describe("Discovery source actually used."),
  path_prefix: z.string().describe("Path prefix applied."),
  discovered: z.number().int().describe("Distinct URLs discovered within the scope (origin, prefix, robots and exclusions)."),
  converted: z.number().int().describe("Pages converted and saved (files listed in files)."),
  failed: z.array(z.object({ url: z.string(), error: z.string() })).describe("Pages that failed (each failure is isolated)."),
  skipped: z
    .array(z.object({ url: z.string(), reason: z.enum(CRAWL_SKIP_REASONS) }))
    .describe("Skipped URLs and the reason (limited list; the total is in skipped_total)."),
  skipped_total: z.number().int(),
  files: z
    .array(z.object({ url: z.string(), title: z.string().nullable(), saved_path: z.string(), chars: z.number().int() }))
    .describe("Saved .md files, in crawl order. url is the final URL of the page."),
  output_dir: z.string(),
  truncated: z.boolean().describe("true if there were more pages than max_pages."),
  deadline_exceeded: z.boolean().describe("true if the total crawl deadline was exceeded (partial result)."),
  elapsed_ms: z.number().int(),
});

export type CrawlStructured = z.infer<typeof CrawlOutputSchema>;
