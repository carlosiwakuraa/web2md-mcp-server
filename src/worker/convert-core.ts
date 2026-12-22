/**
 * CPU-bound part of the conversion (jsdom parse + Readability + clean + convert + postprocess + parseHeadings).
 * Runs inside the worker (convert-worker.ts); `convertHtml` is also used directly (synchronously) by the golden tests.
 */
import { cleanDom } from "../stages/clean.js";
import { convertToMarkdown } from "../stages/convert.js";
import { assertUsableContent, countScripts, extractMain, extractMeta, parseHtml } from "../stages/extract.js";
import { parseHeadings } from "../stages/outline.js";
import { applyExcludeSelectors, normalizeSelectorOptions, selectIncluded } from "../stages/selectors.js";
import { collectLinks, ensureSingleH1, postProcess, renderLinksSection } from "../stages/postprocess.js";
import type { ConvertContext, ConvertedPage, Mode } from "../types.js";
import { assertDomWithinLimits, type ConversionLimits } from "./guards.js";
import type { ConvertOutput, ConvertRequest } from "./protocol.js";

export interface ConvertHtmlOptions {
  mode: Mode;
  includeLinks: boolean;
  /** Content = matching elements (without Readability). See stages/selectors.ts. */
  includeSelector?: string;
  /** Elements removed before cleanup and extraction, in any mode. */
  excludeSelectors?: string[];
  /** Collects the links (in ConvertedPage.links) without appending the "## Page links" section (used by the crawl). */
  collectLinks?: boolean;
}

/** Conversion context: resolves relative URLs against `baseUrl`; fragments (`#x`) are left as they are. */
export function makeConvertContext(baseUrl: string): ConvertContext {
  return {
    baseUrl,
    resolveUrl(raw: string): string {
      const value = raw.trim();
      if (value === "" || value.startsWith("#")) return raw;
      try {
        return new URL(value, baseUrl).href;
      } catch {
        return raw;
      }
    },
  };
}

/**
 * HTML -> Markdown body (no frontmatter, no pagination; with the links section
 * if `includeLinks`). With `limits`, aborts (Web2mdError) if the parsed DOM exceeds nodes/depth.
 */
export function convertHtml(
  html: string,
  pageUrl: string,
  opts: ConvertHtmlOptions,
  limits?: Pick<ConversionLimits, "maxNodes" | "maxDepth">,
): ConvertedPage {
  const doc = parseHtml(html, pageUrl);
  if (limits) assertDomWithinLimits(doc, limits);
  const meta = extractMeta(doc, pageUrl);
  const scriptCount = countScripts(doc);
  // Validated again here (inside the worker), regardless of the tool schema.
  const selectors = normalizeSelectorOptions(opts);
  applyExcludeSelectors(doc, selectors.excludeSelectors);

  cleanDom(doc);
  const ctx = makeConvertContext(meta.baseUrl);
  // "All links of the page": collected from the whole body, before extraction removes nav/footer.
  const links = opts.includeLinks || opts.collectLinks ? collectLinks(doc.body, ctx.resolveUrl) : [];
  let root: Element;
  if (selectors.includeSelector !== undefined) {
    // Explicit user choice: no Readability, no chrome removal (selectIncluded validates the content).
    root = selectIncluded(doc, selectors.includeSelector);
  } else {
    root = extractMain(doc, opts.mode).root;
    assertUsableContent(doc, root, opts.mode, meta.url, scriptCount);
  }

  let md = ensureSingleH1(convertToMarkdown(root, ctx), meta.title);
  if (opts.includeLinks && links.length > 0) {
    md = `${md.trimEnd()}\n\n${renderLinksSection(links)}`;
  }
  return { meta, body: postProcess(md), links, source: "html" };
}

/** Runs one pool request (in the worker). */
export function runConvertRequest(req: ConvertRequest): ConvertOutput {
  if (req.kind === "markdown") {
    const body = postProcess(req.markdown);
    return { page: null, body, headings: req.wantHeadings ? parseHeadings(body) : null };
  }
  const page = convertHtml(
    req.html,
    req.pageUrl,
    {
      mode: req.mode,
      includeLinks: req.includeLinks,
      collectLinks: req.collectLinks === true,
      includeSelector: req.includeSelector,
      excludeSelectors: req.excludeSelectors,
    },
    { maxNodes: req.limits.maxNodes, maxDepth: req.limits.maxDepth },
  );
  return { page, body: page.body, headings: req.wantHeadings ? parseHeadings(page.body) : null };
}
