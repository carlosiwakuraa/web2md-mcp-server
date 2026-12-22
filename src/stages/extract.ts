import { JSDOM, VirtualConsole } from "jsdom";
import { Readability } from "@mozilla/readability";
import { errors } from "../errors.js";
import { JS_MIN_SCRIPTS, JS_MIN_TEXT_CHARS } from "../constants.js";
import type { ExtractResult, Mode, PageMeta } from "../types.js";

/** Below this, <main>/<article> is considered "little text" and the chain continues. */
const MIN_CANDIDATE_CHARS = 100;

/**
 * Minimum fraction of the body's running text (outside links) that Readability must retain to
 * be accepted; below that the extraction is considered lossy and the body is used.
 */
const MIN_READABILITY_RETENTION = 0.9;

/** Content notices: never removed by removeChrome (the conversion turns them into `> [!NOTE]`). */
const NOTICE_SELECTOR = [
  "aside.note",
  "aside.callout",
  "aside.admonition",
  "aside.tip",
  "aside.warning",
  "aside.caution",
  "aside.important",
  "aside.danger",
  "aside[role='note']",
  ".admonition",
  ".callout",
  "[role='note']",
].join(",");

// ------------------------------------------------------------------ parse

/** Parses HTML with jsdom WITHOUT running scripts or loading resources. */
export function parseHtml(html: string, url: string): Document {
  // VirtualConsole without sendTo: silences CSS errors etc. (stdout/stderr belong to the MCP protocol).
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html, { url, contentType: "text/html", virtualConsole });
  return dom.window.document;
}

// ------------------------------------------------------------------- meta

function attr(doc: Document, selector: string, name: string): string | undefined {
  const v = doc.querySelector(selector)?.getAttribute(name)?.replace(/\s+/g, " ").trim();
  return v ? v : undefined;
}

function resolveOrUndefined(raw: string | undefined, base: string): string | undefined {
  if (!raw) return undefined;
  try {
    return new URL(raw, base).href;
  } catch {
    return undefined;
  }
}

/** Reads title/description/lang/canonical/<base href>. Call BEFORE cleanDom. */
export function extractMeta(doc: Document, finalUrl: string): PageMeta {
  const titleText = doc.querySelector("head > title, title")?.textContent?.replace(/\s+/g, " ").trim();
  const title = titleText || attr(doc, 'meta[property="og:title" i]', "content");

  const description =
    attr(doc, 'meta[name="description" i]', "content") ??
    attr(doc, 'meta[property="og:description" i]', "content");

  const lang = doc.documentElement?.getAttribute("lang")?.trim() || undefined;

  const canonical = resolveOrUndefined(attr(doc, 'link[rel~="canonical" i]', "href"), finalUrl);
  const baseUrl = resolveOrUndefined(attr(doc, "base[href]", "href"), finalUrl) ?? finalUrl;

  const meta: PageMeta = { url: finalUrl, baseUrl };
  if (canonical) meta.canonical = canonical;
  if (title) meta.title = title;
  if (description) meta.description = description;
  if (lang) meta.lang = lang;
  return meta;
}

// -------------------------------------------------------------- utilities

