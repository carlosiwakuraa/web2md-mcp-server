import { detect as detectCharset } from "chardet";
import iconv from "iconv-lite";
import { fetch as undiciFetch, type Dispatcher } from "undici";
import {
  ACCEPT_HEADER,
  CHARSET_DETECT_BYTES,
  FETCH_TIMEOUT_MS,
  MAX_BODY_BYTES,
  MAX_BODY_MB_ENV,
  MAX_BODY_MB_MAX,
  MAX_BODY_MB_MIN,
  RETRY_BASE_DELAY_MS,
  RETRY_MAX_DELAY_MS,
  RETRY_MAX_RETRIES,
  RETRY_NETWORK_CODES,
  RETRY_STATUS_CODES,
  USER_AGENT,
} from "../constants.js";
import { effectiveEnv } from "../env.js";
import { errors, Web2mdError } from "../errors.js";
import type { FetchOptions, FetchResult } from "../types.js";
import {
  assertCachedDestinationAllowed,
  cacheEnabled,
  cacheKey,
  deleteCacheEntry,
  isFresh,
  parseCacheControl,
  readCacheEntry,
  writeCacheEntry,
} from "./cache.js";
import {
  ALLOW_DOWNGRADE_ENV,
  BLOCKED_CODE,
  BLOCKED_MESSAGE,
  checkDestination,
  getGuardedAgent,
  getGuardedLookup,
  readNetworkPolicy,
  type NetworkPolicy,
  type PolicyHooks,
} from "./netpolicy.js";
import {
  getProxyDispatcher,
  readProxyEnv,
  redactSecrets,
  selectProxy,
  type ProxyChoice,
  type ProxyEnv,
} from "./proxy.js";

// ------------------------------------------------------------ per-domain rules

/**
 * Per-domain URL rewrite rule. `rewrite` returns the alternative URL to try
 * first, or null if the rule does not apply. If the alternative fails
 * (HTTP 4xx or unsupported content type), we fall back to the original URL.
 */
interface DomainRule {
  /** Exact hostname or domain suffix (e.g. "developer.apple.com"). */
  host: string;
  rewrite(url: URL): URL | null;
}

const DOMAIN_RULES: DomainRule[] = [
  {
    host: "developer.apple.com",
    rewrite(url) {
      const path = url.pathname;
      if (!path.startsWith("/documentation/") || path.toLowerCase().endsWith(".md")) return null;
      const next = new URL(url.href);
      next.pathname = path.replace(/\/+$/, "") + ".md";
      next.hash = "";
      return next;
    },
  },
];

/** Alternative URL tried before the original; `textOnly` restricts the response to Markdown/text/plain. */
interface Alternative {
  url: URL;
  textOnly: boolean;
}

/**
 * `.md` variants of a URL (prefer_markdown): `/a/b` -> `/a/b.md`; `/a/b/` -> `/a/b/index.md` and
 * `/a/b.md`; a URL already ending in `.md` has no variant. The query is preserved and the fragment discarded.
 */
export function markdownVariants(url: URL): URL[] {
  const path = url.pathname;
  if (path.toLowerCase().endsWith(".md")) return [];
  const make = (pathname: string) => {
    const next = new URL(url.href);
    next.pathname = pathname;
    next.hash = "";
    return next;
  };
  if (!path.endsWith("/")) return [make(`${path}.md`)];
  const trimmed = path.replace(/\/+$/, "");
  return trimmed === "" ? [make("/index.md")] : [make(`${trimmed}/index.md`), make(`${trimmed}.md`)];
}

/** Alternatives to try before the original URL: domain rules and, with prefer_markdown, the `.md` variants. */
function findAlternatives(url: URL, preferMarkdown: boolean): Alternative[] {
  const out: Alternative[] = [];
  const host = url.hostname.toLowerCase();
  for (const rule of DOMAIN_RULES) {
    if (host === rule.host || host.endsWith(`.${rule.host}`)) {
      const alt = rule.rewrite(url);
      if (alt) {
        out.push({ url: alt, textOnly: false });
        break;
      }
    }
  }
  if (preferMarkdown) {
    for (const variant of markdownVariants(url)) {
      if (!out.some((a) => a.url.href === variant.href)) out.push({ url: variant, textOnly: true });
    }
  }
  return out;
}

// ------------------------------------------------------------------ utilities

