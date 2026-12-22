/**
 * Heading parser for the converted Markdown, shared by `outline` mode and by
 * the `section` parameter. A single source of truth for slugs and offsets.
 *
 * All offsets are string indices (UTF-16), the same ones used by
 * `total_chars` and `start_index`.
 */
import { errors } from "../errors.js";
import { escapeHeadingText } from "../rules/inline.js";
import { escapeTrailingHashes, isJsWhitespace, stripClosingHashes } from "../text-util.js";
import { OUTLINE_TRUNCATED } from "../markers.js";
import { nextFenceState, type FenceState } from "./postprocess.js";

export interface HeadingInfo {
  /** Plain heading text (without inline markup). */
  text: string;
  /** 1–6. */
  level: number;
  /** Stable anchor: slug of the text, unique in the document (duplicates get -1, -2...). */
  slug: string;
  /** Original HTML id (`<a id="...">` emitted before the heading), if any. */
  id: string | null;
  /** Start of the section (includes the `<a id>` anchor line that precedes the heading). */
  start: number;
  /** Exclusive end: up to the next heading of the same or a lower level number (or the end), without trailing blank lines. */
  end: number;
  /** end - start. */
  chars: number;
}

/** Maximum number of headings listed in error messages. */
export const MAX_LISTED_HEADINGS = 10;

// -------------------------------------------------------------------- text

const ANCHOR_ONLY_RE = /^\s*(?:<a\s[^>]*><\/a>\s*)+$/;
const SAME_LINE_ANCHORS_RE = /^((?:<a\s[^>]*><\/a>\s*)+)(#.*)$/;
const ATX_RE = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
// Lines that are never paragraph content for setext purposes.
const NON_PARAGRAPH_RE = /^(?: {4,}|\t|\s*>|\s*[-*+](?:[ \t]|$)|\s*\d{1,9}[.)](?:[ \t]|$)|\s*\|)/;
const THEMATIC_RE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/;

// ------------------------------------------------------- linear scans
//
// `plainText` and the anchor detection run on text that comes from the page. The
// equivalent regexes (`<a ...id="x"...></a>`, `![a](b)`, `[a](b)`, `<tag>`,
// `*x*`...) are quadratic when there is no closing delimiter (`<http:` x40000 took
// 34 s), so each rule is a scan that caches the position of the next
// delimiter: if one search fails, the following ones (from a point
// further ahead) fail too, and the total cost stays linear.

interface AnchorMatch {
  start: number;
  end: number;
  id: string;
}

const isWordCode = (c: number): boolean =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** `<a ... id="X" ...></a>` anchors in `s`, in order (same semantics as the old ANCHOR_RE). */
function findAnchors(s: string): AnchorMatch[] {
  const out: AnchorMatch[] = [];
  let i = 0;
  let gt = -2; // cache of the next '>' (-1: there are no more)
  for (;;) {
    const lt = s.indexOf("<a", i);
    if (lt === -1) break;
    i = lt + 1;
    const tagBody = lt + 2;
    if (tagBody >= s.length || !isJsWhitespace(s.charCodeAt(tagBody))) continue;
    if (gt !== -1 && gt < tagBody) gt = s.indexOf(">", tagBody);
    if (gt === -1) break;
    if (!s.startsWith("</a>", gt + 1)) {
      i = gt + 1; // candidates before the same '>' fail in the same way
      continue;
    }
    const body = s.slice(tagBody, gt);
    let id: string | null = null;
    for (let from = 0; ; ) {
      const p = body.indexOf('id="', from);
      if (p === -1) break;
      from = p + 1;
      if (p > 0 && isWordCode(body.charCodeAt(p - 1))) continue; // `\bid`
      const q = body.indexOf('"', p + 4);
      if (q === -1) break;
      id = body.slice(p + 4, q);
      break;
    }
    i = gt + 1;
    if (id === null) continue;
    out.push({ start: lt, end: gt + 5, id });
    i = gt + 5;
  }
  return out;
}

