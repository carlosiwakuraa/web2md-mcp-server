import { errors } from "../errors.js";
import { escapeHeadingText } from "../rules/inline.js";
import { escapeTrailingHashes, stripClosingHashes, trimEndSet } from "../text-util.js";
import type { Frontmatter, LinkRecord, PageSlice } from "../types.js";
import { safeLinkHref } from "../url-safety.js";
import { CONTENT_TRUNCATED } from "../markers.js";
import { SAVED_FILE_NOTICE } from "../untrusted.js";

// ------------------------------------------------------------------ utilities

/** Whitespace removed from the end of lines (`\u00a0` is NBSP). */
const LINE_TRAILING_WS = " \t\f\v\u00a0";

const FENCE_RE = /^\s*(`{3,}|~{3,})(.*)$/;

/**
 * State of a code fence (``` or ~~~) while we walk through the lines.
 * Returns the new state after consuming `line`.
 */
export interface FenceState {
  char: string;
  len: number;
}

export function nextFenceState(line: string, state: FenceState | null): FenceState | null {
  const m = FENCE_RE.exec(line);
  if (!state) {
    if (!m) return null;
    const marker = m[1]!;
    // A backtick fence cannot have a backtick in the info string (otherwise it is inline code).
    if (marker[0] === "`" && m[2]!.includes("`")) return null;
    return { char: marker[0]!, len: marker.length };
  }
  // Closing: same kind, length >=, and nothing but whitespace after it.
  if (m && m[1]![0] === state.char && m[1]!.length >= state.len && m[2]!.trim() === "") {
    return null;
  }
  return state;
}

function collapseWs(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

// ----------------------------------------------------------------- postProcess

/**
 * Collapses more than two consecutive blank lines into two, removes whitespace at the
 * end of lines and ensures a single final `\n`. Nothing changes inside fenced blocks.
 * The `\` of a `<br>` is not whitespace and stays.
 */
export function postProcess(md: string): string {
  const lines = md.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let fence: FenceState | null = null;
  let blanks = 0;

  for (const raw of lines) {
    if (fence) {
      out.push(raw);
      fence = nextFenceState(raw, fence);
      continue;
    }
    const line = trimEndSet(raw, LINE_TRAILING_WS);
    if (line === "") {
      blanks++;
      if (blanks <= 2) out.push("");
      continue;
    }
    blanks = 0;
    out.push(line);
    fence = nextFenceState(line, null);
  }

  // Removes blanks at the start and end of the document (outside a fence, since the
  // last element may be the last line of a code block).
  let start = 0;
  while (start < out.length && out[start] === "") start++;
  let end = out.length;
  while (end > start && out[end - 1] === "") end--;
  if (start >= end) return "";
  return out.slice(start, end).join("\n") + "\n";
}

// -------------------------------------------------------------- ensureSingleH1

/** ATX H1 line, optionally preceded by `<a id="..."></a>` anchors on the same line. */
const H1_RE = /^( {0,3}(?:<a\s[^>]*><\/a>\s*)*)#(?=[ \t]|$)/;

/** Text of the first ATX H1 of the document (fence-aware) or undefined. */
export function firstH1(md: string): string | undefined {
  let fence: FenceState | null = null;
  for (const line of md.split("\n")) {
    if (fence) {
      fence = nextFenceState(line, fence);
      continue;
    }
    fence = nextFenceState(line, null);
    if (fence) continue;
    const m = H1_RE.exec(line);
    if (m) {
      const text = stripClosingHashes(line.slice(m[0].length)).trim();
      return text || undefined;
    }
  }
  return undefined;
}

/**
 * Keeps the first H1 and demotes the following ones to `##`. With no H1 at all, inserts
 * `# fallbackTitle` at the top (if there is a title). Nothing is moved.
 */
export function ensureSingleH1(md: string, fallbackTitle: string | undefined): string {
  const lines = md.split("\n");
  let fence: FenceState | null = null;
  let seen = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      fence = nextFenceState(line, fence);
      continue;
    }
    fence = nextFenceState(line, null);
    if (fence) continue;
    const m = H1_RE.exec(line);
    if (!m) continue;
    if (!seen) {
      seen = true;
    } else {
      lines[i] = m[1] + "##" + line.slice(m[0].length);
    }
  }

  const result = lines.join("\n");
  if (seen) return result;

  // The title comes from the page: line breaks become spaces and Markdown syntax is neutralized.
  const title = fallbackTitle ? escapeTrailingHashes(escapeHeadingText(collapseWs(fallbackTitle))) : "";
  if (!title) return result;
  const rest = result.replace(/^\n+/, "");
  return rest ? `# ${title}\n\n${rest}` : `# ${title}\n`;
}

// ---------------------------------------------------------------- collectLinks

