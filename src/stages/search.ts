/**
 * Search within the page (`query` parameter): splits the converted Markdown into small excerpts and
 * ranks them with BM25, ignoring case and accents when comparing.
 *
 * Excerpts: each heading up to the NEXT heading of any level (to keep them small; unlike the
 * `section` section, which includes the subsections), plus the text before the first heading. Page without
 * headings: paragraph blocks of limited size, without breaking fenced code blocks.
 *
 * All offsets are string indices (UTF-16) in the text the headings were parsed from (the body);
 * the caller shifts them to the full document, as in the outline.
 */
import { isJsWhitespace } from "../text-util.js";
import { foldText, plainText, type HeadingInfo } from "./outline.js";
import { NO_SEARCH_RESULTS, SEARCH_NOTICE } from "../markers.js";

/** Start of each result header. Written inside the envelope, so it is not a server marker (see markers.ts). */
const RESULT_HEADER_START = "[Result";
import { nextFenceState, type FenceState } from "./postprocess.js";

/** BM25 parameters. */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
/** Weight of an occurrence in the text of the heading itself (added to the body frequency). */
export const HEADING_BOOST = 3;
/** Weight of an occurrence in the text of an ancestor heading (path). */
export const PATH_BOOST = 1;
/** Target size of the paragraph blocks on pages without headings. */
export const PARAGRAPH_CHUNK_CHARS = 1500;
export const DEFAULT_MAX_RESULTS = 3;
export const MAX_MAX_RESULTS = 10;
/** Messages for the invalid combinations (used in the schema and in the pipeline). */
export const QUERY_WITH_OUTLINE_MESSAGE =
  'query cannot be used with mode="outline": use one or the other (the outline lists the headings; query returns the most relevant excerpts).';
export const QUERY_WITH_START_INDEX_MESSAGE =
  "query cannot be used with start_index > 0: the search response is not paginated. Use max_chars/max_results or read a result with section.";
/** Separator between the headings of the displayed path. */
export const PATH_SEPARATOR = " > ";

/** Minimal stopwords (pt and en), already without accents. */
const STOPWORDS = new Set(
  (
    "a o as os um uma uns umas de do da dos das no na nos nas em por para pra com sem e ou que se ao aos " +
    "como mais mas nao sao ser esta este isso essa esse eh e la lo " +
    "the an and or of to in on at for with by from is are be as it this that these those was were what " +
    "how do does can i you we"
  ).split(" "),
);

/** Tokens (words and numbers) without case or accents, without stopwords and without single letters. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of foldText(text).matchAll(/[\p{L}\p{N}]+/gu)) {
    const t = m[0];
    if (STOPWORDS.has(t)) continue;
    if (t.length < 2 && !/^\p{N}$/u.test(t)) continue;
    out.push(t);
  }
  return out;
}

export interface SearchChunk {
  /** Heading that opens the excerpt, or null (text before the first heading or a paragraph block). */
  heading: HeadingInfo | null;
  /** Displayed heading text (for excerpts without a heading, a label in parentheses). */
  label: string;
  /** Heading path, from the outermost to the heading itself. */
  path: string[];
  start: number;
  end: number;
}

export interface RankedChunk extends SearchChunk {
  score: number;
}

/** End without the trailing whitespace (keeps one "\n" if there was one), as in parseHeadings. */
function trimEnd(md: string, start: number, limit: number): number {
  let e = limit;
  while (e > start && isJsWhitespace(md.charCodeAt(e - 1))) e--;
  return e < limit ? e + 1 : e;
}

/**
 * Heading path (ancestors + itself) of each heading, using the level stack. A single H1 (the page
 * title) is left out of the path of the other sections: "Installation > npm", not "Guide > Installation > npm".
 */
export function headingPaths(headings: HeadingInfo[]): string[][] {
  const h1s = headings.filter((h) => h.level === 1);
  const title = h1s.length === 1 ? h1s[0] : undefined;
  const stack: HeadingInfo[] = [];
  return headings.map((h) => {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    stack.push(h);
    const shown = h === title ? stack : stack.filter((s) => s !== title);
    return shown.map((s) => s.text || "(no text)");
  });
}

/**
 * Paragraph blocks of [start, end) with up to ~`target` characters each. A fenced code block is never
 * broken (it may exceed the target); cuts only happen at a blank line outside fences.
 */