function stripAnchors(s: string): string {
  const anchors = findAnchors(s);
  if (anchors.length === 0) return s;
  let out = "";
  let last = 0;
  for (const a of anchors) {
    out += s.slice(last, a.start);
    last = a.end;
  }
  return out + s.slice(last);
}

/** `![alt](url)` -> alt (image=true) or `[text](url)` -> text (image=false). */
function stripBracketed(s: string, image: boolean): string {
  let out = "";
  let last = 0;
  let from = 0;
  let close = -2;
  let paren = -2;
  for (;;) {
    const start = s.indexOf(image ? "![" : "[", from);
    if (start === -1) break;
    const b = image ? start + 1 : start;
    if (close !== -1 && close < b + 1) close = s.indexOf("]", b + 1);
    if (close === -1) break;
    if (s.charCodeAt(close + 1) !== 40 /* ( */) {
      from = start + 1;
      continue;
    }
    if (paren !== -1 && paren < close + 2) paren = s.indexOf(")", close + 2);
    if (paren === -1) break;
    out += s.slice(last, start) + s.slice(b + 1, close);
    last = paren + 1;
    from = paren + 1;
  }
  return last === 0 ? s : out + s.slice(last);
}

/** `<https://x.y>` -> `https://x.y`. */
function stripAutolinks(s: string): string {
  let out = "";
  let last = 0;
  let from = 0;
  let stop = -1;
  for (;;) {
    const lt = s.indexOf("<", from);
    if (lt === -1) break;
    const schemeLen = s.startsWith("https:", lt + 1) ? 6 : s.startsWith("http:", lt + 1) ? 5 : 0;
    if (schemeLen === 0) {
      from = lt + 1;
      continue;
    }
    const bodyStart = lt + 1 + schemeLen;
    if (stop < bodyStart) {
      stop = bodyStart;
      while (stop < s.length && s[stop] !== ">" && !isJsWhitespace(s.charCodeAt(stop))) stop++;
    }
    if (stop >= s.length) break;
    if (s[stop] === ">") {
      out += s.slice(last, lt) + s.slice(lt + 1, stop);
      last = stop + 1;
      from = stop + 1;
    } else {
      from = stop;
    }
  }
  return last === 0 ? s : out + s.slice(last);
}

/** Removes HTML tags `<x ...>` / `</x>`. */
function stripTags(s: string): string {
  let out = "";
  let last = 0;
  let from = 0;
  let gt = -2;
  for (;;) {
    const lt = s.indexOf("<", from);
    if (lt === -1) break;
    let j = lt + 1;
    if (s[j] === "/") j++;
    const c = s.charCodeAt(j) | 32;
    if (!(c >= 97 && c <= 122)) {
      from = lt + 1;
      continue;
    }
    if (gt !== -1 && gt < j + 1) gt = s.indexOf(">", j + 1);
    if (gt === -1) break;
    out += s.slice(last, lt);
    last = gt + 1;
    from = gt + 1;
  }
  return last === 0 ? s : out + s.slice(last);
}

