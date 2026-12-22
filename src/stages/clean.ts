/**
 * Step 3 — DOM cleanup (mutates the document).
 *
 * Decisions:
 * - `script[type^="math/"]` (MathJax v2: `math/tex`, `math/mml`) is NOT removed, since it carries
 *   the original TeX that the math rule uses.
 * - `svg` is always removed (spec). `math` is preserved.
 * - `hidden` / `aria-hidden="true"` are removed, EXCEPT math elements
 *   (KaTeX `.katex*`, MathJax `.MathJax*`/`mjx-container`, `<math>`, `<annotation>`), their
 *   descendants and their ancestors (KaTeX's `.katex-html` has aria-hidden but stays; the
 *   converter decides what to use — normally the TeX annotation in `.katex-mathml`).
 * - `<form>` is removed, except when it wraps the page content (ASP.NET WebForms: a single
 *   <form> around the body): in that case it is "unwrapped" (children move up, the form goes away).
 * - Ad `iframe`s are removed; content iframes (YouTube, Vimeo, player, embed…) stay.
 * - Tab groups (Docusaurus, VitePress, MkDocs Material, ARIA) are rewritten BEFORE the removal of
 *   `hidden`/`button`, otherwise the inactive tabs disappear (see stages/tabs.ts).
 * - The VitePress language label (`div.language-x > span.lang`) is removed: it is not code.
 */
import { normalizeTabs } from "./tabs.js";

const MATH_SELECTOR = [
  "math",
  "annotation",
  "annotation-xml",
  ".katex",
  ".katex-display",
  ".katex-mathml",
  ".katex-html",
  "mjx-container",
  "mjx-assistive-mml",
  '[class*="MathJax"]',
  '[id^="MathJax"]',
  ".mwe-math-element",
  '[data-mathml]',
  'script[type^="math/"]',
].join(",");

/** Fragments that identify an ad network in any position. */
const AD_SUBSTRINGS = [
  "doubleclick",
  "googlesyndication",
  "adsystem",
  "adservice",
  "adsbygoogle",
  "sponsor",
];

/** Tokens (separated by non-alphanumerics) that indicate an ad. */
const AD_TOKENS = new Set([
  "ad",
  "ads",
  "adv",
  "advert",
  "adverts",
  "advertisement",
  "advertisements",
  "advertising",
  "adframe",
  "adslot",
  "adunit",
  "adbanner",
]);

/** Content iframes — preserved even if some token looks like an ad. */
const CONTENT_IFRAME =
  /youtube|youtu\.be|vimeo|dailymotion|twitch|spotify|soundcloud|codepen|codesandbox|player|embed|video/i;

function textLength(el: Element): number {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim().length;
}

function hasAdToken(value: string): boolean {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((t) => AD_TOKENS.has(t));
}

function isAdIframe(el: Element): boolean {
  const src = el.getAttribute("src") ?? el.getAttribute("data-src") ?? "";
  const id = el.getAttribute("id") ?? "";
  const cls = el.getAttribute("class") ?? "";
  const all = `${src} ${id} ${cls}`.toLowerCase();
  if (AD_SUBSTRINGS.some((s) => all.includes(s))) return true;
  // a content iframe (player/embed) beats generic tokens such as "ad"
  if (CONTENT_IFRAME.test(src)) return false;
  return hasAdToken(src) || hasAdToken(id) || hasAdToken(cls);
}

function isMathProtected(el: Element): boolean {
  return el.matches(MATH_SELECTOR) || el.closest(MATH_SELECTOR) !== null || el.querySelector(MATH_SELECTOR) !== null;
}

function unwrap(el: Element): void {
  const parent = el.parentNode;
  if (!parent) return;
  while (el.firstChild) parent.insertBefore(el.firstChild, el);
  parent.removeChild(el);
}

/** Step 3: removes script/style/noscript/svg/form/button/ad iframes/hidden/aria-hidden. Mutates the document. */
export function cleanDom(doc: Document): void {
  normalizeTabs(doc);

  // VitePress language label, loose next to the <pre>
  for (const el of Array.from(doc.querySelectorAll('div[class*="language-"] > span.lang'))) el.remove();

  // script (except MathJax v2), style, noscript, svg, button
  for (const el of Array.from(doc.querySelectorAll("script, style, noscript, svg, button"))) {
    if (el.tagName.toLowerCase() === "script" && /^math\//i.test(el.getAttribute("type") ?? "")) continue;
    el.remove();
  }

  // hidden form fields (e.g. __VIEWSTATE) — no text, just noise
  for (const el of Array.from(doc.querySelectorAll('input[type="hidden" i]'))) el.remove();

  // ad iframes
  for (const el of Array.from(doc.querySelectorAll("iframe"))) {
    if (isAdIframe(el)) el.remove();
  }

  // hidden / aria-hidden (preserving math)
  for (const el of Array.from(doc.querySelectorAll('[hidden], [aria-hidden="true" i]'))) {
    if (!doc.contains(el)) continue; // already removed along with an ancestor
    const tag = el.tagName.toLowerCase();
    if (tag === "html" || tag === "body") continue;
    if (isMathProtected(el)) continue;
    el.remove();
  }

  // form: remove, unless it wraps the page content (then unwrap)
  const bodyLen = doc.body ? textLength(doc.body) : 0;
  for (const form of Array.from(doc.querySelectorAll("form"))) {
    if (!doc.contains(form)) continue;
    const wrapsPage =
      form.querySelector("main, article, [role='main']") !== null ||
      (bodyLen > 0 && textLength(form) >= 500 && textLength(form) >= bodyLen * 0.5);
    if (wrapsPage) unwrap(form);
    else form.remove();
  }
}
