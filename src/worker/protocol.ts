import type { HeadingInfo } from "../stages/outline.js";
import type { ConvertedPage, Mode } from "../types.js";

/** Work sent to the conversion worker. */
export type ConvertRequest =
  | {
      kind: "html";
      html: string;
      pageUrl: string;
      mode: Mode;
      includeLinks: boolean;
      /** Collects the links without appending them to the body (crawl). */
      collectLinks?: boolean;
      /** Also lists the headings of the body (parseHeadings), for outline/section/fragment. */
      wantHeadings: boolean;
      /** CSS selectors (stages/selectors.ts); revalidated in the worker. */
      includeSelector?: string;
      excludeSelectors?: string[];
      limits: { maxNodes: number; maxDepth: number };
    }
  | { kind: "markdown"; markdown: string; wantHeadings: boolean };

export interface ConvertOutput {
  /** Present only for kind "html". */
  page: ConvertedPage | null;
  /** Post-processed Markdown body (without frontmatter). */
  body: string;
  headings: HeadingInfo[] | null;
}

/** Serializable error from inside the worker (Error instances do not cross postMessage with their class). */
export type WorkerErrorPayload =
  | { type: "web2md"; code: string; message: string }
  | { type: "stack-overflow" }
  | { type: "internal"; detail: string };

export type WorkerResponse<R> = { ok: true; result: R } | { ok: false; error: WorkerErrorPayload };
