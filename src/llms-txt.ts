/**
 * llms.txt (https://llmstxt.org): curated Markdown index that documentation sites publish at
 * `/llms.txt` (and the version with the full content at `/llms-full.txt`).
 *
 * This module has two parts:
 *  - PURE functions (no I/O): `parseLlmsTxt`, `looksLikeLlmsTxt`, `llmsTxtCandidates`. The parser is the
 *    URL source reusable by other tools (e.g. crawl);
 *  - `fetchLlmsTxt`: fetches the candidates through the same `fetchPage` as the other tools (network policy,
 *    proxy, retry, redirects and body limit), with the narrow `textOnly` option.
 *
 * Principle: the server never swaps the requested page for something else. This is a separate tool,
 * called on purpose to discover the pages of a site.
 */
import { errors, redactUrl, Web2mdError } from "./errors.js";
import { fetchPage, isDefinitiveMiss, type FetchPageOptions } from "./stages/fetch.js";
import { sanitizeInline } from "./untrusted.js";

/** Default cap on links returned by the parser (the full text can still be paginated). */
export const MAX_LLMS_LINKS = 500;
/** Maximum size of titles/section names and of descriptions in the structured result. */
const MAX_TITLE_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 1000;

export interface LlmsTxtLink {
  title: string;
  /** Absolute http(s) URL, resolved against the base. */
  url: string;
  description: string | null;
}

export interface LlmsTxtSection {
  /** Name of the H2; "" for links that appear before the first H2. */
  name: string;
  links: LlmsTxtLink[];
}

export interface ParsedLlmsTxt {
  title: string | null;
  /** Blockquote right after the H1 (lines joined with a space), or null. */
  summary: string | null;
  sections: LlmsTxtSection[];
  /** Total valid links found (before the maxLinks cut). */
  total_links: number;
  /** true if the list was cut at maxLinks. */
  links_truncated: boolean;
}

export interface ParseLlmsTxtOptions {
  /** Default: MAX_LLMS_LINKS. */
  maxLinks?: number;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const H1_RE = /^ {0,3}#[ \t]+(.*)$/;
const H2_RE = /^ {0,3}##[ \t]+(.*)$/;
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
/** List item with a link: `- [title](url "optional"): description`. No nested quantifiers. */
const LINK_ITEM_RE = /^[ \t]*[-*+][ \t]+\[([^\]\n]*)\]\([ \t]*<?([^\s()<>]+)>?(?:[ \t]+"[^"\n]*")?[ \t]*\)(.*)$/;

/** Heading text without the optional closing sequence (`## Title ##`), without a backtracking regex. */
function headingText(raw: string): string {
  const text = raw.trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  if (end === text.length) return text;
  if (end === 0) return "";
  return text[end - 1] === " " || text[end - 1] === "\t" ? text.slice(0, end).trimEnd() : text;
}

/** Clean inline text: a single line, no control/invisible characters, truncated. */
function clean(value: string, max: number): string {
  return sanitizeInline(value, max);
}

/** Absolute http(s) URL, or null (schemes such as javascript: and mailto:, and invalid URLs, are discarded). */
function resolveHttpUrl(raw: string, baseUrl: string): string | null {
  try {
    const url = new URL(raw, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Description after the link: `: text`, ` - text` or ` — text`. */
function linkDescription(rest: string): string | null {
  const m = /^[ \t]*(?::|[-–—])[ \t]*(.*)$/.exec(rest);
  const text = m ? m[1]! : rest;
  const value = clean(text, MAX_DESCRIPTION_CHARS);
  return value === "" ? null : value;
}

/**
 * Pure parse of an llms.txt: H1 (title), initial blockquote (summary), H2 sections and list items with a
 * link. Relative URLs are resolved against `baseUrl`; only http(s) ones are included. Code blocks are
 * ignored. Text fields come out as a single line and truncated (they are page data).
 */
export function parseLlmsTxt(text: string, baseUrl: string, opts: ParseLlmsTxtOptions = {}): ParsedLlmsTxt {
  const maxLinks = opts.maxLinks ?? MAX_LLMS_LINKS;
  const lines = text.replace(/^\ufeff/, "").split(/\r\n|\r|\n/);
  let title: string | null = null;
  const summaryLines: string[] = [];
  let summaryState: "before" | "in" | "done" = "before";
  const sections: LlmsTxtSection[] = [];
  let current: LlmsTxtSection | null = null;
  let fence: string | null = null;
  let total = 0;
  let listed = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      if (summaryState === "in") summaryState = "done";
      continue;
    }

    const h2 = H2_RE.exec(line);
    if (h2) {
      summaryState = "done";
      current = { name: clean(headingText(h2[1]!), MAX_TITLE_CHARS), links: [] };
      sections.push(current);
      continue;
    }
    const h1 = H1_RE.exec(line);
    if (h1) {
      if (title === null && sections.length === 0) title = clean(headingText(h1[1]!), MAX_TITLE_CHARS) || null;
      continue;
    }

    if (summaryState !== "done" && title !== null && sections.length === 0) {
      const quote = QUOTE_RE.exec(line);
      if (quote) {
        summaryState = "in";
        summaryLines.push(quote[1]!);
        continue;
      }
      if (line.trim() === "") continue;
      summaryState = "done";
    }

    const item = LINK_ITEM_RE.exec(line);
    if (!item) continue;
    const url = resolveHttpUrl(item[2]!, baseUrl);
    if (url === null) continue;
    total++;
    if (listed >= maxLinks) continue;
    listed++;
    if (current === null) {
      current = { name: "", links: [] };
      sections.push(current);
    }
    current.links.push({
      title: clean(item[1]!, MAX_TITLE_CHARS),
      url,
      description: linkDescription(item[3]!),
    });
  }

  const summary = clean(summaryLines.join(" "), MAX_DESCRIPTION_CHARS);
  return {
    title,
    summary: summary === "" ? null : summary,
    sections,
    total_links: total,
    links_truncated: total > listed,
  };
}

/** Body that starts like HTML (soft 404 served as text). */
function startsLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype|html|head|body|\?xml)\b/i.test(text.replace(/^\ufeff/, ""));
}

