/**
 * CONTRACTS between the stages of the web2md pipeline.
 * Each stage is implemented in parallel by a different agent;
 * changing a signature here requires coordination. Do not edit unnecessarily.
 */
import type TurndownService from "turndown";

/** Conversion modes (they also define the name of the saved file). */
export type Mode = "article" | "full";

/** Modes accepted by the single-URL tool: "outline" converts as "article" and returns only the heading index. */
export type ToolMode = Mode | "outline";

/** Already validated tool input (see schemas/input.ts). */
export interface ToolInput {
  url: string;
  mode: ToolMode;
  max_chars: number;
  start_index: number;
  include_links: boolean;
  return_content: boolean;
  /** Slug or text of the heading whose section should be returned (strict: error if it does not match). */
  section?: string;
  /** URL fragment (`#x`) used as the section when `section` is not given (lenient: ignored if it does not match). */
  fragment?: string;
  /** Use of the local response cache (default "use"). */
  cache?: CacheMode;
  /** Search within the page: returns only the most relevant excerpts (see stages/search.ts). */
  query?: string;
  /** Maximum number of excerpts returned with `query` (default 3). */
  max_results?: number;
  /** CSS selector whose element(s) become the content, without Readability (see stages/selectors.ts). */
  include_selector?: string;
  /** CSS selectors removed from the document before cleanup and extraction. */
  exclude_selectors?: string[];
  /** Tries the `.md` variant of the URL first (native Markdown published by the site). Default false. */
  prefer_markdown?: boolean;
}

/** Local cache policy per call: "use" (default), "refresh" (always revalidates) or "bypass" (neither reads nor writes). */
export type CacheMode = "use" | "refresh" | "bypass";

/** How the response was obtained: from the cache without network, revalidated (304), downloaded, or without cache. */
export type CacheStatus = "hit" | "revalidated" | "miss" | "bypass";

/** Resolved configuration of the response cache (see stages/cache.ts). */
export interface CacheOptions {
  mode: CacheMode;
  /** Folder of the entries (`<output folder>/.cache`). */
  dir: string;
  /** Lifetime of an entry without revalidation, in ms. 0 turns the cache off. */
  ttlMs: number;
  /** Cap on the total size of the folder, in bytes. */
  maxBytes: number;
}

// ---------------------------------------------------------------- steps 1-2

export interface FetchOptions {
  /** Default: FETCH_TIMEOUT_MS (30 s). */
  timeoutMs?: number;
  /** Injectable for tests. Default: globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Local response cache; absent = no cache. */
  cache?: CacheOptions;
  /** prefer_markdown: tries the `.md` variants of the URL first (accepted only as Markdown/text/plain). */
  preferMarkdown?: boolean;
  /** Requests HTML only (Accept without text/markdown) and does not try alternative URLs: used with CSS selectors. */
  htmlOnly?: boolean;
}

export type FetchResult = (
  | {
      kind: "native-markdown";
      /** Final URL, after redirects. */
      finalUrl: string;
      markdown: string;
      /** Present when the cache was consulted (FetchOptions.cache). */
      cache?: CacheStatus;
      /** Only on a cache hit: moment (ms) when the response was obtained from the server. */
      fetchedAt?: number;
    }
  | {
      kind: "html";
      finalUrl: string;
      /** Already decoded HTML (header charset > <meta charset> > chardet). */
      html: string;
      cache?: CacheStatus;
      fetchedAt?: number;
    }
) & {
  /** Requested URL (without fragment), present only when the content came from an alternative URL (.md variant). */
  requestedUrl?: string;
};

// ---------------------------------------------------------------- steps 3-4

export interface PageMeta {
  /** Final URL (after redirects). */
  url: string;
  canonical?: string;
  title?: string;
  description?: string;
  lang?: string;
  /** Base for resolving relative URLs: <base href> resolved against `url`, otherwise `url`. */
  baseUrl: string;
}

export type ExtractStrategy = "main" | "article" | "role-main" | "readability" | "body";

export interface ExtractResult {
  root: Element;
  strategy: ExtractStrategy;
}

// ------------------------------------------------------------------ step 5

export interface LinkRecord {
  text: string;
  href: string;
}

export interface ConvertContext {
  /** Absolute base for resolving relative URLs. */
  baseUrl: string;
  /** Resolves a relative href/src to absolute. Returns the original if invalid. */
  resolveUrl(raw: string): string;
}

/** Each file in rules/ exports a function with this signature. */
export type RuleRegistrar = (td: TurndownService, ctx: ConvertContext) => void;

// ---------------------------------------------------------------- step 6 / output

export type Source = "html" | "native-markdown";

export interface Frontmatter {
  url: string;
  /** Requested URL, when the content came from a variant (`url` is the variant used). */
  requested_url?: string;
  canonical?: string;
  title?: string;
  description?: string;
  lang?: string;
  /** ISO 8601 with local offset, e.g. 2026-10-20T22:32:00-03:00 */
  fetched_at: string;
  source: Source;
  /** Only in outline mode. */
  mode?: "outline";
  /** Text and slug of the heading when the document is only one section (`section` parameter or fragment). */
  section?: string;
  section_slug?: string;
}

/** Conversion result, not yet paginated. `body` starts with the H1. */
export interface ConvertedPage {
  meta: PageMeta;
  body: string;
  links: LinkRecord[];
  source: Source;
}

export interface PageSlice {
  /** Text to return to Claude (already with the continuation marker if truncated). */
  text: string;
  total_chars: number;
  /** null when there is no more content. */
  next_start_index: number | null;
}
