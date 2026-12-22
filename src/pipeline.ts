import { MAX_CONCURRENT_REQUESTS, MAX_QUEUED_REQUESTS } from "./constants.js";
import { errors } from "./errors.js";
import { createLimiter, LimiterError, type Limiter } from "./limiter.js";
import { withCacheOptions } from "./stages/cache.js";
import { fetchPage } from "./stages/fetch.js";
import {
  matchFragment,
  renderOutline,
  resolveSection,
  shiftHeadings,
  sliceSection,
  subtree,
  type HeadingInfo,
} from "./stages/outline.js";
import { firstH1, paginate, renderDocument } from "./stages/postprocess.js";
import type { CacheStatus, FetchOptions, Frontmatter, Mode, PageSlice, ToolInput, ToolMode } from "./types.js";
import {
  DEFAULT_MAX_RESULTS,
  QUERY_WITH_OUTLINE_MESSAGE,
  QUERY_WITH_START_INDEX_MESSAGE,
  searchDocument,
  type SearchMatch,
} from "./stages/search.js";
import { conversionErrors } from "./worker/conversion-errors.js";
import { convertHtmlInWorker, postProcessInWorker, type ConvertInWorkerOptions } from "./worker/client.js";

// The heavy conversion lives in worker/convert-core.ts (it runs in a worker_thread in runPipeline); these
// re-exports keep the synchronous API used by the golden tests and by whoever imported from "pipeline".
export { convertHtml, makeConvertContext, type ConvertHtmlOptions } from "./worker/convert-core.js";

/** Heading/section as it goes into structuredContent (offsets in the full document, with frontmatter). */
export interface OutlineEntry {
  heading: string;
  level: number;
  slug: string;
  id: string | null;
  start: number;
  end: number;
  chars: number;
}

export type PipelineResult = PageSlice & {
  source: string;
  url: string;
  /** Full document (frontmatter + body): what is saved to disk, whatever section/outline may be. */
  document: string;
  document_chars: number;
  title?: string;
  /** Returned section (section parameter or URL fragment), or null. */
  section: OutlineEntry | null;
  /** List of headings in outline mode (limited to MAX_STRUCTURED_HEADINGS), or null. */
  headings: OutlineEntry[] | null;
  /** true if `headings` was cut at MAX_STRUCTURED_HEADINGS (there are more headings than those listed). */
  headings_truncated: boolean;
  /** How the HTTP response was obtained (local response cache). */
  cache: CacheStatus;
  /** Excerpts returned by the search (query parameter), or null/absent without a query. */
  matches?: SearchMatch[] | null;
  /** Server notice about the search (no results, omitted results), which goes OUTSIDE the envelope. */
  search_notice?: string;
  /** Only with RunOptions.collectLinks on an HTML page: absolute hrefs of all links in the <body> (crawl). */
  links?: string[];
};

/**
 * Cap on headings in structuredContent. Several clients pass structuredContent on to the model; in
 * changelogs/API references with thousands of headings the list (~130 bytes per item) would defeat the
 * purpose of outline mode. The text is already limited by max_chars; this cap limits the structured data.
 */
export const MAX_STRUCTURED_HEADINGS = 500;

/** Smallest body budget (after the frontmatter) for which we still keep the frontmatter in the truncated outline. */
const MIN_OUTLINE_BODY_CHARS = 250;

/** Effective conversion mode: "outline" converts as "article" (and shares its saved file). */
export function conversionMode(mode: ToolMode): Mode {
  return mode === "outline" ? "article" : mode;
}

/** query cannot be combined with mode="outline" or with pagination (start_index > 0). */
export function assertSearchCombination(input: Pick<ToolInput, "mode" | "start_index">): void {
  if (input.mode === "outline") {
    throw errors.invalidArgument(QUERY_WITH_OUTLINE_MESSAGE);
  }
  if (input.start_index > 0) {
    throw errors.invalidArgument(QUERY_WITH_START_INDEX_MESSAGE);
  }
}

/** Fragment (`#x`) of the URL, without the `#`, or undefined. */
export function urlFragment(url: string): string | undefined {
  const i = url.indexOf("#");
  if (i === -1) return undefined;
  const frag = url.slice(i + 1);
  return frag === "" ? undefined : frag;
}

function toEntry(h: HeadingInfo): OutlineEntry {
  return { heading: h.text, level: h.level, slug: h.slug, id: h.id, start: h.start, end: h.end, chars: h.chars };
}