/**
 * Collects `<a href>` from the node: absolute URLs (via `resolve`), without empty hrefs or
 * bare fragments (`#x`), without anchors that have no text, deduplicated by (href, text).
 * Only schemes in the allowlist (http, https, mailto, tel) survive; the check is
 * done on the already resolved URL, normalized by the WHATWG parser (tabs/controls
 * removed), so `java&#9;script:` and the like are discarded.
 */
export function collectLinks(root: Element, resolve: (raw: string) => string): LinkRecord[] {
  const seen = new Set<string>();
  const links: LinkRecord[] = [];

  for (const a of Array.from(root.querySelectorAll("a[href]"))) {
    const raw = (a.getAttribute("href") ?? "").trim();
    if (!raw || raw.startsWith("#")) continue;

    let text = collapseWs(a.textContent ?? "");
    if (!text) {
      const img = a.querySelector("img[alt]");
      text = collapseWs(img?.getAttribute("alt") ?? "");
    }
    if (!text) continue;

    const href = safeLinkHref(resolve(raw));
    if (!href || href.startsWith("#")) continue;
    const key = `${href}\u0000${text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text, href });
  }
  return links;
}

// --------------------------------------------------------- renderLinksSection

function escapeLinkText(text: string): string {
  return text.replace(/([\\[\]])/g, "\\$1");
}

/** Unbalanced parentheses break the `(...)` destination; in that case, they are encoded. */
function safeDestination(href: string): string {
  let depth = 0;
  let balanced = true;
  for (const ch of href) {
    if (ch === "(") depth++;
    else if (ch === ")" && --depth < 0) {
      balanced = false;
      break;
    }
  }
  if (balanced && depth === 0) return href.replace(/\s/g, "%20");
  return href.replace(/\s/g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
}

/** `## Page links` section with a `- [Text](url)` list. Empty if there are no links. */
export function renderLinksSection(links: LinkRecord[]): string {
  if (links.length === 0) return "";
  const items = links.map((l) => `- [${escapeLinkText(l.text)}](${safeDestination(l.href)})`);
  return `## Page links\n\n${items.join("\n")}\n`;
}

// ------------------------------------------------------------- renderDocument

// All the regexes below are anchored and deterministic (no ambiguous nested
// quantifiers), hence linear even on pathological input.
const YAML_BASED_INT_RE = /^[-+]?(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+)$/;
const YAML_INF_NAN_RE = /^[-+]?\.(?:inf|nan)$/i;
/** YAML 1.1 sexagesimal: `1:30`, `190:20:30.15`. */
const YAML_SEXAGESIMAL_RE = /^[-+]?\d[\d_]*(?::[0-5]?\d)+(?:\.[\d_]*)?$/;
/** Integers/floats (YAML 1.1 with `_` and `,`, and 1.2 core): `12`, `1_000`, `1,000`, `.5`, `1.`, `1e3`. */
const YAML_NUMBER_RE = /^[-+]?(?:\d[\d_,]*)?(?:\.[\d_.]*)?(?:[eE][-+]?\d+)?$/;
const YAML_DATE_RE = /^\d{4}-\d{1,2}-\d{1,2}$/;
const YAML_TIMESTAMP_RE =
  /^\d{4}-\d{1,2}-\d{1,2}(?:[Tt]|[ \t]+)\d{1,2}:\d{2}:\d{2}(?:\.\d*)?(?:[ \t]*(?:Z|[-+]\d{1,2}(?::\d{2})?))?$/;
const YAML_WORD_RE = /^(?:true|false|yes|no|on|off|null|~|y|n|=|<<)$/i;
// eslint-disable-next-line no-control-regex
const YAML_UNSAFE_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/;
/** Lone surrogate (high without a low after it, or low without a high before it), in UTF-16 units. */
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

function looksLikeYamlNumber(v: string): boolean {
  if (YAML_BASED_INT_RE.test(v) || YAML_INF_NAN_RE.test(v) || YAML_SEXAGESIMAL_RE.test(v)) return true;
  // YAML_NUMBER_RE accepts an empty string/just "e5": require a leading digit or dot.
  const first = v[0] === "-" || v[0] === "+" ? v[1] : v[0];
  if (first === undefined || !(first === "." || (first >= "0" && first <= "9"))) return false;
  return YAML_NUMBER_RE.test(v);
}

/** JSON.stringify (JSON is valid YAML) + escaping of the C1/DEL/NEL/U+2028-9/BOM that JSON leaves literal. */
function yamlQuote(v: string): string {
  return JSON.stringify(v).replace(
    // eslint-disable-next-line no-control-regex
    /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/**
 * YAML value: plain scalar when safe, otherwise a double-quoted string.
 * Quotes everything a YAML 1.1/1.2 parser would read as another type (bool, null, decimal/
 * octal/hex/binary/sexagesimal int, float, `.inf`/`.nan`, date, `=`, `<<`).
 */
export function yamlValue(v: string): string {
  const needsQuotes =
    v === "" ||
    /[\r\n\t"']/.test(v) ||
    /^\s|\s$/.test(v) ||
    /:(\s|$)/.test(v) ||
    /\s#/.test(v) ||
    /^[-?:,[\]{}#&*!|>%@`]/.test(v) ||
    YAML_WORD_RE.test(v) ||
    YAML_UNSAFE_CHARS_RE.test(v) ||
    LONE_SURROGATE_RE.test(v) ||
    YAML_DATE_RE.test(v) ||
    YAML_TIMESTAMP_RE.test(v) ||
    looksLikeYamlNumber(v);
  return needsQuotes ? yamlQuote(v) : v;
}

/**
 * `fetched_at` is generated by us (`formatLocalIso`) and is deliberately a YAML timestamp:
 * it alone escapes the quoting that `yamlValue` applies to dates/timestamps.
 */
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})$/;

/** YAML frontmatter (`---`) in the order of the spec template + blank line + body. */
export function renderDocument(fm: Frontmatter, body: string): string {
  const fields: Array<[string, string | undefined]> = [
    ["url", fm.url],
    ["requested_url", fm.requested_url],
    ["canonical", fm.canonical],
    ["title", fm.title],
    ["description", fm.description],
    ["lang", fm.lang],
    ["fetched_at", fm.fetched_at],
    ["source", fm.source],
    ["mode", fm.mode],
    ["section", fm.section],
    ["section_slug", fm.section_slug],
  ];
  const lines = fields
    .filter((f): f is [string, string] => f[1] !== undefined && f[1] !== "")
    .map(([k, v]) => `${k}: ${k === "fetched_at" && ISO_TIMESTAMP_RE.test(v) ? v : yamlValue(v)}`);
  return `---\n${lines.join("\n")}\n---\n\n${SAVED_FILE_NOTICE}\n\n${body}`;
}

// ------------------------------------------------------------------- paginate

/** Final fraction of the excerpt in which we look for a paragraph/line boundary to cut at. */
const CUT_WINDOW = 0.15;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Chooses the (exclusive) cut point in (start, hardEnd]. */
function chooseCut(doc: string, start: number, hardEnd: number, maxChars: number): number {
  const windowStart = Math.max(start + 1, hardEnd - Math.floor(maxChars * CUT_WINDOW));
  // Prefers the last paragraph boundary; then the last line boundary.
  const para = doc.lastIndexOf("\n\n", hardEnd - 2);
  if (para !== -1 && para + 2 >= windowStart && para + 2 > start) return para + 2;
  const nl = doc.lastIndexOf("\n", hardEnd - 1);
  if (nl !== -1 && nl + 1 >= windowStart && nl + 1 > start) return nl + 1;
  // Hard cut; does not split a UTF-16 surrogate pair.
  if (hardEnd - 1 > start && isHighSurrogate(doc.charCodeAt(hardEnd - 1))) return hardEnd - 1;
  return hardEnd;
}

/** Continuation marker appended to the truncated response (stays OUTSIDE the untrusted content envelope). */
export function truncationMarker(startIndex: number, cut: number, total: number): string {
  return `\n\n---\n${CONTENT_TRUNCATED.text} showing characters ${startIndex}–${cut} of ${total}. To continue, call again with start_index=${cut}]\n`;
}

/**
 * Slices `[startIndex, startIndex + maxChars)` of the full document
 * (frontmatter + body), cutting at a paragraph/line boundary when possible.
 * `next_start_index` is the actual cut position. If truncated, appends the
 * continuation marker. The frontmatter only appears on the first page because it is
 * the whole document that is sliced.
 */
export function paginate(doc: string, startIndex: number, maxChars: number): PageSlice {
  const total = doc.length;
  if (!Number.isInteger(startIndex) || startIndex < 0) {
    throw errors.invalidArgument(`Invalid start_index: ${startIndex}. Use an integer greater than or equal to 0.`);
  }
  if (!Number.isInteger(maxChars) || maxChars < 1) {
    throw errors.invalidArgument(`Invalid max_chars: ${maxChars}. Use an integer greater than or equal to 1.`);
  }
  if (total === 0) return { text: "", total_chars: 0, next_start_index: null };
  if (startIndex >= total) {
    throw errors.invalidArgument(
      `start_index=${startIndex} is past the end of the content: the document has ${total} characters in total. Use a start_index between 0 and ${total - 1}.`,
    );
  }

  const hardEnd = startIndex + maxChars;
  if (hardEnd >= total) {
    return { text: doc.slice(startIndex), total_chars: total, next_start_index: null };
  }

  const cut = chooseCut(doc, startIndex, hardEnd, maxChars);
  const chunk = doc.slice(startIndex, cut).trimEnd();
  return { text: chunk + truncationMarker(startIndex, cut, total), total_chars: total, next_start_index: cut };
}
