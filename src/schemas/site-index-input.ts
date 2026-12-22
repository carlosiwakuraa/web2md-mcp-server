import * as z from "zod/v4";
import { DEFAULT_MAX_CHARS } from "../constants.js";
import { httpUrl, MAX_MAX_CHARS, MIN_MAX_CHARS } from "./input.js";

export const SiteIndexInputSchema = z
  .object({
    url: httpUrl.describe(
      "Any page of the site (http:// or https://). Uses the origin and, if the URL has a first directory (e.g. https://ex.com/docs/x), tries https://ex.com/docs/llms.txt first.",
    ),
    full: z
      .boolean()
      .default(false)
      .describe("If true, fetches /llms-full.txt (full documentation content, usually large) instead of /llms.txt (index). Default false."),
    max_chars: z
      .number()
      .int()
      .min(MIN_MAX_CHARS)
      .max(MAX_MAX_CHARS)
      .default(DEFAULT_MAX_CHARS)
      .describe(`Maximum characters per response (${MIN_MAX_CHARS}–${MAX_MAX_CHARS}, default ${DEFAULT_MAX_CHARS}). If the file is larger, the response ends with a marker giving the start_index of the continuation.`),
    start_index: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Position (in characters) in the document where the response starts (default 0), for pagination."),
    return_content: z
      .boolean()
      .default(true)
      .describe(
        "If true (default), returns the llms.txt text into context (paginated). If false, only saves to disk and returns metadata; the structured index (sections) comes in structuredContent either way.",
      ),
  })
  .strict();

export type SiteIndexInput = z.infer<typeof SiteIndexInputSchema>;

const LinkSchema = z.object({
  title: z.string().describe("Link text (page data)."),
  url: z.string().describe("Absolute http(s) URL of the link."),
  description: z.string().nullable().describe("Description after the link, or null."),
});

export const SiteIndexOutputSchema = z.object({
  source_url: z.string().describe("URL the llms.txt came from (after redirects)."),
  title: z.string().nullable().describe("H1 of the file."),
  summary: z.string().nullable().describe("Blockquote right after the H1, or null."),
  sections: z
    .array(z.object({ name: z.string().describe('Name of the H2 section ("" for links before the first H2).'), links: z.array(LinkSchema) }))
    .describe("Sections and links of the index, limited to 500 links in total (see links_truncated)."),
  total_links: z.number().int().describe("Total number of valid links found in the file."),
  links_truncated: z.boolean().describe("true if sections lists fewer links than the file has."),
  total_chars: z.number().int().describe("Size of the paginated document (frontmatter + file)."),
  next_start_index: z.number().int().nullable().describe("start_index to continue reading, or null."),
  saved_path: z.string().nullable().describe("Absolute path of the saved .md, or null if writing failed."),
});
