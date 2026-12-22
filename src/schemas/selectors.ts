import * as z from "zod/v4";
import { MAX_EXCLUDE_SELECTORS, MAX_SELECTOR_CHARS } from "../stages/selectors.js";

/** CSS selector fields shared by the single-URL tool and the batch tool (see stages/selectors.ts). */
export function selectorFields(scope: "single" | "batch") {
  const all = scope === "batch" ? " Applies to all URLs in the batch." : "";
  return {
    include_selector: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SELECTOR_CHARS)
      .optional()
      .describe(
        `CSS selector (1–${MAX_SELECTOR_CHARS} characters) for the content to convert, e.g. "main .markdown-body" or "#docs article, .changelog". The content becomes the matching elements, in document order, without Readability (mode article/full no longer chooses the content); title and frontmatter still come from the page. Use it when article/full bring in junk or lose content. No match is an error.${all}`,
      ),
    exclude_selectors: z
      .array(z.string().trim().min(1).max(MAX_SELECTOR_CHARS))
      .min(1)
      .max(MAX_EXCLUDE_SELECTORS)
      .optional()
      .describe(
        `List (1–${MAX_EXCLUDE_SELECTORS}) of CSS selectors removed from the page before extraction, in any mode, e.g. [".cookie-banner", ".feedback-widget", "div.sidebar"]. Useful for banners, widgets and side blocks built with div.${all}`,
      ),
  };
}