/**
 * Does the body look like an llms.txt? `/llms.txt` must start (after whitespace) with an H1 `# `.
 * `/llms-full.txt` has no fixed format: it only has to be neither empty nor HTML.
 */
export function looksLikeLlmsTxt(text: string, full = false): boolean {
  const body = text.replace(/^\ufeff/, "");
  if (startsLikeHtml(body)) return false;
  if (full) return body.trim() !== "";
  return /^\s*# \S/.test(body);
}

/**
 * Candidates, in order (at most 2): if the URL has a first directory segment
 * (`https://ex.com/docs/x` or `https://ex.com/docs/`), `<origin>/docs/llms.txt`; then `<origin>/llms.txt`.
 */
export function llmsTxtCandidates(pageUrl: string, full = false): string[] {
  const url = new URL(pageUrl);
  const file = full ? "llms-full.txt" : "llms.txt";
  const out: string[] = [];
  const m = /^\/([^/]+)\/./.exec(url.pathname) ?? /^\/([^/]+)\/$/.exec(url.pathname);
  if (m && m[1] !== "." && m[1] !== "..") out.push(new URL(`/${m[1]}/${file}`, url.origin).href);
  out.push(new URL(`/${file}`, url.origin).href);
  return out;
}

export interface FetchedLlmsTxt {
  /** URL the file came from (after redirects). */
  source_url: string;
  text: string;
  /** Candidates tried, in order. */
  tried: string[];
}

/**
 * Fetches the first candidate that exists and looks like llms.txt. Absence (definitive 4xx, unsupported
 * content type, HTML or a body in the wrong format) moves on to the next candidate; exhausted 429/5xx,
 * timeout, network error and network policy blocks are propagated (they never become "absent").
 */
export async function fetchLlmsTxt(pageUrl: string, full: boolean, opts: FetchPageOptions = {}): Promise<FetchedLlmsTxt> {
  let candidates: string[];
  try {
    candidates = llmsTxtCandidates(pageUrl, full);
  } catch {
    throw errors.invalidUrl(pageUrl);
  }
  const tried: string[] = [];
  for (const candidate of candidates) {
    tried.push(candidate);
    let result;
    try {
      result = await fetchPage(candidate, { ...opts, textOnly: true, preferMarkdown: false });
    } catch (err) {
      if (isDefinitiveMiss(err)) continue;
      throw err;
    }
    if (result.kind !== "native-markdown" || !looksLikeLlmsTxt(result.markdown, full)) continue;
    return { source_url: result.finalUrl, text: result.markdown, tried };
  }
  const file = full ? "llms-full.txt" : "llms.txt";
  throw new Web2mdError(
    "LLMS_TXT_NOT_FOUND",
    `The site ${redactUrl(new URL(pageUrl).origin)} does not publish ${file} (tried: ${tried.map(redactUrl).join(", ")}). To read a specific page, use the web2md_fetch_markdown tool.`,
  );
}