/** HTTP error with the status preserved (to decide on the fallback). */
class HttpFailure extends Web2mdError {
  constructor(
    readonly status: number,
    url: string,
    /** Wait requested by the server via Retry-After, in ms (no cap applied). */
    readonly retryAfterMs?: number,
  ) {
    // Retry-After above the cap: we do not retry; the message says so (base text preserved).
    const base = errors.http(status, url);
    const wait =
      retryAfterMs !== undefined && RETRY_STATUS_CODES.includes(status) && retryAfterMs > RETRY_MAX_DELAY_MS
        ? formatWait(retryAfterMs)
        : undefined;
    super(
      base.code,
      wait === undefined
        ? base.message
        : `${base.message}. The server asked to wait ${wait} before another attempt; I did not retry automatically.`,
    );
  }
}

/** Network/proxy failure, flagging whether another attempt is worthwhile. */
class NetworkFailure extends Web2mdError {
  constructor(
    base: Web2mdError,
    readonly transient: boolean,
  ) {
    super(base.code, base.message);
  }
}

/**
 * "Definitive" failure of an alternative URL, which allows falling back to the next one: an HTTP 4xx that is
 * not retried (an exhausted 429 does not count: it is the same host) or an unsupported content type. Network
 * errors, timeouts, network policy blocks and 5xx never count.
 */
export function isDefinitiveMiss(err: unknown): boolean {
  return (
    (err instanceof HttpFailure && err.status >= 400 && err.status < 500 && !RETRY_STATUS_CODES.includes(err.status)) ||
    (err instanceof Web2mdError && err.code === "UNSUPPORTED_CONTENT_TYPE")
  );
}

/** Cap applied to the parsed Retry-After (absurd values become a finite number). */
const RETRY_AFTER_CAP_MS = 7 * 24 * 3600 * 1000;

/** Retry-After in seconds or as an HTTP date -> ms (>= 0, capped at 7 days); undefined if missing/invalid. */
export function parseRetryAfter(header: string | null | undefined, nowMs: number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.min(Math.round(Number(value) * 1000), RETRY_AFTER_CAP_MS);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.min(Math.max(0, date - nowMs), RETRY_AFTER_CAP_MS);
}

/** Readable wait ("120 s", "2 h", "more than 24 h"), never scientific notation or "Infinity". */
function formatWait(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.ceil(ms / 1000) : Number.POSITIVE_INFINITY;
  if (seconds <= 3600) return `${seconds} s`;
  if (seconds <= 24 * 3600) return `${Math.ceil(seconds / 3600)} h`;
  return "more than 24 h";
}

/** URL text for messages: cuts huge inputs. */
function shortUrl(raw: string): string {
  return raw.length > 200 ? `${raw.slice(0, 200)}…` : raw;
}

function parseUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw errors.invalidUrl(shortUrl(raw));
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw errors.invalidUrl(shortUrl(raw));
  return url;
}

/** Body limit in bytes: WEB2MD_MAX_BODY_MB (1–50, out-of-range values are clamped) or the default. */
export function maxBodyBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = effectiveEnv(env[MAX_BODY_MB_ENV]);
  if (!raw) return MAX_BODY_BYTES;
  const mb = Number(raw);
  if (!Number.isFinite(mb)) return MAX_BODY_BYTES;
  return Math.round(Math.min(MAX_BODY_MB_MAX, Math.max(MAX_BODY_MB_MIN, mb)) * 1024 * 1024);
}

function parseContentType(header: string | null): { type: string; charset?: string } {
  if (!header) return { type: "" };
  const [typePart, ...params] = header.split(";");
  let charset: string | undefined;
  for (const p of params) {
    const m = /^\s*charset\s*=\s*"?([^"\s;]+)"?\s*$/i.exec(p);
    if (m) charset = m[1];
  }
  return { type: (typePart ?? "").trim().toLowerCase(), charset };
}

/** Every `code` in the cause chain (includes AggregateError). */
function collectCodes(err: unknown, depth = 0, out: string[] = []): string[] {
  if (!err || typeof err !== "object" || depth > 5) return out;
  const e = err as { code?: unknown; cause?: unknown; errors?: unknown };
  if (typeof e.code === "string") out.push(e.code);
  collectCodes(e.cause, depth + 1, out);
  if (Array.isArray(e.errors)) for (const sub of e.errors) collectCodes(sub, depth + 1, out);
  return out;
}

function collectMessages(err: unknown, depth = 0, out: string[] = []): string[] {
  if (!err || typeof err !== "object" || depth > 5) return out;
  const e = err as { message?: unknown; cause?: unknown };
  if (typeof e.message === "string") out.push(e.message);
  collectMessages(e.cause, depth + 1, out);
  return out;
}

/** Codes that, with a proxy in use, indicate a failure to reach the proxy itself. */
const PROXY_CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
]);

