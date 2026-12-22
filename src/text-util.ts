/**
 * Linear-time text utilities.
 *
 * Regexes with a quantifier and no start anchor (`X+` followed by `$`, optional whitespace
 * around `\n`, optional backslashes before `|`) are quadratic in V8:
 * each starting position re-explores the whole run.
 * Everything that processes text coming from the page uses these helpers instead of them.
 */

/** Same set as JavaScript's `\s` (spaces, line breaks, NBSP, BOM, etc.). */
export function isJsWhitespace(c: number): boolean {
  return (
    c === 32 ||
    (c >= 9 && c <= 13) ||
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/**
 * Limits each whitespace run to `max` characters (keeps the first half and the last half, so
 * line breaks at the ends survive). Runs this long do not exist in real content, and
 * Turndown has quadratic regexes over them (`[\t\r\n\s]+$` in post-processing).
 */
export function capWhitespaceRuns(s: string, max = 256): string {
  if (s.length <= max) return s;
  const half = max >> 1;
  const n = s.length;
  let parts: string[] | null = null;
  let last = 0;
  let i = 0;
  while (i < n) {
    if (!isJsWhitespace(s.charCodeAt(i))) {
      i++;
      continue;
    }
    const start = i;
    while (i < n && isJsWhitespace(s.charCodeAt(i))) i++;
    if (i - start > max) {
      (parts ??= []).push(s.slice(last, start + half), s.slice(i - half, i));
      last = i;
    }
  }
  return parts === null ? s : parts.join("") + s.slice(last);
}

/** Linear equivalent of `s.replace(/[<chars>]+$/, "")`. */
export function trimEndSet(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end--;
  return end === s.length ? s : s.slice(0, end);
}

/** Linear equivalent of `s.replace(/^[<chars>]+/, "")`. */
export function trimStartSet(s: string, chars: string): string {
  let start = 0;
  while (start < s.length && chars.includes(s[start]!)) start++;
  return start === 0 ? s : s.slice(start);
}

/** Removes `\n` from the start and the end (linear equivalent of `/^\n+/` and `/\n+$/`). */
export function trimNewlines(s: string): string {
  return trimStartSet(trimEndSet(s, "\n"), "\n");
}

/**
 * Linear equivalent of replacing `\s*\n\s*` (global) with `replacement`: each maximal
 * whitespace run that contains a line break becomes `replacement`.
 * `\r` also counts as a break (CommonMark treats it as a line ending).
 */
export function collapseLineBreaks(s: string, replacement = " "): string {
  if (!s.includes("\n") && !s.includes("\r")) return s;
  const parts: string[] = [];
  let last = 0;
  let i = 0;
  const n = s.length;
  while (i < n) {
    if (!isJsWhitespace(s.charCodeAt(i))) {
      i++;
      continue;
    }
    const runStart = i;
    let hasBreak = false;
    while (i < n && isJsWhitespace(s.charCodeAt(i))) {
      const c = s.charCodeAt(i);
      if (c === 10 || c === 13) hasBreak = true;
      i++;
    }
    if (hasBreak) {
      parts.push(s.slice(last, runStart), replacement);
      last = i;
    }
  }
  if (last === 0) return s;
  parts.push(s.slice(last));
  return parts.join("");
}

/**
 * Removes the ATX closing sequence (from `## Title ##` to `## Title`): trailing
 * hashes preceded by a space/tab (or the whole line made only of hashes). Linear.
 */
export function stripClosingHashes(s: string): string {
  let end = s.length;
  while (end > 0 && (s[end - 1] === " " || s[end - 1] === "\t")) end--;
  let h = end;
  while (h > 0 && s[h - 1] === "#") h--;
  if (h === end) return s; // no trailing hashes
  if (h === 0) {
    // only hashes (and spaces): in the original ATX this becomes empty text
    return "";
  }
  if (s[h - 1] !== " " && s[h - 1] !== "\t") return s; // `foo#` is not a closing sequence
  while (h > 0 && (s[h - 1] === " " || s[h - 1] === "\t")) h--;
  return s.slice(0, h);
}

/** Heading text without an ambiguous trailing `#`: ` ##` at the end would become an ATX closing sequence. */
export function escapeTrailingHashes(text: string): string {
  let h = text.length;
  while (h > 0 && text[h - 1] === "#") h--;
  if (h === text.length || h === 0 || text[h - 1] !== " ") return text;
  return `${text.slice(0, h)}\\${text.slice(h)}`;
}

/** Whitespace/control value: used to sanitize ids and values emitted in attributes/lines. */
// eslint-disable-next-line no-control-regex
const SPACE_OR_CONTROL_RE = /[\s\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]+/g;

/** Removes all whitespace and control characters (anchor ids, names). */
export function stripSpaceAndControls(s: string): string {
  return s.replace(SPACE_OR_CONTROL_RE, "");
}
