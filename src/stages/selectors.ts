/**
 * Inclusion and exclusion CSS selectors (include_selector / exclude_selectors).
 *
 * Runs INSIDE the conversion worker, on the jsdom DOM:
 * - `exclude_selectors` removes everything that matches from the document, in any mode, before cleaning and extraction;
 * - `include_selector` replaces extraction: the content becomes the matching elements, in document
 *   order (without repeating those already inside another match), with no Readability and no chrome removal.
 *
 * Cost: each selector has at most MAX_SELECTOR_CHARS characters and there are at most MAX_EXCLUDE_SELECTORS; the DOM
 * has already passed the node/depth limits (guards.ts) and the whole task is under the worker timeout, which
 * discards (terminate) the worker if a pathological selector takes too long. None of this runs on the main thread.
 */
import { createHash } from "node:crypto";
import { Web2mdError } from "../errors.js";
import { sanitizeInline } from "../untrusted.js";

/** Maximum size of each selector (the tool schema applies the same limit). */
export const MAX_SELECTOR_CHARS = 500;
/** Maximum number of selectors in exclude_selectors. */
export const MAX_EXCLUDE_SELECTORS = 20;
/** How much of the selector appears in error messages. */
const SELECTOR_DISPLAY_CHARS = 120;

export interface SelectorOptions {
  includeSelector?: string;
  excludeSelectors?: string[];
}

const MEDIA_SELECTOR = "img, picture, video, audio, iframe, math";

function shown(selector: string): string {
  return JSON.stringify(sanitizeInline(selector, SELECTOR_DISPLAY_CHARS));
}

function invalidArgument(message: string): Web2mdError {
  return new Web2mdError("INVALID_ARGUMENT", message);
}

function validSelector(value: unknown, param: string): string {
  if (typeof value !== "string") throw invalidArgument(`${param} must be a string with a CSS selector.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidArgument(`${param} cannot be empty.`);
  if (trimmed.length > MAX_SELECTOR_CHARS) {
    throw invalidArgument(`${param} exceeds the limit of ${MAX_SELECTOR_CHARS} characters.`);
  }
  return trimmed;
}

/**
 * Validates (again, now inside the worker) the selectors received through the protocol: types, count and size.
 * Returns the normalized options (trimmed strings; empty lists become undefined).
 */
export function normalizeSelectorOptions(raw: { includeSelector?: unknown; excludeSelectors?: unknown }): SelectorOptions {
  const out: SelectorOptions = {};
  if (raw.includeSelector !== undefined) out.includeSelector = validSelector(raw.includeSelector, "include_selector");
  if (raw.excludeSelectors !== undefined) {
    if (!Array.isArray(raw.excludeSelectors)) {
      throw invalidArgument("exclude_selectors must be a list of CSS selectors.");
    }
    if (raw.excludeSelectors.length > MAX_EXCLUDE_SELECTORS) {
      throw invalidArgument(`exclude_selectors accepts at most ${MAX_EXCLUDE_SELECTORS} selectors.`);
    }
    const list = raw.excludeSelectors.map((s) => validSelector(s, "exclude_selectors"));
    if (list.length > 0) out.excludeSelectors = list;
  }
  return out;
}

export function hasSelectors(opts: SelectorOptions): boolean {
  return opts.includeSelector !== undefined || (opts.excludeSelectors?.length ?? 0) > 0;
}

/** querySelectorAll in which an invalid selector (or one jsdom does not support) becomes a clear Web2mdError. */
function queryAll(doc: Document, selector: string, param: string): Element[] {
  try {
    return Array.from(doc.querySelectorAll(selector));
  } catch (err) {
    // The DOMException comes from the jsdom realm: compare by name, not by instanceof.
    if (err && typeof err === "object" && (err as { name?: unknown }).name === "SyntaxError") {
      throw invalidArgument(
        `Invalid or unsupported CSS selector in ${param}: ${shown(selector)}. Fix the syntax (e.g. "main .content", "div#docs > article", ".banner, .feedback").`,
      );
    }
    throw err;
  }
}

function hasText(el: Element): boolean {
  return (el.textContent ?? "").trim().length > 0 || el.querySelector(MEDIA_SELECTOR) !== null;
}

/**
 * Removes from the document all elements that match any selector. `<html>`, `<head>` and `<body>` are never
 * removed (the document needs them); a selector that matches `<body>` or `<html>` empties the body.
 * If nothing is left in the body, throws the empty page error (EMPTY_CONTENT).
 */
export function applyExcludeSelectors(doc: Document, selectors: readonly string[] | undefined): void {
  if (!selectors || selectors.length === 0) return;
  const body = doc.body;
  // First validates and collects all of them (an invalid selector fails before any removal).
  const matches = selectors.map((s) => queryAll(doc, s, "exclude_selectors"));
  for (const list of matches) {
    for (const el of list) {
      if (el === doc.documentElement || el === body) {
        body?.replaceChildren();
        continue;
      }
      if (el === doc.head) continue;
      el.remove();
    }
  }
  if (!body || !hasText(body)) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      "The page became empty after applying exclude_selectors: the selectors removed all the content. Review the exclusion selectors.",
    );
  }
}

/**
 * Content of `include_selector`: a container (outside the document) with the matching elements, in document
 * order, without repeating descendants of another match. Only elements in `<body>` count; a match on `<body>` or
 * `<html>` returns the body itself. With no match, or a match without content, throws Web2mdError.
 */
export function selectIncluded(doc: Document, selector: string): Element {
  const body = doc.body;
  const all = queryAll(doc, selector, "include_selector");
  if (body && all.some((el) => el === body || el === doc.documentElement)) return body;
  const inBody = body ? all.filter((el) => body.contains(el)) : [];
  if (inBody.length === 0) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      `include_selector ${shown(selector)} did not match any element in the page body. Check the selector (classes and ids change between pages) or use mode="full" without include_selector.`,
    );
  }
  // querySelectorAll already returns document order; discard those inside an earlier match.
  const picked = new Set<Element>();
  const roots: Element[] = [];
  for (const el of inBody) {
    let ancestor = el.parentElement;
    let nested = false;
    while (ancestor) {
      if (picked.has(ancestor)) {
        nested = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    picked.add(el);
    if (!nested) roots.push(el);
  }
  const container = doc.createElement("div");
  for (const el of roots) container.appendChild(el);
  if (!hasText(container)) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      `include_selector ${shown(selector)} matched ${roots.length} element(s), but without text content (perhaps removed during cleaning: scripts, hidden elements, forms). Check the selector or use mode="full".`,
    );
  }
  return container;
}

/**
 * Short tag (8 hex digits of the SHA-256) that identifies the selector combination, for the saved file name.
 * Order and repetitions in exclude_selectors do not change the tag. Without selectors: undefined.
 */
export function selectorFileTag(includeSelector?: string, excludeSelectors?: readonly string[]): string | undefined {
  const include = includeSelector?.trim() || null;
  const exclude = [...new Set((excludeSelectors ?? []).map((s) => s.trim()).filter((s) => s !== ""))].sort();
  if (include === null && exclude.length === 0) return undefined;
  return createHash("sha256").update(JSON.stringify({ i: include, e: exclude })).digest("hex").slice(0, 8);
}