function mapError(
  err: unknown,
  url: string,
  timeoutMs: number,
  proxy: ProxyChoice | null,
  proxyEnv: ProxyEnv,
  policy: NetworkPolicy,
): Web2mdError {
  if (err instanceof Web2mdError) return err;
  const codes = collectCodes(err);
  // Blocked in the connection lookup (private resolved IP): same message as a block by name/literal IP.
  if (codes.includes(BLOCKED_CODE)) return new Web2mdError("NETWORK_ERROR", BLOCKED_MESSAGE);
  // With the policy active, connection failures do not reveal the reason (prevents mapping the internal network).
  const opaque = () => new Web2mdError("NETWORK_ERROR", BLOCKED_MESSAGE);

  const e = err as { name?: string; message?: string; cause?: unknown } | null;
  if (e && (e.name === "TimeoutError" || e.name === "AbortError")) {
    return policy.restricted ? opaque() : errors.timeout(url, timeoutMs);
  }
  const cause = e?.cause as { code?: string; message?: string; name?: string } | undefined;
  if (cause && (cause.name === "TimeoutError" || cause.name === "AbortError")) {
    return policy.restricted ? opaque() : errors.timeout(url, timeoutMs);
  }

  const transient = codes.some((c) => RETRY_NETWORK_CODES.includes(c));
  // DOMException's `code` is numeric; we only use textual codes (e.g. ECONNRESET).
  const causeCode = typeof cause?.code === "string" ? cause.code : undefined;
  const detail = redactSecrets(String(causeCode ?? cause?.message ?? e?.message ?? String(err)), proxyEnv);

  if (proxy) {
    const text = collectMessages(err).join(" | ");
    const tunnel = /Proxy response \((\d{3})\)/.exec(text);
    if (tunnel || /Proxy Authentication Required/i.test(text)) {
      const status = tunnel ? Number(tunnel[1]) : 407;
      if (status === 407) return new NetworkFailure(errors.proxyAuth(proxy.label, url), false);
      return new NetworkFailure(
        policy.restricted ? opaque() : errors.proxyRefused(proxy.label, url, status),
        RETRY_STATUS_CODES.includes(status),
      );
    }
    if (codes.some((c) => PROXY_CONNECT_CODES.has(c))) {
      return new NetworkFailure(errors.proxyConnect(proxy.label, url, detail), transient);
    }
  }

  return new NetworkFailure(policy.restricted ? opaque() : errors.network(url, detail), transient);
}

/** Reads the body as a stream, aborting if it exceeds MAX_BODY_BYTES. */
async function readBody(res: Response, url: string, maxBytes: number): Promise<Buffer> {
  const limitMb = +(maxBytes / (1024 * 1024)).toFixed(1);
  const tooBig = () =>
    errors.network(url, `the response exceeds the limit of ${limitMb} MB and was discarded`);

  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  if (!res.body) return Buffer.alloc(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

// ------------------------------------------------------------------- decoding

/** Normalizes the charset name; null if iconv-lite does not know it. */
function normalizeCharset(label: string | null | undefined): string | null {
  if (!label) return null;
  let name = label.trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (!name) return null;
  // Web convention (WHATWG): latin1/ascii are, in practice, windows-1252.
  if (["iso-8859-1", "iso8859-1", "latin1", "l1", "us-ascii", "ascii"].includes(name)) {
    name = "windows-1252";
  }
  if (name === "utf8") name = "utf-8";
  // utf-16 declared in <meta> cannot be real (the meta would be unreadable): treat it as utf-8.
  return iconv.encodingExists(name) ? name : null;
}

function detectBom(buf: Buffer): { encoding: string; length: number } | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: "utf-8", length: 3 };
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return { encoding: "utf-16le", length: 2 };
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return { encoding: "utf-16be", length: 2 };
  return null;
}

function isValidUtf8(buf: Buffer): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(buf);
    return true;
  } catch {
    return false;
  }
}

