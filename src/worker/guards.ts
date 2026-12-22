import {
  MAX_DOM_DEPTH,
  MAX_DOM_NODES,
  MAX_HTML_BYTES_ENV,
  MAX_HTML_BYTES_FOR_CONVERSION,
  PRESCAN_DEPTH_FACTOR,
} from "../constants.js";
import { effectiveEnv } from "../env.js";
import { conversionErrors } from "./conversion-errors.js";

export interface ConversionLimits {
  maxHtmlBytes: number;
  maxNodes: number;
  maxDepth: number;
}

/** Effective limits: defaults from the constants, WEB2MD_MAX_HTML_BYTES (read on every call) and `overrides` (tests). */
export function resolveLimits(overrides: Partial<ConversionLimits> = {}): ConversionLimits {
  const raw = effectiveEnv(process.env[MAX_HTML_BYTES_ENV]);
  const parsed = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const fromEnv = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : MAX_HTML_BYTES_FOR_CONVERSION;
  return {
    maxHtmlBytes: overrides.maxHtmlBytes ?? fromEnv,
    maxNodes: overrides.maxNodes ?? MAX_DOM_NODES,
    maxDepth: overrides.maxDepth ?? MAX_DOM_DEPTH,
  };
}

// Elements that do not open a nesting level (void) or that the parser closes by itself: they do not count towards
// the depth of the pre-check (avoids false positives in HTML without </p>, </li>, </td>...).
const NO_DEPTH = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
  "param", "keygen", "basefont", "bgsound", "frame",
  "p", "li", "dt", "dd", "tr", "td", "th", "thead", "tbody", "tfoot", "colgroup", "caption",
  "option", "optgroup", "rt", "rp", "html", "head", "body",
]);

// "Raw text" content: what is inside is not markup (only OUTSIDE <svg>/<math>; see prescanHtml).
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "plaintext"]);

// Foreign content roots: inside them <title>, <style> and <script> are parsed as ordinary markup.
const FOREIGN_ROOTS = new Set(["svg", "math"]);

// Opening tag that looks like an element inside a stretch skipped as raw text.
const RAW_TAG_LIKE = /<[a-zA-Z]/g;

/**
 * Slack factor for the "tags" found inside raw text (e.g. HTML in <script> strings): they count towards the
 * element limit with reduced weight so as not to reject legitimate pages, but they prevent a stretch that the
 * pre-scan judged to be raw text (and that the parser treats as markup) from hiding an unlimited volume of elements.
 */
const RAW_TAG_WEIGHT = 0.5;

const TAG_SOURCE = "<(!--|/?([a-zA-Z][^\\s/>]*))";

function countRawTags(html: string, from: number, to: number): number {
  const re = new RegExp(RAW_TAG_LIKE.source, "g");
  re.lastIndex = from;
  let n = 0;
  while (re.exec(html) !== null && re.lastIndex <= to) n++;
  return n;
}

/**
 * CHEAP pre-check (a linear regex scan, no parse): rejects HTML with too many elements or
 * absurd nesting before handing it to jsdom. The depth here is approximate, so the cutoff only
 * applies above maxDepth x PRESCAN_DEPTH_FACTOR; the exact cutoff is done after the parse (assertDomWithinLimits).
 *
 * It always errs on the side of OVERCOUNTING: inside <svg>/<math> nothing is skipped as raw text (there <title>,
 * <style> and <script> contain real markup), a raw text element without a closing tag does not end the scan and
 * the tags inside skipped stretches still count (with reduced weight) towards the element limit.
 */
export function prescanHtml(html: string, limits: Pick<ConversionLimits, "maxNodes" | "maxDepth">): void {
  const depthCap = limits.maxDepth * PRESCAN_DEPTH_FACTOR;
  const re = new RegExp(TAG_SOURCE, "g");
  let elements = 0;
  let rawTags = 0;
  let depth = 0;
  let foreign = 0;
  const tooMany = () => elements + rawTags * RAW_TAG_WEIGHT > limits.maxNodes;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1] === "!--") {
      const end = html.indexOf("-->", m.index + 4);
      if (end === -1) break; // the rest is a comment for the parser too
      re.lastIndex = end + 3;
      continue;
    }
    const closing = m[1]!.charCodeAt(0) === 47; // "/"
    const name = m[2]!.toLowerCase();
    if (closing) {
      if (FOREIGN_ROOTS.has(name) && foreign > 0) foreign--;
      if (!NO_DEPTH.has(name) && depth > 0) depth--;
      continue;
    }
    ++elements;
    if (tooMany()) throw conversionErrors.tooManyNodes(limits.maxNodes);
    if (FOREIGN_ROOTS.has(name)) foreign++;
    if (RAW_TEXT.has(name) && foreign === 0) {
      const close = new RegExp(`</${name}[\\s/>]`, "ig");
      close.lastIndex = re.lastIndex;
      const c = close.exec(html);
      // No closing tag: keep scanning normally (overcounts, never undercounts).
      if (!c) continue;
      rawTags += countRawTags(html, re.lastIndex, c.index);
      if (tooMany()) throw conversionErrors.tooManyNodes(limits.maxNodes);
      re.lastIndex = c.index; // the closing tag is processed normally
      continue;
    }
    if (!NO_DEPTH.has(name) && ++depth > depthCap) throw conversionErrors.tooDeep(limits.maxDepth);
  }
}

/** Size check (cheap) + pre-scan. Runs on the main thread, before enqueueing the conversion. */
export function assertHtmlWithinLimits(html: string, limits: ConversionLimits): void {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > limits.maxHtmlBytes) {
    throw conversionErrors.htmlTooLarge(bytes, limits.maxHtmlBytes, MAX_HTML_BYTES_ENV);
  }
  prescanHtml(html, limits);
}

/** Exact post-parse check: element count and depth, by iterative traversal (no recursion). */
export function assertDomWithinLimits(doc: Document, limits: Pick<ConversionLimits, "maxNodes" | "maxDepth">): void {
  const root = doc.documentElement;
  if (!root) return;
  let nodes = 0;
  let depth = 1;
  let node: Node = root;
  for (;;) {
    if (node.nodeType === 1 && ++nodes > limits.maxNodes) throw conversionErrors.tooManyNodes(limits.maxNodes);
    if (depth > limits.maxDepth) throw conversionErrors.tooDeep(limits.maxDepth);
    if (node.firstChild) {
      node = node.firstChild;
      depth++;
      continue;
    }
    for (;;) {
      if (node === root) return;
      if (node.nextSibling) {
        node = node.nextSibling;
        break;
      }
      node = node.parentNode as Node;
      depth--;
    }
  }
}