function textLength(el: Element): number {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

const MEDIA_SELECTOR = "img, picture, video, audio, iframe, math";

/** Counts the document's `<script>` elements. Call BEFORE cleanDom (which removes them). */
export function countScripts(doc: Document): number {
  return doc.querySelectorAll("script").length;
}

/** Candidate with the most text among those matching `selector` inside `doc`. */
function largest(doc: Document, selector: string): Element | null {
  let best: Element | null = null;
  let bestLen = -1;
  for (const el of Array.from(doc.querySelectorAll(selector))) {
    const len = textLength(el);
    if (len > bestLen) {
      best = el;
      bestLen = len;
    }
  }
  return best;
}

/**
 * Removes nav/header/footer/aside from inside `root`, preserving:
 *  - content notices (NOTICE_SELECTOR) and whatever is inside them;
 *  - elements inside blockquote/figure/table (they are not page chrome);
 *  - a `header` with a heading (h1–h6) inside article/section (the article's header).
 */
function removeChrome(root: Element): void {
  for (const el of Array.from(root.querySelectorAll("nav, header, footer, aside"))) {
    if (!root.contains(el)) continue; // removed along with an ancestor
    if (el.closest(NOTICE_SELECTOR)) continue;
    const inner = el.parentElement?.closest("blockquote, figure, table");
    if (inner && root.contains(inner)) continue;
    if (el.tagName === "HEADER" && el.querySelector("h1, h2, h3, h4, h5, h6") && !el.querySelector("nav")) {
      const scope = el.parentElement?.closest("article, section");
      if (scope && root.contains(scope)) continue;
      if (root.tagName === "ARTICLE") continue;
    }
    el.remove();
  }
}

/** Text outside links: what is left of the body once navigation (link lists, menus) is taken out. */
function proseLength(el: Element): number {
  let len = textLength(el);
  for (const a of Array.from(el.querySelectorAll("a"))) len -= textLength(a);
  return len;
}

function tryReadability(doc: Document): Element | null {
  try {
    const clone = doc.cloneNode(true) as Document;
    const parsed = new Readability(clone, { keepClasses: true, charThreshold: MIN_CANDIDATE_CHARS }).parse();
    if (!parsed?.content) return null;
    const container = doc.createElement("div");
    container.innerHTML = parsed.content;
    return textLength(container) > 0 ? container : null;
  } catch {
    return null;
  }
}

// ----------------------------------------------------------------- extract

/** Step 4. mode=full returns <body>; mode=article uses main > article > [role=main] > Readability. */
export function extractMain(doc: Document, mode: Mode): ExtractResult {
  if (mode === "full") return { root: doc.body, strategy: "body" };

  const chain = [
    { selector: "main", strategy: "main" },
    { selector: "article", strategy: "article" },
    { selector: "[role='main']", strategy: "role-main" },
  ] as const;

  let weak: { el: Element; strategy: (typeof chain)[number]["strategy"] } | null = null;
  for (const { selector, strategy } of chain) {
    const el = largest(doc, selector);
    if (!el) continue;
    removeChrome(el);
    const len = textLength(el);
    if (len >= MIN_CANDIDATE_CHARS) return { root: el, strategy };
    if (!weak || len > textLength(weak.el)) weak = { el, strategy };
  }

  const weakLen = weak ? textLength(weak.el) : 0;

  const readable = tryReadability(doc);
  if (readable) {
    removeChrome(readable);
    const len = textLength(readable);
    if (len >= MIN_CANDIDATE_CHARS && len > weakLen) {
      // Readability may discard entire sections of long documents. If it retained little
      // of the body's running text, losing content is worse than keeping some chrome: fall back to the body.
      removeChrome(doc.body);
      const bodyProse = proseLength(doc.body);
      if (proseLength(readable) >= bodyProse * MIN_READABILITY_RETENTION) {
        return { root: readable, strategy: "readability" };
      }
    }
  }

  // Readability failed (or did not improve): the better of the weak candidate and the body.
  if (weak) {
    removeChrome(doc.body);
    // A short semantic landmark still beats the body if it carries a relevant part of the text.
    if (textLength(doc.body) > weakLen && weakLen * 4 < textLength(doc.body)) return { root: doc.body, strategy: "body" };
    return { root: weak.el, strategy: weak.strategy };
  }
  removeChrome(doc.body);
  return { root: doc.body, strategy: "body" };
}

// ------------------------------------------------------------------ assert

/**
 * Throws Web2mdError EMPTY_CONTENT or JS_REQUIRED when the content is unusable.
 *
 * `scriptCount`: number of `<script>` elements in the ORIGINAL document (use `countScripts(doc)` before
 * `cleanDom`). If omitted, counts the `<script>` elements still present in `doc`.
 */
export function assertUsableContent(
  doc: Document,
  root: Element,
  mode: Mode,
  url: string,
  scriptCount?: number,
): void {
  const rootLen = textLength(root);
  const hasMedia = root.querySelector(MEDIA_SELECTOR) !== null;
  if (rootLen >= JS_MIN_TEXT_CHARS) return;

  // mode=article with a tiny extraction, but the whole body has much more text:
  // the problem is the extraction, not JS — suggest mode="full".
  if (mode === "article" && root !== doc.body) {
    const bodyLen = doc.body ? textLength(doc.body) : 0;
    if (bodyLen >= JS_MIN_TEXT_CHARS && bodyLen >= rootLen * 3) throw errors.emptyContent("article");
  }

  const scripts = scriptCount ?? countScripts(doc);
  if (scripts >= JS_MIN_SCRIPTS) throw errors.jsRequired(url);

  if (rootLen === 0 && !hasMedia) throw errors.emptyContent(mode);
}