function sniffMetaCharset(buf: Buffer): string | null {
  const head = buf.subarray(0, 4096).toString("latin1");
  // Covers <meta charset="x"> and <meta http-equiv="Content-Type" content="...; charset=x">.
  const m = /<meta\s[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(head);
  return m?.[1] ?? null;
}

function decodeWith(buf: Buffer, encoding: string): string {
  // iconv-lite's default stripBOM removes the leading BOM.
  return iconv.decode(buf, encoding);
}

function decodeText(buf: Buffer, headerCharset: string | undefined, isHtml: boolean): string {
  // 1. The BOM takes precedence over any declaration (as in HTML5).
  const bom = detectBom(buf);
  if (bom) return decodeWith(buf, bom.encoding);

  // 2. charset from the header.
  const fromHeader = normalizeCharset(headerCharset);
  if (fromHeader) return decodeWith(buf, fromHeader);

  // 3. <meta> (HTML only).
  if (isHtml) {
    const fromMeta = normalizeCharset(sniffMetaCharset(buf));
    if (fromMeta && !fromMeta.startsWith("utf-16")) return decodeWith(buf, fromMeta);
  }

  // 4. Valid UTF-8 is almost certainly UTF-8; otherwise, automatic detection.
  if (isValidUtf8(buf)) return decodeWith(buf, "utf-8");
  // Only the beginning: chardet is O(n) in pure JS and would block the event loop on a body of tens of MB.
  const guessed = normalizeCharset(detectCharset(buf.subarray(0, CHARSET_DETECT_BYTES)));
  return decodeWith(buf, guessed ?? "utf-8");
}

function looksLikeHtml(buf: Buffer): boolean {
  const head = buf
    .subarray(0, 1024)
    .toString("latin1")
    .replace(/^(\xef\xbb\xbf)?\s+/, "")
    .toLowerCase();
  return (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body")
  );
}

// --------------------------------------------------------------------- single fetch

/** Context shared by the attempts of one fetchPage call. */
interface FetchContext {
  fetchImpl: typeof fetch;
  dispatcher: Dispatcher | undefined;
  proxyEnv: ProxyEnv;
  policy: NetworkPolicy;
  maxBodyBytes: number;
  /** Total budget (for the timeout message). */
  totalMs: number;
  /** Instant (Date.now) at which the budget runs out. */
  deadline: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Revalidation of a cache entry (conditional request). */
  validators?: Validators;
  /** Only Markdown and text/plain (that does not look like HTML); HTML becomes an unsupported content type. */
  textOnly: boolean;
  /** Requests HTML only (CSS selectors need the DOM): Accept without text/markdown. */
  htmlOnly: boolean;
  /** Only in fetchTextResource: accepts ONLY these text types (never HTML/Markdown) and returns the raw text. */
  textResource?: TextResourceSpec;
}

/** Result of fetchOnce with ctx.textResource: the raw text. */
type TextFetch = { kind: "text" } & TextResource;

/** Accept with CSS selectors: HTML only, so a server that negotiates Markdown sends the page with a DOM. */
const HTML_ONLY_ACCEPT = "text/html, application/xhtml+xml;q=0.9";

/** Accept for fetches that only take text (.md variant, llms.txt). */
const TEXT_ONLY_ACCEPT = "text/markdown, text/plain;q=0.9";

/** Redirect statuses followed manually (each hop is validated before being requested). */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

/** Validators of a cache entry, sent only to the hop whose URL is the stored final URL. */
interface Validators {
  finalUrl: string;
  etag: string | null;
  lastModified: string | null;
}

/** Raw response (already validated: 2xx status, supported type, body within the limit) or 304 from revalidation. */
type RawFetch =
  | {
      notModified: false;
      finalUrl: string;
      contentType: string | null;
      body: Buffer;
      etag: string | null;
      lastModified: string | null;
      cacheControl: string | null;
      /** Came from a text-only fetch: always decode as Markdown. */
      textOnly: boolean;
      /** Requested URL, when the response came from an alternative URL (.md variant). */
      requestedUrl?: string;
    }
  | { notModified: true; finalUrl: string; cacheControl: string | null; requestedUrl?: string };

/** Decodes the raw response (from the network or the cache) into the FetchResult. */
function decodeRaw(
  finalUrl: string,
  contentType: string | null,
  body: Buffer,
  textOnly: boolean,
  requestedUrl?: string | null,
): FetchResult {
  const extra = requestedUrl ? { requestedUrl } : {};
  return { ...decodeBody(finalUrl, contentType, body, textOnly), ...extra };
}

function decodeBody(finalUrl: string, contentType: string | null, body: Buffer, textOnly: boolean): FetchResult {
  const { type, charset } = parseContentType(contentType);
  if (textOnly || type === "text/markdown" || type === "text/x-markdown") {
    return { kind: "native-markdown", finalUrl, markdown: decodeText(body, charset, false) };
  }
  return { kind: "html", finalUrl, html: decodeText(body, charset, true) };
}

async function fetchOnce(target: URL, ctx: FetchContext, timeoutMs: number): Promise<RawFetch | TextFetch> {
  const url = target.href;
  let proxy: ProxyChoice | null = null;
  try {
    const signal = AbortSignal.timeout(timeoutMs);
    let current = target;
    let res: Response;
    let conditional = false;
    for (let hops = 0; ; hops++) {
      checkDestination(current, ctx.policy);
      proxy = selectProxy(current, ctx.proxyEnv);
      const headers: Record<string, string> = {
        Accept: ctx.textResource?.accept ?? (ctx.textOnly ? TEXT_ONLY_ACCEPT : ctx.htmlOnly ? HTML_ONLY_ACCEPT : ACCEPT_HEADER),
        "User-Agent": USER_AGENT,
      };
      const v = ctx.validators;
      conditional = !!v && current.href === v.finalUrl && (v.etag !== null || v.lastModified !== null);
      if (conditional && v) {
        if (v.etag !== null) headers["If-None-Match"] = v.etag;
        if (v.lastModified !== null) headers["If-Modified-Since"] = v.lastModified;
      }
      const init: RequestInit & { dispatcher?: Dispatcher } = {
        method: "GET",
        redirect: "manual",
        headers,
        signal,
      };
      if (ctx.dispatcher) init.dispatcher = ctx.dispatcher;
      res = await ctx.fetchImpl(current.href, init);

      const location = REDIRECT_STATUS.has(res.status) ? res.headers.get("location") : null;
      if (!location) break;
      await res.body?.cancel().catch(() => undefined);
      if (hops >= MAX_REDIRECTS) throw errors.network(url, `more than ${MAX_REDIRECTS} redirects`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw errors.network(url, "redirect with an invalid destination");
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw errors.network(url, "redirect to an unsupported scheme");
      }
      // A forbidden destination takes precedence: the downgrade error must not reveal anything about it.
      checkDestination(next, ctx.policy);
      if (current.protocol === "https:" && next.protocol === "http:" && !ctx.policy.allowHttpsDowngrade) {
        throw errors.network(
          url,
          `the server redirected from https:// to http:// (unencrypted connection), which was refused. To allow it, set ${ALLOW_DOWNGRADE_ENV}=1`,
        );
      }
      current = next;
    }
    const finalUrl = res.url || current.href;

    // 304 is only valid as a response to our own conditional request (otherwise it is an unexpected status).
    if (res.status === 304 && conditional) {
      await res.body?.cancel().catch(() => undefined);
      return { notModified: true, finalUrl: current.href, cacheControl: res.headers.get("cache-control") };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 407 && proxy) throw errors.proxyAuth(proxy.label, url);
      throw new HttpFailure(res.status, url, parseRetryAfter(res.headers.get("retry-after"), ctx.now()));
    }

    const contentType = res.headers.get("content-type");
    const { type, charset } = parseContentType(contentType);
    if (ctx.textResource) {
      // Narrow option (the crawl's robots.txt/sitemaps): only the requested types (or missing), never HTML/Markdown.
      if (type && !ctx.textResource.types.includes(type)) {
        await res.body?.cancel().catch(() => undefined);
        throw errors.unsupportedContentType(type, url);
      }
      const raw = await readBody(res, url, Math.min(ctx.maxBodyBytes, ctx.textResource.maxBytes));
      return { kind: "text", finalUrl, contentType: type, text: decodeText(raw, charset, false) };
    }
    const isMarkdown = type === "text/markdown" || type === "text/x-markdown";
    const isHtmlType = type === "text/html" || type === "application/xhtml+xml";
    if (ctx.textOnly) {
      // Only in this explicit fetch is text/plain accepted; HTML (including soft 404s) and a missing type are not.
      if (!isMarkdown && type !== "text/plain") {
        await res.body?.cancel().catch(() => undefined);
        throw errors.unsupportedContentType(type, url);
      }
      const text = await readBody(res, url, ctx.maxBodyBytes);
      if (looksLikeHtml(text)) throw errors.unsupportedContentType(`${type} (HTML body)`, url);
      return {
        notModified: false,
        finalUrl,
        contentType,
        body: text,
        etag: res.headers.get("etag"),
        lastModified: res.headers.get("last-modified"),
        cacheControl: res.headers.get("cache-control"),
        textOnly: true,
      };
    }
    if (type && !isMarkdown && !isHtmlType) {
      await res.body?.cancel().catch(() => undefined);
      throw errors.unsupportedContentType(type, url);
    }

    const body = await readBody(res, url, ctx.maxBodyBytes);

    if (!type && !looksLikeHtml(body)) {
      throw errors.unsupportedContentType("", url);
    }
    return {
      notModified: false,
      finalUrl,
      contentType,
      body,
      etag: res.headers.get("etag"),
      lastModified: res.headers.get("last-modified"),
      cacheControl: res.headers.get("cache-control"),
      textOnly: false,
    };
  } catch (err) {
    throw mapError(err, url, ctx.totalMs, proxy, ctx.proxyEnv, ctx.policy);
  }
}

