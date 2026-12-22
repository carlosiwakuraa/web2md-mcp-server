/**
 * Facade of the isolated conversion: cheap pre-checks on the main thread + execution in the worker pool.
 * The default pool is unique in the process: all tools and batches share the same cap on conversions.
 */
import { assertHtmlWithinLimits, resolveLimits, type ConversionLimits } from "./guards.js";
import { defaultPoolOptions, WorkerPool } from "./pool.js";
import type { ConvertOutput, ConvertRequest } from "./protocol.js";

export type ConversionPool = WorkerPool<ConvertRequest, ConvertOutput>;

let defaultPool: ConversionPool | undefined;

/** .js in the build (dist/), .ts in dev (tsx) and in tests. */
function workerUrl(): URL {
  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
  return new URL(`./convert-worker${ext}`, import.meta.url);
}

export function getConversionPool(): ConversionPool {
  defaultPool ??= new WorkerPool<ConvertRequest, ConvertOutput>(defaultPoolOptions(workerUrl()));
  return defaultPool;
}

/** Creates a separate pool (tests): same real worker, injectable limits/timeouts. */
export function createConversionPool(overrides: Partial<ReturnType<typeof defaultPoolOptions>> = {}): ConversionPool {
  return new WorkerPool<ConvertRequest, ConvertOutput>({ ...defaultPoolOptions(workerUrl()), ...overrides });
}

export interface ConvertInWorkerOptions {
  /** Cancels the conversion (queued or running in a worker). */
  signal?: AbortSignal;
  /** Alternative pool (tests). Default: the process-wide pool. */
  pool?: ConversionPool;
  /** Alternative limits (tests). Default: constants + WEB2MD_MAX_HTML_BYTES. */
  limits?: Partial<ConversionLimits>;
}

export interface HtmlTask {
  html: string;
  pageUrl: string;
  mode: "article" | "full";
  includeLinks: boolean;
  /** Collects the links (page.links) without appending them to the body (crawl). */
  collectLinks?: boolean;
  wantHeadings: boolean;
  includeSelector?: string;
  excludeSelectors?: string[];
}

/** HTML -> Markdown in the worker. Rejects before enqueueing if the HTML exceeds the limits. */
export function convertHtmlInWorker(task: HtmlTask, opts: ConvertInWorkerOptions = {}): Promise<ConvertOutput> {
  const limits = resolveLimits(opts.limits);
  try {
    assertHtmlWithinLimits(task.html, limits);
  } catch (err) {
    return Promise.reject(err);
  }
  const req: ConvertRequest = {
    kind: "html",
    ...task,
    limits: { maxNodes: limits.maxNodes, maxDepth: limits.maxDepth },
  };
  return (opts.pool ?? getConversionPool()).run(req, opts.signal);
}

/** Native Markdown -> postProcess (+ headings) in the worker. */
export function postProcessInWorker(
  markdown: string,
  wantHeadings: boolean,
  opts: ConvertInWorkerOptions = {},
): Promise<ConvertOutput> {
  return (opts.pool ?? getConversionPool()).run({ kind: "markdown", markdown, wantHeadings }, opts.signal);
}
