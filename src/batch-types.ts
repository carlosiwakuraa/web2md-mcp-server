/** Shared types of the batch tool (v1.2). */
import type * as z from "zod/v4";
import type { PipelineResult as FullPipelineResult } from "./pipeline.js";
import type { BatchGroupSchema, BatchItemSchema, BatchOutputSchema } from "./schemas/batch-input.js";
import type { Mode, ToolInput } from "./types.js";

export type BatchItem = z.infer<typeof BatchItemSchema>;
export type BatchGroup = z.infer<typeof BatchGroupSchema>;
export type BatchStructured = z.infer<typeof BatchOutputSchema>;
export type BatchDispatch = BatchStructured["dispatch"];

/** Document to show inline. */
export interface InlineDoc {
  slug: string;
  url: string;
  /** Body already truncated to max_chars (untrusted: goes inside the envelope). */
  text: string;
  /** Server truncation marker (goes outside the envelope), or null. */
  marker: string | null;
}

export type PipelineResult = FullPipelineResult;

export interface BatchDeps {
  /** Default: runPipeline with the timeout limited to the time left in the batch deadline. `signal` aborts when the deadline is exceeded. */
  run?: (input: ToolInput, signal?: AbortSignal) => Promise<PipelineResult>;
  /** Default: saveConversion writing to `outputDir`. */
  save?: (document: string, pageUrl: string, mode: Mode, selectorTag?: string) => Promise<string>;
  /** Default: BATCH_CONCURRENCY. */
  concurrency?: number;
  /** Default: resolveOutputDir(). Folder where the default `save` writes; it is also the `output_dir` reported in the result. */
  outputDir?: string;
  /** Default: BATCH_DEADLINE_MS. Global batch deadline, in milliseconds. */
  deadlineMs?: number;
}