// ----------------------------------------------------------------------- retry

/** Wait (ms) before the next attempt, or null if the error is not retryable. */
function retryDelayMs(err: unknown, attempt: number, random: () => number): number | null {
  let retryAfter: number | undefined;
  if (err instanceof HttpFailure) {
    if (!RETRY_STATUS_CODES.includes(err.status)) return null;
    retryAfter = err.retryAfterMs;
  } else if (err instanceof NetworkFailure) {
    if (!err.transient) return null;
  } else {
    return null; // timeout, unsupported type, invalid URL, large body, etc.
  }
  if (retryAfter !== undefined) {
    // The server asked for more than we are willing to wait: retrying sooner would only hammer the host.
    if (retryAfter > RETRY_MAX_DELAY_MS) return null;
    return retryAfter;
  }
  // Exponential backoff with jitter between 50% and 100% of the nominal value.
  const nominal = RETRY_BASE_DELAY_MS * 2 ** attempt;
  return Math.min(Math.round(nominal * (0.5 + random() * 0.5)), RETRY_MAX_DELAY_MS);
}

async function fetchWithRetry(target: URL, ctx: FetchContext): Promise<RawFetch | TextFetch> {
  for (let attempt = 0; ; attempt++) {
    const remaining = ctx.deadline - ctx.now();
    if (remaining <= 0) throw errors.timeout(target.href, ctx.totalMs);
    try {
      return await fetchOnce(target, ctx, remaining);
    } catch (err) {
      if (attempt >= RETRY_MAX_RETRIES) throw err;
      const delay = retryDelayMs(err, attempt, ctx.random);
      if (delay === null) throw err;
      // No time to wait and still try again: fail now, without blowing the budget.
      if (delay >= ctx.deadline - ctx.now()) throw err;
      await ctx.sleep(delay);
    }
  }
}