/** ISO 8601 with the local offset (e.g. 2026-10-20T22:32:00-03:00), never `Z`. */
export function formatLocalIso(date: Date = new Date()): string {
  const pad = (n: number, w = 2) => String(Math.abs(Math.trunc(n))).padStart(w, "0");
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? "+" : "-";
  const abs = Math.abs(offsetMin);
  return (
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** Execution options (not network ones): cancellation and, in tests, alternative pool/limits. */
export type RunOptions = ConvertInWorkerOptions & {
  /** Request semaphore (default: the process-wide one; injectable in tests). */
  requestLimiter?: Limiter;
  /** Returns `links` (HTML) without appending the links section to the document. Used by the crawl. */
  collectLinks?: boolean;
};

/** Global semaphore: cap on requests (fetch + conversion) in progress in the process, across all tools. */
const defaultRequestLimiter = createLimiter(MAX_CONCURRENT_REQUESTS, MAX_QUEUED_REQUESTS);

/** Full pipeline: fetch -> convert (in a worker_thread) -> frontmatter -> pagination. */
export async function runPipeline(
  input: ToolInput,
  fetchOpts?: FetchOptions,
  runOpts: RunOptions = {},
): Promise<PipelineResult> {
  // Validate combinations before any request (clear error, without spending network).
  if (input.query !== undefined) assertSearchCombination(input);
  return withRequestSlot(() => runPipelineUnlimited(input, fetchOpts, runOpts), runOpts);
}

/** Runs `fn` while holding a slot of the global request semaphore (also used by web2md_site_index). */
export async function withRequestSlot<T>(fn: () => Promise<T>, runOpts: RunOptions = {}): Promise<T> {
  const limiter = runOpts.requestLimiter ?? defaultRequestLimiter;
  let release: () => void;
  try {
    release = await limiter.acquire(runOpts.signal);
  } catch (err) {
    if (err instanceof LimiterError) throw err.kind === "full" ? conversionErrors.requestsBusy() : conversionErrors.aborted();
    throw err;
  }
  try {
    return await fn();
  } finally {
    release();
  }
}

async function runPipelineUnlimited(
  input: ToolInput,
  fetchOpts: FetchOptions | undefined,
  runOpts: RunOptions,
): Promise<PipelineResult> {
  // CSS selectors need the DOM: request HTML only (a server that negotiates Markdown sends the page as HTML) and
  // ignore prefer_markdown, which would bring Markdown without a DOM.
  const hasSelectors = input.include_selector !== undefined || (input.exclude_selectors?.length ?? 0) > 0;
  const variantOpts: FetchOptions = hasSelectors
    ? { ...fetchOpts, htmlOnly: true }
    : input.prefer_markdown
      ? { ...fetchOpts, preferMarkdown: true }
      : { ...fetchOpts };
  const fetched = await fetchPage(input.url, withCacheOptions(variantOpts, input.cache));
  if (runOpts.signal?.aborted) throw conversionErrors.aborted();

  // Section: `section` is strict (error if it does not match); the URL fragment is lenient (ignored if it does not
  // match, and it does not apply in outline mode, which wants the whole index). Headings are listed in the worker.
  const outline = input.mode === "outline";
  // On a cache hit, fetched_at is the moment the page was actually obtained from the server.
  const fetchedAt = formatLocalIso(fetched.fetchedAt === undefined ? new Date() : new Date(fetched.fetchedAt));
  const search = input.query !== undefined;
  const wantHeadings = outline || search || input.section !== undefined || input.fragment !== undefined;

  let fm: Frontmatter;
  let body: string;
  let headings: HeadingInfo[] = [];
  let links: string[] | undefined;

  if (fetched.kind === "native-markdown") {
    // Selectors operate on the HTML DOM: there is no DOM in a native Markdown response.
    if (input.include_selector !== undefined || (input.exclude_selectors?.length ?? 0) > 0) {
      throw errors.invalidArgument(
        "include_selector/exclude_selectors only apply to HTML pages, and this URL responded with native Markdown even though only HTML was requested. Call again without the selectors (native Markdown already comes without menu and footer) and use section to narrow it down.",
      );
    }
    const out = await postProcessInWorker(fetched.markdown, wantHeadings, runOpts);
    body = out.body;
    headings = out.headings ?? [];
    fm = {
      url: fetched.finalUrl,
      requested_url: fetched.requestedUrl,
      title: firstH1(body),
      fetched_at: fetchedAt,
      source: "native-markdown",
    };
  } else {
    const out = await convertHtmlInWorker(
      {
        html: fetched.html,
        pageUrl: fetched.finalUrl,
        mode: conversionMode(input.mode),
        includeLinks: input.include_links,
        collectLinks: runOpts.collectLinks === true,
        wantHeadings,
        includeSelector: input.include_selector,
        excludeSelectors: input.exclude_selectors,
      },
      runOpts,
    );
    const page = out.page!;
    if (runOpts.collectLinks) links = page.links.map((l) => l.href);
    body = out.body;
    headings = out.headings ?? [];
    fm = {
      url: page.meta.url,
      requested_url: fetched.requestedUrl,
      canonical: page.meta.canonical,
      title: page.meta.title,
      description: page.meta.description,
      lang: page.meta.lang,
      fetched_at: fetchedAt,
      source: "html",
    };
  }

  const document = renderDocument(fm, body);
  const common = {
    source: fm.source,
    url: fm.url,
    document,
    document_chars: document.length,
    title: fm.title,
    cache: fetched.cache ?? ("bypass" as const),
    ...(links ? { links } : {}),
  };

  let target: HeadingInfo | undefined;
  if (wantHeadings) {
    if (input.section !== undefined) target = resolveSection(headings, input.section);
    else if (!outline && !search && input.fragment !== undefined) target = matchFragment(headings, input.fragment);
  }
  // Public offsets refer to the full document: the body comes after the frontmatter.
  const base = document.length - body.length;
  const sectionFm = target ? { section: target.text, section_slug: target.slug } : {};

  if (outline) {
    const listed = shiftHeadings(target ? subtree(headings, target) : headings, base);
    const outlineFm = { ...fm, mode: "outline" as const, ...sectionFm };
    // The outline is not paginated (start_index does not apply), but max_chars limits the WHOLE text (frontmatter
    // + outline + notice): if it does not fit, renderOutline shows only the first items that fit.
    const fmChars = renderDocument(outlineFm, "").length;
    let text = renderDocument(outlineFm, renderOutline(listed, document.length, fm.title));
    if (text.length > input.max_chars) {
      // With a tiny max_chars the frontmatter alone may exceed it: in that case it is dropped.
      const keepFm = input.max_chars - fmChars >= MIN_OUTLINE_BODY_CHARS;
      const body = renderOutline(
        listed,
        document.length,
        fm.title,
        keepFm ? input.max_chars - fmChars : input.max_chars,
      );
      text = keepFm ? renderDocument(outlineFm, body) : body;
    }
    // total_chars is that of the full document.
    const headingsTruncated = listed.length > MAX_STRUCTURED_HEADINGS;
    return {
      ...common,
      text,
      total_chars: document.length,
      next_start_index: null,
      section: target ? toEntry(shiftHeadings([target], base)[0]!) : null,
      headings: listed.slice(0, MAX_STRUCTURED_HEADINGS).map(toEntry),
      headings_truncated: headingsTruncated,
    };
  }

  if (search) {
    // Search: the best excerpts (from the whole page or only from the requested section), limited by max_chars.
    // The saved file is still the full document; match offsets refer to the full document.
    const found = searchDocument(body, headings, {
      query: input.query!,
      maxResults: input.max_results ?? DEFAULT_MAX_RESULTS,
      maxChars: input.max_chars,
      base,
      prefix: renderDocument({ ...fm, ...sectionFm }, ""),
      within: target,
    });
    return {
      ...common,
      text: found.text,
      total_chars: document.length,
      next_start_index: null,
      section: target ? toEntry(shiftHeadings([target], base)[0]!) : null,
      headings: null,
      headings_truncated: false,
      matches: found.matches,
      search_notice: found.notice,
    };
  }

  if (target) {
    const sectionDoc = renderDocument({ ...fm, ...sectionFm }, sliceSection(body, target));
    const slice = paginate(sectionDoc, input.start_index, input.max_chars);
    return { ...common, ...slice, section: toEntry(shiftHeadings([target], base)[0]!), headings: null, headings_truncated: false };
  }

  const slice = paginate(document, input.start_index, input.max_chars);
  return { ...common, ...slice, section: null, headings: null, headings_truncated: false };
}
