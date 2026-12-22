import * as z from "zod/v4";
import { DEFAULT_MAX_CHARS, MAX_URL_LENGTH } from "../constants.js";
import { DEFAULT_MAX_RESULTS, MAX_MAX_RESULTS } from "../stages/search.js";
import { selectorFields } from "./selectors.js";

export const MIN_MAX_CHARS = 100;
export const MAX_MAX_CHARS = 500_000;

/** http(s) URL validator shared by the single-URL tool and the batch tool. */
export const httpUrl = z
  .string()
  .max(MAX_URL_LENGTH, { error: `The URL exceeds the limit of ${MAX_URL_LENGTH} characters`, abort: true })
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: "The URL must start with http:// or https://",
  });

/** Use of the local HTTP response cache (shared with the batch tool). */
export const CacheModeSchema = z
  .enum(["use", "refresh", "bypass"])
  .default("use")
  .describe(
    'Local cache of the HTTP response. "use" (default): within the TTL, reuses the already downloaded page without network access (paginating with start_index or requesting outline/section in sequence does not download it again); after the TTL, revalidates with the server. "refresh": always revalidates with the server before use. "bypass": ignores the cache and does not write to it. Use "refresh" or "bypass" when the user asks for the latest version of the page.',
  );

/** prefer_markdown, shared by the single-URL tool and the batch tool. */
export const preferMarkdown = z
  .boolean()
  .default(false)
  .describe(
    'If true, first tries the Markdown version published by the site itself (/a/b -> /a/b.md; /a/b/ -> /a/b/index.md and /a/b.md). It is accepted only if served as Markdown (text/markdown, or text/plain that is not HTML); otherwise (404, HTML etc.) the requested URL is converted normally. When the variant is used, the frontmatter has source: native-markdown, url with the variant and requested_url with the requested URL. Default false.',
  );

export const InputSchema = z
  .object({
    url: httpUrl.describe(
        "Absolute http:// or https:// URL of the page to convert. Example: https://developer.mozilla.org/en-US/docs/Web/HTML/Element/table",
      ),
    mode: z
      .enum(["article", "full", "outline"])
      .default("article")
      .describe(
        'Extraction mode. "article" (default) returns only the main content, without menu, footer or sidebar. "full" converts the entire <body>; use it if "article" returns too little content or the wrong content. "outline" converts like "article" but returns only the heading outline (level, text, slug, offset and size of each section) to save context; then read the section you want with the section parameter. The outline text respects max_chars: if it does not fit, it shows only the first headings and ends with a truncation notice.',
      ),
    max_chars: z
      .number()
      .int()
      .min(MIN_MAX_CHARS)
      .max(MAX_MAX_CHARS)
      .default(DEFAULT_MAX_CHARS)
      .describe(
        `Maximum characters per response (${MIN_MAX_CHARS}–${MAX_MAX_CHARS}, default ${DEFAULT_MAX_CHARS}). If the document is larger, the response ends with a marker giving the start_index of the continuation. With mode="outline" it limits the size of the outline (which is not paginated): whatever does not fit is omitted, with a notice at the end.`,
      ),
    start_index: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Position (in characters) in the full document where the response starts (default 0). For long pages, use the value given in the truncation marker of the previous response.",
      ),
    include_links: z
      .boolean()
      .default(false)
      .describe(
        'If true, appends at the end a "## Page links" section with all the links in the converted content (text and absolute URL). Default false.',
      ),
    section: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Returns only one section of the converted document: the heading and everything up to the next heading with an equal or lower level number (subsections included). Accepts the heading slug (see mode="outline"), the heading text (case- and accent-insensitive; a prefix or substring works if it is unambiguous) or the HTML id. Without section, the "#x" fragment of the URL is used if it matches a heading. max_chars/start_index paginate within the section. A nonexistent or ambiguous section returns an error listing the available headings. With mode="outline", restricts the outline to that section.',
      ),
    return_content: z
      .boolean()
      .default(true)
      .describe(
        'If true (default), returns the full Markdown into the model context, with pagination via max_chars/start_index. If false, saves the file to disk and returns only metadata (url, title, size, path) — useful for batch fetching or when the content will be read later by a file tool. Use false when the user only asks to save, download or export the page, without asking anything about the content.',
      ),
    cache: CacheModeSchema,
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Search within the page: instead of the whole document, returns only the excerpts most relevant to these terms (each one runs from a heading to the next; BM25 ranking, case- and accent-insensitive, with extra weight for the heading text). Each excerpt is preceded by its heading path (e.g. "Installation > npm"). Use it for a specific question about a long page. The search matches words literally and does not translate: write the terms in the language of the page (for an English page, "installation", not "instalação"), even if the user wrote the request in another language. With section, searches only within the section. Cannot be combined with mode="outline" or with start_index > 0.',
      ),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(MAX_MAX_RESULTS)
      .default(DEFAULT_MAX_RESULTS)
      .describe(
        `With query: maximum number of excerpts returned (1–${MAX_MAX_RESULTS}, default ${DEFAULT_MAX_RESULTS}), in order of relevance. If they do not fit in max_chars, fewer excerpts are returned, with a notice. Ignored without query.`,
      ),
    ...selectorFields("single"),
    prefer_markdown: preferMarkdown,
  })
  .strict();