// -------------------------------------------------------------------------- API

/** FetchOptions extensions meant for tests; the pipeline does not need to provide them. */
export interface FetchPageOptions extends FetchOptions {
  /** Default: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Default: the real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /** Default: Math.random (backoff jitter). */
  random?: () => number;
  /** Default: Date.now. */
  now?: () => number;
  /** Tests only: the network policy's DNS resolver and resolved-IP classifier. */
  netHooks?: PolicyHooks;
  /**
   * Narrow option (web2md_site_index): accepts only Markdown and text/plain that does not look like HTML. The
   * default still refuses text/plain. Turns off the alternative URLs.
   */
  textOnly?: boolean;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function fetchPage(rawUrl: string, opts: FetchPageOptions = {}): Promise<FetchResult> {
  const url = parseUrl(rawUrl);
  const env = opts.env ?? process.env;
  const proxyEnv = readProxyEnv(env);
  const policy = readNetworkPolicy(env, opts.netHooks);
  const now = opts.now ?? Date.now;
  const maxBytes = maxBodyBytes(env);

  const cache = opts.cache;
  if (!cacheEnabled(cache)) {
    const raw = await fetchNetwork(url, opts, proxyEnv, policy, now, maxBytes, undefined);
    if (raw.notModified) throw errors.network(url.href, "unexpected 304 response");
    const result = decodeRaw(raw.finalUrl, raw.contentType, raw.body, raw.textOnly, raw.requestedUrl);
    return cache ? { ...result, cache: "bypass" } : result;
  }

  // The network policy applies before any use of the cache: a host blocked after the fetch is not served.
  checkDestination(url, policy);
  const key = cacheKey(url, opts.textOnly ? "text" : opts.htmlOnly ? "html" : opts.preferMarkdown ? "prefer-md" : "");
  const entry = await readCacheEntry(cache.dir, key, maxBytes);
  if (entry && cache.mode === "use" && isFresh(entry.meta, cache.ttlMs, now())) {
    let finalUrl: URL | null = null;
    try {
      finalUrl = new URL(entry.meta.final_url);
    } catch {
      // invalid entry: go on to the network.
    }
    // The downgrade policy applies again on every use: an entry that reached http:// from https://
    // (allowed when it was written) is not served after WEB2MD_ALLOW_HTTPS_DOWNGRADE is turned off; the
    // fetch goes on to the network, which refuses the redirect with the usual message.
    const downgraded =
      finalUrl !== null && url.protocol === "https:" && finalUrl.protocol === "http:" && !policy.allowHttpsDowngrade;
    if (finalUrl && !downgraded) {
      await assertCachedDestinationAllowed([url, finalUrl], policy, proxyEnv);
      const m = entry.meta;
      const decoded = decodeRaw(m.final_url, m.content_type, entry.body, m.text_only === true, m.requested_url);
      return { ...decoded, cache: "hit", fetchedAt: m.stored_at };
    }
  }

  const validators = entry
    ? { finalUrl: entry.meta.final_url, etag: entry.meta.etag, lastModified: entry.meta.last_modified }
    : undefined;
  const raw = await fetchNetwork(url, opts, proxyEnv, policy, now, maxBytes, validators);

  if (raw.notModified && entry) {
    const cc = raw.cacheControl ?? entry.meta.cache_control;
    if (parseCacheControl(cc).noStore) {
      await deleteCacheEntry(cache.dir, key);
    } else {
      await writeCacheEntry(cache, key, { ...entry.meta, cache_control: cc, stored_at: now() }, entry.body, now()).catch(
        logCacheError,
      );
    }
    const m = entry.meta;
    const requested = raw.requestedUrl ?? m.requested_url;
    return { ...decodeRaw(m.final_url, m.content_type, entry.body, m.text_only === true, requested), cache: "revalidated" };
  }
  if (raw.notModified) throw errors.network(url.href, "unexpected 304 response");

  if (parseCacheControl(raw.cacheControl).noStore) {
    if (entry) await deleteCacheEntry(cache.dir, key);
  } else {
    await writeCacheEntry(
      cache,
      key,
      {
        final_url: raw.finalUrl,
        content_type: raw.contentType,
        etag: raw.etag,
        last_modified: raw.lastModified,
        cache_control: raw.cacheControl,
        stored_at: now(),
        text_only: raw.textOnly,
        requested_url: raw.requestedUrl ?? null,
      },
      raw.body,
      now(),
    ).catch(logCacheError);
  }
  return { ...decodeRaw(raw.finalUrl, raw.contentType, raw.body, raw.textOnly, raw.requestedUrl), cache: "miss" };
}

function logCacheError(err: unknown): void {
  // A cache failure never brings down the conversion; the detail stays only in stderr.
  console.error("[web2md] could not write to the cache:", err instanceof Error ? err.message : err);
}

/** Context for the attempts of one call (dispatcher with the network policy, proxy, time budget). */
function buildContext(
  opts: FetchPageOptions,
  proxyEnv: ProxyEnv,
  policy: NetworkPolicy,
  now: () => number,
  maxBytes: number,
  validators: Validators | undefined,
): FetchContext {
  // Private network blocking: direct connections go through a lookup that validates the resolved IP.
  // With a proxy, it is the proxy that resolves the name (only the check of the URL's name/literal IP applies).
  const lookup = policy.blockPrivate ? getGuardedLookup(policy) : undefined;
  const dispatcher = getProxyDispatcher(proxyEnv, lookup) ?? (lookup ? getGuardedAgent(lookup) : undefined);
  // Node's built-in fetch does not safely accept a Dispatcher from another copy of undici:
  // with a proxy, we use undici's own fetch.
  const fetchImpl = opts.fetchImpl ?? (dispatcher ? (undiciFetch as unknown as typeof fetch) : globalThis.fetch);
  const totalMs = opts.timeoutMs ?? FETCH_TIMEOUT_MS;
  return {
    fetchImpl,
    dispatcher,
    proxyEnv,
    policy,
    maxBodyBytes: maxBytes,
    totalMs,
    deadline: now() + totalMs,
    now,
    sleep: opts.sleep ?? realSleep,
    random: opts.random ?? Math.random,
    validators,
    textOnly: opts.textOnly === true,
    htmlOnly: opts.htmlOnly === true && opts.textOnly !== true,
  };
}

function isMarkdownType(contentType: string | null): boolean {
  const { type } = parseContentType(contentType);
  return type === "text/markdown" || type === "text/x-markdown";
}

/** Bytes from the start of the body examined by looksLikeMarkdown. */
const MARKDOWN_PROBE_BYTES = 64 * 1024;

/**
 * Minimal sign of Markdown in a text/plain body (.md variant): ATX heading, list item, fenced code
 * block, inline link/image or GFM table. Short text with none of these (e.g. "Not Found") does not count.
 */
export function looksLikeMarkdown(body: Buffer): boolean {
  const text = body.subarray(0, MARKDOWN_PROBE_BYTES).toString("utf8");
  return (
    /^ {0,3}#{1,6}[ \t]+\S/m.test(text) ||
    /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]+\S/m.test(text) ||
    /^ {0,3}(?:`{3,}|~{3,})/m.test(text) ||
    /!?\[[^\]\n]{1,500}\]\([^)\s]{1,2000}\)/.test(text) ||
    /^ {0,3}\|?[ \t]*:?-{3,}:?[ \t]*\|/m.test(text)
  );
}

/** Without ctx.textResource, fetchOnce never returns raw text; this only narrows the type. */
function asRaw(result: RawFetch | TextFetch, url: URL): RawFetch {
  if ("kind" in result) throw errors.unsupportedContentType(result.contentType, url.href);
  return result;
}

/** Network fetch (with per-domain rewriting and fallback), optionally conditional. */
async function fetchNetwork(
  url: URL,
  opts: FetchPageOptions,
  proxyEnv: ProxyEnv,
  policy: NetworkPolicy,
  now: () => number,
  maxBytes: number,
  validators: Validators | undefined,
): Promise<RawFetch> {
  const ctx = buildContext(opts, proxyEnv, policy, now, maxBytes, validators);
  const { totalMs } = ctx;

  // Text-only (llms.txt) and HTML-only (selectors) do not try alternative URLs: those would bring Markdown.
  const alternatives = opts.textOnly || opts.htmlOnly ? [] : findAlternatives(url, opts.preferMarkdown === true);
  if (alternatives.length === 0) return asRaw(await fetchWithRetry(url, ctx), url);
  // The alternatives share the call's budget; only a definitive failure falls back to the next one.
  for (const alt of alternatives) {
    try {
      const result = asRaw(await fetchWithRetry(alt.url, { ...ctx, textOnly: alt.textOnly }), alt.url);
      // text/plain only counts as a .md variant if the body looks like Markdown: a "Not Found" or any other
      // text served with 200 must not replace the requested page.
      if (alt.textOnly && !result.notModified && !isMarkdownType(result.contentType) && !looksLikeMarkdown(result.body)) {
        continue;
      }
      const requested = new URL(url.href);
      requested.hash = "";
      return { ...result, requestedUrl: requested.href };
    } catch (err) {
      // An exhausted 429 (or any other status already retried) does not fall back to the original URL: it is the same host.
      if (!isDefinitiveMiss(err)) throw err;
    }
  }
  // The fallback has its own budget (totalMs remains the per-URL cap).
  return asRaw(await fetchWithRetry(url, { ...ctx, deadline: now() + totalMs }), url);
}

// ------------------------------------------------------- text resources (crawl)

/** Text resources that the crawl needs to read and that fetchPage refuses on purpose. */
export type TextResourceKind = "xml" | "robots" | "llms";

interface TextResourceSpec {
  accept: string;
  types: readonly string[];
  maxBytes: number;
}

/** Byte cap per resource: robots.txt up to 512 KiB (as in RFC 9309), sitemap up to 5 MiB. */
const TEXT_RESOURCES: Record<TextResourceKind, TextResourceSpec> = {
  xml: { accept: "application/xml, text/xml;q=0.9", types: ["application/xml", "text/xml"], maxBytes: 5 * 1024 * 1024 },
  robots: { accept: "text/plain", types: ["text/plain"], maxBytes: 512 * 1024 },
  // llms.txt: Markdown served as text/markdown or text/plain; the body is validated by looksLikeLlmsTxt.
  llms: {
    accept: "text/markdown, text/plain;q=0.9",
    types: ["text/markdown", "text/x-markdown", "text/plain"],
    maxBytes: 5 * 1024 * 1024,
  },
};

export interface TextResource {
  finalUrl: string;
  /** Content type received (empty if the server did not provide one). */
  contentType: string;
  text: string;
}

/**
 * Like fetchPage (same network policy at every hop, proxy, retry and limits), but accepts ONLY the types of
 * `kind` ("xml": application/xml and text/xml; "robots": text/plain; "llms": text/markdown and text/plain) and returns the raw text, without conversion.
 * Used only by the crawl (sitemaps and robots.txt); fetchPage still refuses these types. No cache.
 */
export async function fetchTextResource(
  rawUrl: string,
  kind: TextResourceKind,
  opts: FetchPageOptions = {},
): Promise<TextResource> {
  const url = parseUrl(rawUrl);
  const env = opts.env ?? process.env;
  const base = buildContext(
    opts,
    readProxyEnv(env),
    readNetworkPolicy(env, opts.netHooks),
    opts.now ?? Date.now,
    maxBodyBytes(env),
    undefined,
  );
  const ctx: FetchContext = { ...base, textOnly: false, textResource: TEXT_RESOURCES[kind] };
  // Without the per-domain rewrite rules: they apply only to pages.
  const result = await fetchWithRetry(url, ctx);
  if (!("kind" in result)) throw errors.unsupportedContentType("", url.href);
  return { finalUrl: result.finalUrl, contentType: result.contentType, text: result.text };
}

/** HTTP status and Retry-After (ms) of an HTTP failure from fetchPage/fetchTextResource; null for other errors. */
export function httpFailureInfo(err: unknown): { status: number; retryAfterMs: number | undefined } | null {
  return err instanceof HttpFailure ? { status: err.status, retryAfterMs: err.retryAfterMs } : null;
}