/** Code spans: open with a run of N backticks and close at the next run of exactly N. */
function stripCodeSpans(s: string): string {
  if (!s.includes("`")) return s;
  const starts: number[] = [];
  const lens: number[] = [];
  for (let i = 0; i < s.length; ) {
    if (s[i] !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (j < s.length && s[j] === "`") j++;
    starts.push(i);
    lens.push(j - i);
    i = j;
  }
  const byLen = new Map<number, number[]>();
  lens.forEach((len, idx) => {
    const list = byLen.get(len);
    if (list) list.push(idx);
    else byLen.set(len, [idx]);
  });
  const ptr = new Map<number, number>();
  let out = "";
  let last = 0;
  for (let r = 0; r < starts.length; r++) {
    if (starts[r]! < last) continue; // inside an already consumed span
    const len = lens[r]!;
    const list = byLen.get(len)!;
    let k = ptr.get(len) ?? 0;
    while (k < list.length && list[k]! <= r) k++;
    ptr.set(len, k);
    if (k >= list.length) continue;
    const closeStart = starts[list[k]!]!;
    out += s.slice(last, starts[r]!) + s.slice(starts[r]! + len, closeStart);
    last = closeStart + len;
  }
  return last === 0 ? s : out + s.slice(last);
}

/** `**x**`, `__x__`, `~~x~~` -> x. */
function stripPairs(s: string): string {
  let out = "";
  let last = 0;
  const cache: Record<string, number> = { "**": -2, __: -2, "~~": -2 };
  for (let i = 0; i < s.length - 1; ) {
    const c = s[i]!;
    if ((c === "*" || c === "_" || c === "~") && s[i + 1] === c) {
      const d = c + c;
      let j = cache[d]!;
      if (j !== -1 && j < i + 3) j = s.indexOf(d, i + 3);
      cache[d] = j;
      if (j !== -1) {
        out += s.slice(last, i) + s.slice(i + 2, j);
        last = j + 2;
        i = j + 2;
        continue;
      }
    }
    i++;
  }
  return last === 0 ? s : out + s.slice(last);
}

/** `*x*` / `_x_` (with a non-word, non-`\` prefix, and a closer not followed by a word character) -> x. */
function stripEmphasis(s: string): string {
  const n = s.length;
  let out = "";
  let last = 0;
  const cache: Record<string, number> = { "*": -2, _: -2 };
  /** Valid closer (first `d` from `from` onwards that is not followed by a word character), or -1. */
  const closer = (d: string, from: number): number => {
    let j = cache[d]!;
    if (j === -1 || j >= from) return j;
    j = from;
    for (; j < n; j++) {
      if (s[j] === d && !(j + 1 < n && isWordCode(s.charCodeAt(j + 1)))) break;
    }
    j = j < n ? j : -1;
    cache[d] = j;
    return j;
  };
  const isOpener = (i: number): boolean => s[i] === "*" || s[i] === "_";
  for (let p = 0; p < n; ) {
    let opener = -1;
    let close = -1;
    if (p === 0 && isOpener(0)) {
      close = closer(s[0]!, 2);
      if (close !== -1) opener = 0;
    }
    if (opener === -1 && p + 1 < n) {
      const c = s.charCodeAt(p);
      if (c !== 92 /* \ */ && !isWordCode(c) && isOpener(p + 1)) {
        close = closer(s[p + 1]!, p + 3);
        if (close !== -1) opener = p + 1;
      }
    }
    if (opener === -1) {
      p++;
      continue;
    }
    const prefix = opener === p ? "" : s[p]!;
    out += s.slice(last, p) + prefix + s.slice(opener + 1, close);
    last = close + 1;
    p = close + 1;
  }
  return last === 0 ? s : out + s.slice(last);
}

function unescapeAttr(v: string): string {
  return v.replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/**
 * Removes inline markup from the Markdown, leaving only the visible text.
 * Linear time in the size of the input (see the scans above).
 */
export function plainText(md: string): string {
  let s = md.replace(/[\n\r\u2028\u2029]/g, " ");
  s = stripAnchors(s);
  s = stripBracketed(s, true);
  s = stripBracketed(s, false);
  s = stripAutolinks(s);
  s = stripTags(s);
  s = stripCodeSpans(s);
  s = stripPairs(s);
  s = stripEmphasis(s);
  return s
    .replace(/\\([\\`*_{}[\]()#+\-.!|<>~$])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Lowercase, no accents, collapsed whitespace. Basis for text comparison. */
export function foldText(s: string): string {
  return s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** GitHub-style slug: lowercase, no accents, only letters/digits/hyphen/underscore. */
/** Slug of headings without usable text. Starts with "-", which slugify strips, so no real heading can produce it. */
export const UNTITLED_SLUG = "-untitled";

export function slugify(text: string): string {
  return foldText(text)
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, ""); // (runs were already collapsed above: there is no repeated `-`, so this is linear)
}

// ------------------------------------------------------------------- parse

interface RawHeading {
  text: string;
  level: number;
  id: string | null;
  start: number;
}

function anchorIds(line: string): string[] {
  return findAnchors(line)
    .map((a) => unescapeAttr(a.id))
    .filter(Boolean);
}

/**
 * Lists the headings (ATX and setext) outside fenced code blocks, in order of
 * appearance, with unique slugs and the [start, end) range of each section.
 */
export function parseHeadings(md: string): HeadingInfo[] {
  const lines = md.split("\n");
  const offsets: number[] = [];
  let pos = 0;
  for (const l of lines) {
    offsets.push(pos);
    pos += l.length + 1;
  }

  const raw: RawHeading[] = [];
  let fence: FenceState | null = null;
  let para: number[] = []; // line indices of the current paragraph
  let anchor: { line: number; ids: string[] } | null = null;

  /** Start of the section: the immediately preceding anchor line is part of the section. */
  const startOf = (firstLine: number): { start: number; id: string | null } => {
    if (anchor && anchor.line === firstLine - 1) {
      return { start: offsets[firstLine - 1]!, id: anchor.ids[0] ?? null };
    }
    return { start: offsets[firstLine]!, id: null };
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fence) {
      fence = nextFenceState(line, fence);
      continue;
    }
    const opened = nextFenceState(line, null);
    if (opened) {
      fence = opened;
      para = [];
      continue;
    }

    if (line.trim() === "") {
      para = [];
      continue;
    }

    if (ANCHOR_ONLY_RE.test(line)) {
      para = [];
      anchor = { line: i, ids: anchorIds(line) };
      continue;
    }

    // ATX, optionally with anchors on the same line before the `#`.
    const sameLine = SAME_LINE_ANCHORS_RE.exec(line);
    const atx = ATX_RE.exec(sameLine ? sameLine[2]! : line);
    if (atx) {
      para = [];
      const content = stripClosingHashes(atx[2]!);
      const text = plainText(content);
      if (sameLine) {
        raw.push({ text, level: atx[1]!.length, id: anchorIds(sameLine[1]!)[0] ?? null, start: offsets[i]! });
      } else {
        const { start, id } = startOf(i);
        raw.push({ text, level: atx[1]!.length, id, start });
      }
      continue;
    }

    const setext = SETEXT_RE.exec(line);
    if (setext && para.length > 0) {
      // Paragraph + underline: setext heading (CommonMark: "---" after a paragraph is setext, not hr).
      const text = plainText(para.map((n) => lines[n]!.trim()).join(" "));
      const { start, id } = startOf(para[0]!);
      raw.push({ text, level: setext[1]![0] === "=" ? 1 : 2, id, start });
      para = [];
      continue;
    }

    if (THEMATIC_RE.test(line) || NON_PARAGRAPH_RE.test(line)) {
      para = [];
      continue;
    }
    para.push(i);
  }

  // Unique slugs (GitHub style: slug, slug-1, slug-2...). Headings with no usable text get UNTITLED_SLUG, which
  // slugify can never produce (it strips leading "-"), so they never take the slug of a real heading.
  const used = new Set<string>();
  const counts = new Map<string, number>();
  const headings: HeadingInfo[] = raw.map((h) => {
    const base = slugify(h.text) || UNTITLED_SLUG;
    let slug = base;
    let n = counts.get(base) ?? 0;
    while (used.has(slug)) {
      n += 1;
      slug = `${base}-${n}`;
    }
    counts.set(base, n);
    used.add(slug);
    return { text: h.text, level: h.level, slug, id: h.id, start: h.start, end: 0, chars: 0 };
  });

  // End of the section: start of the next heading with level <= its own (without trailing blanks).
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    let limit = md.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= h.level) {
        limit = headings[j]!.start;
        break;
      }
    }
    let trimmedEnd = limit; // end of the section without the trailing whitespace (backwards scan: linear)
    while (trimmedEnd > h.start && isJsWhitespace(md.charCodeAt(trimmedEnd - 1))) trimmedEnd--;
    const trimmedLen = trimmedEnd - h.start;
    const hadNewline = limit > trimmedEnd;
    h.end = h.start + trimmedLen + (hadNewline ? 1 : 0);
    h.chars = h.end - h.start;
  }
  return headings;
}

/** Copy of the headings with shifted offsets (e.g. from the body to the document with frontmatter). */
export function shiftHeadings(headings: HeadingInfo[], delta: number): HeadingInfo[] {
  return headings.map((h) => ({ ...h, start: h.start + delta, end: h.end + delta }));
}

/** Text of the section (heading + subsections) within `md`, the text the headings were parsed from. */
export function sliceSection(md: string, heading: HeadingInfo): string {
  return md.slice(heading.start, heading.end);
}

/** Headings that belong to the `root` section (itself and its subsections). */
export function subtree(headings: HeadingInfo[], root: HeadingInfo): HeadingInfo[] {
  return headings.filter((h) => h.start >= root.start && h.end <= root.end);
}

// ------------------------------------------------------------- resolution

function listHeadings(headings: HeadingInfo[]): string {
  const shown = headings.slice(0, MAX_LISTED_HEADINGS).map((h) => `- ${h.slug} — "${h.text}" (h${h.level})`);
  const rest = headings.length - shown.length;
  if (rest > 0) shown.push(`... and ${rest} more`);
  return shown.join("\n");
}

function notFound(query: string, headings: HeadingInfo[]) {
  if (headings.length === 0) {
    return errors.sectionNotFound(`Section "${query}" not found: the converted document has no headings.`);
  }
  return errors.sectionNotFound(
    `Section "${query}" not found. Available headings (use the slug or the text in "section"):\n${listHeadings(headings)}`,
  );
}

function ambiguous(query: string, candidates: HeadingInfo[]) {
  return errors.sectionAmbiguous(
    `Section "${query}" is ambiguous: it matches ${candidates.length} headings. Use the exact slug of one of them in "section":\n${listHeadings(candidates)}`,
  );
}

/**
 * Finds the section requested in `section`.
 * Order: exact slug/id; exact text (ignoring accents/case); prefix; contains.
 * Prefix and contains only count when unambiguous. Throws a descriptive error if
 * there is no match or if it is ambiguous.
 */
export function resolveSection(headings: HeadingInfo[], query: string): HeadingInfo {
  const raw = query.trim().replace(/^#{1,6}\s+/, "").replace(/^#(?=\S)/, "");
  const q = foldText(raw);
  if (!q) throw notFound(query, headings);
  const qSlug = slugify(raw);

  // 1) exact slug or id.
  const byKey =
    headings.find((h) => h.slug === raw || h.id === raw) ?? headings.find((h) => h.slug === raw.toLowerCase());
  if (byKey) return byKey;

  // 2) exact text.
  const exact = headings.filter((h) => foldText(h.text) === q || (qSlug !== "" && h.slug === qSlug));
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) throw ambiguous(query, exact);

  // 3) prefix, 4) contains.
  const tests: Array<(h: HeadingInfo) => boolean> = [
    (h) => foldText(h.text).startsWith(q) || (qSlug !== "" && h.slug.startsWith(qSlug)),
    (h) => foldText(h.text).includes(q) || (qSlug !== "" && h.slug.includes(qSlug)),
  ];
  for (const test of tests) {
    const found = headings.filter(test);
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw ambiguous(query, found);
  }
  throw notFound(query, headings);
}

/**
 * Matches the URL fragment (`#x`) against the HTML id or the slug of a heading.
 * Strict (no prefix/contains) and silent: returns undefined if nothing matches.
 */
export function matchFragment(headings: HeadingInfo[], fragment: string): HeadingInfo | undefined {
  let frag = fragment.replace(/^#/, "");
  if (!frag || frag.startsWith(":~:")) return undefined;
  try {
    frag = decodeURIComponent(frag);
  } catch {
    // malformed percent-encoding: uses the raw value.
  }
  const lower = frag.toLowerCase();
  const slugged = slugify(frag);
  return (
    headings.find((h) => h.id === frag) ??
    headings.find((h) => h.slug === frag) ??
    headings.find((h) => h.id !== null && h.id.toLowerCase() === lower) ??
    headings.find((h) => h.slug === lower || (slugged !== "" && h.slug === slugged))
  );
}

// ------------------------------------------------------------------ outline

/** Notice of a truncated outline (goes at the end of the outline text). */
export function outlineTruncationNotice(shown: number, total: number): string {
  return `${OUTLINE_TRUNCATED.text} showing ${shown} of ${total} headings. Use section="<slug>" on a parent section, or increase max_chars, to see the rest]`;
}

/**
 * Hierarchical outline in Markdown (list nested by the level stack).
 *
 * `maxChars` limits the size of the returned text (default: no limit). If the full outline does not fit,
 * it shows only the first N items that fit (always whole lines, in document order) and ends with
 * `outlineTruncationNotice`. The result never exceeds `maxChars`: if not even the header and the notice fit,
 * it drops the introduction, then the title, and finally cuts the notice itself.
 */
export function renderOutline(
  headings: HeadingInfo[],
  totalChars: number,
  title?: string,
  maxChars: number = Number.POSITIVE_INFINITY,
): string {
  const safeTitle = title ? escapeTrailingHashes(escapeHeadingText(title.replace(/\s+/g, " ").trim())) : "";
  const head = safeTitle ? `# Outline: ${safeTitle}` : "# Outline";
  const intro =
    `Full document: ${totalChars} characters. ` +
    `Offsets are character positions in the full saved document (frontmatter included). ` +
    `To read a section, call again with section="<slug>".`;
  if (headings.length === 0) return `${head}\n\n${intro}\n\nNo headings found.\n`;

  const stack: number[] = [];
  const items = headings.map((h) => {
    while (stack.length > 0 && stack[stack.length - 1]! >= h.level) stack.pop();
    const indent = "  ".repeat(stack.length);
    stack.push(h.level);
    const label = h.text || "(no text)";
    return `${indent}- ${label} (h${h.level}) — slug: \`${h.slug}\` — offset ${h.start}–${h.end} (${h.chars} characters)`;
  });
  const full = `${head}\n\n${intro}\n\n${items.join("\n")}\n`;
  if (full.length <= maxChars) return full;

  // Does not fit: prefixes from the fullest to the leanest; for each one, the largest N of items that fits with the notice.
  const prefixes = [`${head}\n\n${intro}\n\n`, `${head}\n\n`, ""];
  for (const prefix of prefixes) {
    let best = -1;
    let itemsLen = 0; // size of items[0..n) joined by "\n"
    for (let n = 0; n < items.length; n++) {
      if (n > 0) itemsLen += items[n - 1]!.length + (n > 1 ? 1 : 0);
      const notice = outlineTruncationNotice(n, items.length);
      // prefix + items + "\n\n" (only if there are items) + notice + "\n"
      const len = prefix.length + (n > 0 ? itemsLen + 2 : 0) + notice.length + 1;
      if (len > maxChars) break; // the size only grows with n
      best = n;
    }
    if (best >= 0) {
      const shown = items.slice(0, best);
      return `${prefix}${best > 0 ? `${shown.join("\n")}\n\n` : ""}${outlineTruncationNotice(best, items.length)}\n`;
    }
  }
  return `${outlineTruncationNotice(0, items.length)}\n`.slice(0, Math.max(0, maxChars));
}
