export type ErrorCode =
  | "INVALID_URL"
  | "HTTP_ERROR"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "PROXY_ERROR"
  | "UNSUPPORTED_CONTENT_TYPE"
  | "EMPTY_CONTENT"
  | "JS_REQUIRED"
  | "INVALID_ARGUMENT"
  | "SECTION_NOT_FOUND"
  | "SECTION_AMBIGUOUS"
  | "CONVERSION_TIMEOUT"
  | "CONVERSION_LIMIT"
  | "CONVERSION_ABORTED"
  | "LLMS_TXT_NOT_FOUND";

/** Error whose message is already written for Claude (section 6 of the spec). */
export class Web2mdError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "Web2mdError";
  }
}

/** Message returned to the model for any error that is not a Web2mdError (the detail goes only to stderr). */
export const UNEXPECTED_ERROR_MESSAGE = "Unexpected internal error; see the server log";

/**
 * Text that is safe to return to the MCP client: the message of a Web2mdError (already written for the model)
 * or, for any other error, a generic message; the original detail stays only in stderr because it may
 * contain absolute paths, proxy credentials or other internal data.
 */
export function clientErrorMessage(err: unknown, context = "unexpected error"): string {
  if (err instanceof Web2mdError) return err.message;
  console.error(`[web2md] ${context}:`, err);
  return UNEXPECTED_ERROR_MESSAGE;
}

/** Query keys whose value is masked in messages (case-insensitive comparison). */
const SENSITIVE_QUERY_KEYS = new Set([
  "token",
  "key",
  "apikey",
  "api_key",
  "access_token",
  "auth",
  "password",
  "pwd",
  "secret",
  "sig",
  "signature",
  "session",
  "sid",
  "code",
]);

function isSensitiveKey(rawKey: string): boolean {
  let key = rawKey;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    // malformed percent-encoding: compare the raw text.
  }
  return SENSITIVE_QUERY_KEYS.has(key.toLowerCase());
}

/**
 * Safe version of the URL for error messages: removes `user:pass@` and replaces with `***` the value of
 * sensitive parameters (token, key, password, sig, ...) in the query and in the fragment. It also works
 * with text that is not a valid URL. It does not change the rest of the URL.
 */
export function redactUrl(raw: string): string {
  return raw
    .replace(/^((?:[^\s/?#]*:)?\/\/)[^/?#\s]*@/, "$1")
    .replace(/([?&;#])([^=&#;\s]*)=([^&#\s]*)/g, (match, sep: string, key: string) =>
      isSensitiveKey(key) ? `${sep}${key}=***` : match,
    );
}

export const errors = {
  invalidUrl: (raw: string) =>
    new Web2mdError(
      "INVALID_URL",
      `Invalid URL: "${redactUrl(raw)}". Use an absolute http:// or https:// URL.`,
    ),
  http: (status: number, url: string, retryAfterSeconds?: number) =>
    new Web2mdError(
      "HTTP_ERROR",
      `HTTP error ${status} while accessing ${redactUrl(url)}` +
        (retryAfterSeconds !== undefined
          ? `. The server asked to wait ${retryAfterSeconds} s before another attempt; I did not retry automatically.`
          : ""),
    ),
  timeout: (url: string, ms: number) =>
    new Web2mdError(
      "TIMEOUT",
      `Timeout of ${Math.round(ms / 1000)} s while accessing ${redactUrl(url)}. The server did not respond in time; try again.`,
    ),
  network: (url: string, detail: string) =>
    new Web2mdError("NETWORK_ERROR", `Network failure while accessing ${redactUrl(url)}: ${detail}`),
  /** `proxy` is always the "host:port" label, never the full URL (which may contain credentials). */
  proxyConnect: (proxy: string, url: string, detail: string) =>
    new Web2mdError(
      "PROXY_ERROR",
      `Failed to connect to proxy ${proxy} while accessing ${redactUrl(url)}:${detail}. Check HTTPS_PROXY/HTTP_PROXY and whether the proxy is reachable.`,
    ),
  proxyAuth: (proxy: string, url: string) =>
    new Web2mdError(
      "PROXY_ERROR",
      `The proxy ${proxy} requires authentication (HTTP 407) while accessing ${redactUrl(url)}. Provide the user and password in the proxy URL (http://user:password@host:port) or check the credentials.`,
    ),
  proxyRefused: (proxy: string, url: string, status: number) =>
    new Web2mdError(
      "PROXY_ERROR",
      `The proxy ${proxy} refused the connection to ${redactUrl(url)} (HTTP ${status}). The destination may be blocked by the proxy or down.`,
    ),
  /** `varName` is the name of the environment variable; the value never goes into the message. */
  proxyConfig: (varName: string) =>
    new Web2mdError(
      "PROXY_ERROR",
      `Invalid proxy configuration in ${varName}. Use the format http://host:port (or http://user:password@host:port).`,
    ),
  unsupportedContentType: (contentType: string, url: string) =>
    new Web2mdError(
      "UNSUPPORTED_CONTENT_TYPE",
      `Unsupported content type (${contentType || "unknown"}) at ${redactUrl(url)}. This tool only converts HTML pages (or native Markdown).`,
    ),
  emptyContent: (mode: "article" | "full") =>
    new Web2mdError(
      "EMPTY_CONTENT",
      mode === "article"
        ? 'The page was empty after extracting the main content. Try again with mode="full".'
        : "The page has no text content to convert.",
    ),
  jsRequired: (url: string) =>
    new Web2mdError(
      "JS_REQUIRED",
      `The page ${redactUrl(url)} probably depends on JavaScript to render its content (little text and many <script> tags). This version does not execute JavaScript.`,
    ),
  invalidArgument: (detail: string) => new Web2mdError("INVALID_ARGUMENT", detail),
  /** `message` comes ready-made (it lists the available headings); see stages/outline.ts. */
  sectionNotFound: (message: string) => new Web2mdError("SECTION_NOT_FOUND", message),
  sectionAmbiguous: (message: string) => new Web2mdError("SECTION_AMBIGUOUS", message),
};