export function paragraphChunks(md: string, start = 0, end = md.length, target = PARAGRAPH_CHUNK_CHARS): Array<[number, number]> {
  // Possible boundaries: start of each paragraph (non-empty line after an empty line, outside a fence).
  const blocks: Array<[number, number]> = [];
  let fence: FenceState | null = null;
  let blockStart = -1;
  let pos = start;
  let prevBlank = true;
  while (pos < end) {
    let nl = md.indexOf("\n", pos);
    if (nl === -1 || nl >= end) nl = end;
    const line = md.slice(pos, nl);
    if (fence) {
      fence = nextFenceState(line, fence);
    } else {
      const blank = line.trim() === "";
      if (!blank && prevBlank) {
        if (blockStart !== -1) blocks.push([blockStart, pos]);
        blockStart = pos;
      }
      fence = nextFenceState(line, null);
      prevBlank = blank && !fence;
    }
    pos = nl + 1;
  }
  if (blockStart !== -1) blocks.push([blockStart, end]);

  const out: Array<[number, number]> = [];
  let cur: [number, number] | null = null;
  for (const b of blocks) {
    if (cur && b[1] - cur[0] <= target) cur[1] = b[1];
    else {
      if (cur) out.push(cur);
      cur = [b[0], b[1]];
    }
  }
  if (cur) out.push(cur);
  return out
    .map(([s, e]): [number, number] => [s, trimEnd(md, s, e)])
    .filter(([s, e]) => md.slice(s, e).trim() !== "");
}

/**
 * Splits `md` into search excerpts. With `within` (the `section` section), only that section's headings are
 * included (the path still includes its ancestors) and the text before the first heading does not exist.
 */
export function splitChunks(md: string, headings: HeadingInfo[], within?: HeadingInfo): SearchChunk[] {
  const lo = within ? within.start : 0;
  const hi = within ? within.end : md.length;
  if (headings.length === 0) {
    let n = 0;
    return paragraphChunks(md, lo, hi).map(([start, end]) => ({
      heading: null,
      label: `(excerpt ${++n})`,
      path: [],
      start,
      end,
    }));
  }
  const paths = headingPaths(headings);
  const chunks: SearchChunk[] = [];
  const first = headings[0]!;
  if (!within && first.start > 0) {
    const end = trimEnd(md, 0, first.start);
    if (md.slice(0, end).trim() !== "") chunks.push({ heading: null, label: "(before the first heading)", path: [], start: 0, end });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    if (h.start < lo || h.start >= hi) continue;
    const next = headings[i + 1];
    const limit = Math.min(hi, next ? next.start : md.length);
    chunks.push({ heading: h, label: h.text || "(no text)", path: paths[i]!, start: h.start, end: trimEnd(md, h.start, limit) });
  }
  return chunks;
}

/**
 * Ranks the excerpts with BM25 (simplified BM25F variant): the frequency of each term is that of the
 * excerpt body plus HEADING_BOOST times that of the heading text and PATH_BOOST times that of the ancestors.
 * Returns only the excerpts with score > 0, from most to least relevant (tie: document order).
 */
export function rankChunks(md: string, chunks: SearchChunk[], query: string): RankedChunk[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || chunks.length === 0) return [];
  const termSet = new Set(terms);

  const stats = chunks.map((c) => {
    const body = tokenize(plainText(md.slice(c.start, c.end)));
    const tf = new Map<string, number>();
    const add = (t: string, w: number) => {
      if (termSet.has(t)) tf.set(t, (tf.get(t) ?? 0) + w);
    };
    for (const t of body) add(t, 1);
    if (c.heading) {
      for (const t of tokenize(c.heading.text)) add(t, HEADING_BOOST);
      for (const ancestor of c.path.slice(0, -1)) for (const t of tokenize(ancestor)) add(t, PATH_BOOST);
    }
    return { len: body.length, tf };
  });

  const n = chunks.length;
  const avgdl = stats.reduce((s, x) => s + x.len, 0) / n || 1;
  const idf = new Map<string, number>();
  for (const t of terms) {
    const df = stats.filter((s) => s.tf.has(t)).length;
    idf.set(t, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  }

  const ranked: Array<RankedChunk & { order: number }> = [];
  chunks.forEach((c, order) => {
    const { len, tf } = stats[order]!;
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      score += idf.get(t)! * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * len) / avgdl)));
    }
    if (score > 0) ranked.push({ ...c, score, order });
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked.map(({ order: _order, ...r }) => r);
}

/** Cuts `text` to at most `max` characters at a line break, closing a code fence left open. */
function cutAtLine(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  let fence: FenceState | null = null;
  for (const line of text.split("\n")) {
    const after: FenceState | null = nextFenceState(line, fence);
    const candidate = out ? `${out}\n${line}` : line;
    // Reserves room to close the fence left open after this line.
    const closer = after ? `\n${after.char.repeat(after.len)}` : "";
    if (candidate.length + closer.length > max) break;
    out = candidate;
    fence = after;
  }
  if (out === "") return text.slice(0, max);
  if (fence) out += `\n${fence.char.repeat(fence.len)}`;
  return out;
}

export interface RenderedSearch {
  /** Text (goes inside the untrusted content envelope). */
  text: string;
  /** How many results fit. */
  shown: number;
  /** true if the only result shown was cut to fit in max_chars. */
  firstTruncated: boolean;
}

/** Line that precedes each result: position, heading path and offsets in the full document. */
export function resultHeader(i: number, total: number, r: RankedChunk, base: number): string {
  const path = r.path.length > 0 ? r.path.join(PATH_SEPARATOR) : r.label;
  return `${RESULT_HEADER_START} ${i} of ${total}: ${path} — offset ${r.start + base}–${r.end + base}]`;
}

const RESULT_SEPARATOR = "\n\n---\n\n";

