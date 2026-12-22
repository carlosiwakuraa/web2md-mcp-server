export const SERVER_NAME = "web2md-mcp-server";
export const SERVER_VERSION = "1.6.0";
export const TOOL_NAME = "web2md_fetch_markdown";
export const BATCH_TOOL_NAME = "web2md_fetch_markdown_batch";
export const SITE_INDEX_TOOL_NAME = "web2md_site_index";

/** Environment variable that overrides the folder where conversions are saved. */
export const OUTPUT_DIR_ENV = "WEB2MD_OUTPUT_DIR";

export const FETCH_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_CHARS = 50_000;
/** Default cap on the downloaded body; WEB2MD_MAX_BODY_MB (1–50) overrides it. */
export const MAX_BODY_BYTES = 10 * 1024 * 1024;
export const MAX_BODY_MB_ENV = "WEB2MD_MAX_BODY_MB";
export const MAX_BODY_MB_MIN = 1;
export const MAX_BODY_MB_MAX = 50;
/** chardet analyzes only the start of the body (bounded CPU cost, without blocking the event loop). */
export const CHARSET_DETECT_BYTES = 64 * 1024;
/** Maximum accepted length for the input URL. */
export const MAX_URL_LENGTH = 2048;

export const ACCEPT_HEADER = "text/markdown, text/html;q=0.9";
export const USER_AGENT =
  "Mozilla/5.0 (compatible; web2md-mcp-server/1.0; +https://modelcontextprotocol.io)";

/** "Depends on JavaScript" heuristic: little visible text and many <script> tags. */
export const JS_MIN_TEXT_CHARS = 200;
export const JS_MIN_SCRIPTS = 3;

/** Batch (v1.2): limits and defaults. */
export const MAX_BATCH_URLS = 20;
export const BATCH_CONCURRENCY = 4;
/** Cap on the SUM of characters returned inline by a batch (max_chars is per document; the budget is split among them). */
export const MAX_BATCH_INLINE_CHARS = 1_000_000;
/** Up to this number of files the content may come inline; above it, the subagent plan. */
export const DEFAULT_INLINE_MAX_FILES = 3;
/** Number of files per subagent in the dispatch plan. */
export const DEFAULT_FILES_PER_AGENT = 5;
/** Global batch deadline: below the typical timeout (60 s) of MCP clients. Unfinished URLs become errors. */
export const BATCH_DEADLINE_MS = 50_000;

/** Retry (v1.3): extra attempts after the first (3 attempts in total). */
export const RETRY_MAX_RETRIES = 2;
/** Base of the exponential backoff (500 ms, 1 s, ...), with jitter. */
export const RETRY_BASE_DELAY_MS = 500;
/** Cap on the wait between attempts, including when it comes from Retry-After. */
export const RETRY_MAX_DELAY_MS = 10_000;
/** HTTP statuses worth retrying. */
export const RETRY_STATUS_CODES: readonly number[] = [429, 502, 503, 504];
/** Transient network error codes worth retrying. */
export const RETRY_NETWORK_CODES: readonly string[] = ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET"];

/** Output folder (security): retention and cap on the saved document. */
/** Optional variable: retention days for saved files (0 disables the cleanup). */
export const RETENTION_DAYS_ENV = "WEB2MD_RETENTION_DAYS";
export const DEFAULT_RETENTION_DAYS = 7;
/** Cap on the saved document: above what the fetch can produce (MAX_BODY_BYTES), it only blocks abuse. */
export const MAX_SAVED_DOC_BYTES = 2 * MAX_BODY_BYTES;

/** Conversion isolation: the CPU-bound part runs in worker_threads with limits. */
/** Cap on the HTML accepted for conversion (bytes). Can be overridden by MAX_HTML_BYTES_ENV. */
export const MAX_HTML_BYTES_FOR_CONVERSION = 5 * 1024 * 1024;
/** Environment variable that overrides MAX_HTML_BYTES_FOR_CONVERSION (positive integer, in bytes). */
export const MAX_HTML_BYTES_ENV = "WEB2MD_MAX_HTML_BYTES";
/** Cap on DOM elements (regex pre-check and post-parse check). */
export const MAX_DOM_NODES = 100_000;
/** Maximum DOM depth (post-parse check). */
export const MAX_DOM_DEPTH = 512;
/** The regex pre-check is approximate: it rejects before parsing only above MAX_DOM_DEPTH x this factor. */
export const PRESCAN_DEPTH_FACTOR = 4;
/** Maximum time for one conversion in the worker; once exceeded, the worker is terminated (terminate). */
export const CONVERSION_TIMEOUT_MS = 20_000;
/** Heap cap (old generation) of each worker, in MB. Exceeding it becomes a handleable error and does not bring down the process. */
export const CONVERSION_MAX_OLD_GEN_MB = 1024;
/** Simultaneous conversions in the whole process (shared by all tools and batches). */
export const MAX_CONCURRENT_CONVERSIONS = 4;
/** Conversions waiting for a slot; above this the call fails immediately with "server busy". */
export const MAX_QUEUED_CONVERSIONS = 64;
/**
 * Simultaneous requests (fetch + conversion) in the whole process. Limits how many HTML bodies stay in memory
 * at the same time (each up to WEB2MD_MAX_BODY_MB) when many calls arrive in parallel — for example,
 * induced by content injected into a page.
 */
export const MAX_CONCURRENT_REQUESTS = 16;
/** Requests waiting for a slot; above this the call fails immediately with "server busy". */
export const MAX_QUEUED_REQUESTS = 64;
/** A worker is recycled after this many conversions (limits accumulated memory growth). */
export const WORKER_MAX_TASKS = 50;
/** An idle worker is shut down after this time. */
export const WORKER_IDLE_MS = 60_000;