// Invalid query combinations (with outline or start_index > 0) are checked in runPipeline, before any
// request (assertSearchCombination): a refine here would prevent .pick()/.omit() on this schema.

/** Heading/section in structuredContent. Offsets in characters of the full saved document (frontmatter included). */
export const HeadingSchema = z.object({
  heading: z.string().describe("Heading text."),
  level: z.number().int().describe("Heading level (1–6)."),
  slug: z.string().describe("Stable slug, unique within the document; use it in section."),
  id: z.string().nullable().describe("Original HTML id of the heading, if any."),
  start: z.number().int().describe("Start offset of the section in the full document."),
  end: z.number().int().describe("End offset (exclusive) of the section: up to the next heading with an equal or lower level number."),
  chars: z.number().int().describe("Size of the section (end - start)."),
});

export type InputType = z.infer<typeof InputSchema>;

/** Contract of the structuredContent returned by the tool. */
export const OutputSchema = z.object({
  url: z.string().describe("Final URL, after redirects."),
  source: z.enum(["html", "native-markdown"]).describe("Origin of the Markdown."),
  total_chars: z
    .number()
    .int()
    .describe(
      "Total size (in characters) of the text paginated by start_index: the full document or, with section, the section document (frontmatter + section). With mode=\"outline\", the size of the full document.",
    ),
  document_chars: z
    .number()
    .int()
    .describe("Size of the full document saved to disk (frontmatter + body), with or without section/outline."),
  section: HeadingSchema.nullable().describe("The returned section (with section or a URL fragment); null otherwise."),
  headings: z
    .array(HeadingSchema)
    .nullable()
    .describe(
      'Structured list of headings with mode="outline" (and return_content=true); null otherwise. Limited to 500 items (see headings_truncated), regardless of max_chars.',
    ),
  headings_truncated: z
    .boolean()
    .describe("true if headings was cut at 500 items (the page has more headings than those listed); false otherwise."),
  matches: z
    .array(
      z.object({
        slug: z.string().nullable().describe("Slug of the excerpt's heading (use it in section), or null for excerpts without a heading."),
        heading: z.string().describe("Text of the excerpt's heading (or a label in parentheses, for excerpts without a heading)."),
        level: z.number().int().describe("Heading level (1–6), or 0 for excerpts without a heading."),
        path: z.array(z.string()).describe("Heading path, from the outermost to the excerpt's own."),
        score: z.number().describe("BM25 relevance (higher is better)."),
        start: z.number().int().describe("Start offset of the excerpt in the full document (frontmatter included)."),
        end: z.number().int().describe("End offset (exclusive) of the excerpt: up to the next heading of any level."),
        chars: z.number().int().describe("Size of the excerpt (end - start)."),
      }),
    )
    .nullable()
    .describe("With query (and return_content=true): excerpts shown, in order of relevance (empty if nothing matched); null otherwise."),
  next_start_index: z
    .number()
    .int()
    .nullable()
    .describe("start_index to continue reading, or null if this response reached the end."),
  saved_path: z
    .string()
    .nullable()
    .describe("Absolute path of the .md file with the full document saved to disk, or null if writing failed."),
  cache: z
    .enum(["hit", "revalidated", "miss", "bypass"])
    .describe(
      'Origin of the HTTP response: "hit" (local cache, no network), "revalidated" (server confirmed with a 304 that it has not changed), "miss" (downloaded now) or "bypass" (cache not used).',
    ),
});