/**
 * Builds the response text: `prefix` (frontmatter) and the results, in order, as long as they fit in
 * `maxChars`. If not even the first one fits, it is cut at a line break (and the frontmatter is dropped
 * if necessary) so that the response is never empty.
 */
export function renderResults(md: string, results: RankedChunk[], base: number, prefix: string, maxChars: number): RenderedSearch {
  const parts = results.map((r, i) => `${resultHeader(i + 1, results.length, r, base)}\n\n${md.slice(r.start, r.end).replace(/\n+$/, "")}`);
  let text = prefix;
  let shown = 0;
  for (const p of parts) {
    const next = text + (shown > 0 ? RESULT_SEPARATOR : "") + p;
    if (next.length > maxChars) break;
    text = next;
    shown++;
  }
  if (shown > 0 || parts.length === 0) return { text, shown, firstTruncated: false };
  // Not even the first one fit: cut it (without frontmatter if the frontmatter takes more than half of the budget).
  const keepPrefix = prefix.length <= maxChars / 2;
  const head = keepPrefix ? prefix : "";
  const first = parts[0]!;
  const nl = first.indexOf("\n\n");
  const header = first.slice(0, nl + 2);
  const room = maxChars - head.length - header.length;
  const body = room > 0 ? cutAtLine(first.slice(nl + 2), room) : "";
  return { text: (head + header + body).slice(0, maxChars), shown: 1, firstTruncated: true };
}

// -------------------------------------------------------------- full search

/** Excerpt returned in structuredContent (offsets in the full document, with frontmatter). */
export interface SearchMatch {
  /** Heading slug (use it in section), or null for excerpts without a heading. */
  slug: string | null;
  heading: string;
  /** Heading level (1–6), or 0 for excerpts without a heading. */
  level: number;
  path: string[];
  score: number;
  start: number;
  end: number;
  chars: number;
}

export interface SearchOutcome {
  /** Text to go inside the untrusted content envelope. */
  text: string;
  /** Server notice (outside the envelope), or undefined. */
  notice?: string;
  matches: SearchMatch[];
}

export interface SearchParams {
  query: string;
  maxResults: number;
  maxChars: number;
  /** Offset of the body in the full document (size of the frontmatter + notice). */
  base: number;
  /** Text before the results (frontmatter), counted in maxChars. */
  prefix: string;
  /** Restricts the search to this section (section parameter). */
  within?: HeadingInfo;
}

/** How many headings the no-results response lists. */
export const NO_RESULT_HEADINGS = 10;

/** Notice (outside the envelope) when no excerpt has score > 0. */
export function noResultsNotice(): string {
  return `${NO_SEARCH_RESULTS.text} no excerpt contains the query terms. Use mode="outline" to see the full outline and then section="<slug>", or rephrase the query with other terms]`;
}

function toMatch(r: RankedChunk, base: number): SearchMatch {
  return {
    slug: r.heading ? r.heading.slug : null,
    heading: r.label,
    level: r.heading ? r.heading.level : 0,
    path: r.path,
    score: Math.round(r.score * 10_000) / 10_000,
    start: r.start + base,
    end: r.end + base,
    chars: r.end - r.start,
  };
}

/** Searches for `query` in `md` (the body) and builds the text and the matches of the response. */
export function searchDocument(md: string, headings: HeadingInfo[], p: SearchParams): SearchOutcome {
  const ranked = rankChunks(md, splitChunks(md, headings, p.within), p.query).slice(0, p.maxResults);
  if (ranked.length === 0) {
    const listed = (p.within ? headings.filter((h) => h.start >= p.within!.start && h.end <= p.within!.end) : headings).slice(
      0,
      NO_RESULT_HEADINGS,
    );
    const lines = listed.map((h) => `- ${h.text || "(no text)"} (h${h.level}) — slug: \`${h.slug}\``);
    const body =
      "No excerpt matches the search.\n\n" +
      (lines.length > 0 ? `First headings:\n\n${lines.join("\n")}\n` : "The document has no headings.\n");
    let text = p.prefix + body;
    if (text.length > p.maxChars) text = cutAtLine(p.prefix.length <= p.maxChars / 2 ? text : body, p.maxChars);
    return { text, notice: noResultsNotice(), matches: [] };
  }
  const out = renderResults(md, ranked, p.base, p.prefix, p.maxChars);
  let notice: string | undefined;
  if (out.firstTruncated) {
    const r = ranked[0]!;
    const how = r.heading ? `section="${r.heading.slug}" (with pagination)` : `start_index=${r.start + p.base}`;
    notice = `${SEARCH_NOTICE.text} result 1 was cut to fit in max_chars. Increase max_chars or read the whole excerpt with ${how}]`;
  } else if (out.shown < ranked.length) {
    notice = `${SEARCH_NOTICE.text} showing ${out.shown} of ${ranked.length} results because of max_chars. Increase max_chars or reduce max_results]`;
  }
  return { text: out.text, notice, matches: ranked.slice(0, out.shown).map((r) => toMatch(r, p.base)) };
}
