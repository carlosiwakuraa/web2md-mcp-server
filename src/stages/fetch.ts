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

// ------------------------------------------------------------ regras por domínio

/**
 * Regra de reescrita de URL por domínio. `rewrite` devolve a URL alternativa a
 * tentar primeiro, ou null se a regra não se aplica. Se a alternativa falhar
 * (HTTP 4xx ou content-type não suportado), caímos para a URL original.
 */
interface DomainRule {
  /** Hostname exato ou sufixo de domínio (ex.: "developer.apple.com"). */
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

/** URL alternativa tentada antes da original; `textOnly` restringe a resposta a Markdown/text/plain. */
interface Alternative {
  url: URL;
  textOnly: boolean;
}

/**
 * Variantes `.md` de uma URL (prefer_markdown): `/a/b` -> `/a/b.md`; `/a/b/` -> `/a/b/index.md` e
 * `/a/b.md`; URL que já termina em `.md` não tem variante. A query é preservada e o fragmento descartado.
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

/** Alternativas a tentar antes da URL original: regras de domínio e, com prefer_markdown, as variantes `.md`. */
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

// ------------------------------------------------------------------ utilitários

/** Erro HTTP com o status preservado (para decidir o fallback). */
class HttpFailure extends Web2mdError {
  constructor(
    readonly status: number,
    url: string,
    /** Espera pedida pelo servidor via Retry-After, em ms (sem teto aplicado). */
    readonly retryAfterMs?: number,
  ) {
    // Retry-After acima do teto: não retentamos; avisa na mensagem (texto base preservado).
    const base = errors.http(status, url);
    const wait =
      retryAfterMs !== undefined && RETRY_STATUS_CODES.includes(status) && retryAfterMs > RETRY_MAX_DELAY_MS
        ? formatWait(retryAfterMs)
        : undefined;
    super(
      base.code,
      wait === undefined
        ? base.message
        : `${base.message}. O servidor pediu para aguardar ${wait} antes de nova tentativa; não repeti automaticamente.`,
    );
  }
}

/** Falha de rede/proxy, marcando se vale nova tentativa. */
class NetworkFailure extends Web2mdError {
  constructor(
    base: Web2mdError,
    readonly transient: boolean,
  ) {
    super(base.code, base.message);
  }
}

/**
 * Falha "definitiva" de uma URL alternativa, que autoriza cair para a próxima: HTTP 4xx que não é
 * repetido (429 esgotado não conta: é o mesmo host) ou content-type não suportado. Rede, timeout,
 * bloqueio da política de rede e 5xx nunca contam.
 */
export function isDefinitiveMiss(err: unknown): boolean {
  return (
    (err instanceof HttpFailure && err.status >= 400 && err.status < 500 && !RETRY_STATUS_CODES.includes(err.status)) ||
    (err instanceof Web2mdError && err.code === "UNSUPPORTED_CONTENT_TYPE")
  );
}

/** Teto aplicado ao Retry-After lido (valores absurdos viram um número finito). */
const RETRY_AFTER_CAP_MS = 7 * 24 * 3600 * 1000;

/** Retry-After em segundos ou data HTTP -> ms (>= 0, limitado a 7 dias); undefined se ausente/inválido. */
export function parseRetryAfter(header: string | null | undefined, nowMs: number): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Math.min(Math.round(Number(value) * 1000), RETRY_AFTER_CAP_MS);
  const date = Date.parse(value);
  if (Number.isNaN(date)) return undefined;
  return Math.min(Math.max(0, date - nowMs), RETRY_AFTER_CAP_MS);
}

/** Espera legível ("120 s", "2 h", "mais de 24 h"), nunca notação científica nem "Infinity". */
function formatWait(ms: number): string {
  const seconds = Number.isFinite(ms) ? Math.ceil(ms / 1000) : Number.POSITIVE_INFINITY;
  if (seconds <= 3600) return `${seconds} s`;
  if (seconds <= 24 * 3600) return `${Math.ceil(seconds / 3600)} h`;
  return "mais de 24 h";
}

/** Texto da URL para mensagens: corta entradas gigantes. */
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

/** Limite do corpo em bytes: WEB2MD_MAX_BODY_MB (1–50, valores fora da faixa são ajustados) ou o padrão. */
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

/** Todos os `code` na cadeia de causas (inclui AggregateError). */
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

/** Códigos que, com proxy em uso, indicam falha ao alcançar o próprio proxy. */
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
  // Bloqueio no lookup da conexão (IP resolvido privado): mesma mensagem do bloqueio por nome/IP literal.
  if (codes.includes(BLOCKED_CODE)) return new Web2mdError("NETWORK_ERROR", BLOCKED_MESSAGE);
  // Com a política ativa, falhas de conexão não distinguem o motivo (evita mapear a rede interna).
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
  // `code` de DOMException é numérico; só usamos códigos textuais (ex.: ECONNRESET).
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

/** Lê o corpo como stream, abortando se passar de MAX_BODY_BYTES. */
async function readBody(res: Response, url: string, maxBytes: number): Promise<Buffer> {
  const limitMb = +(maxBytes / (1024 * 1024)).toFixed(1);
  const tooBig = () =>
    errors.network(url, `a resposta excede o limite de ${limitMb} MB e foi descartada`);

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

// ------------------------------------------------------------------- decodificação

/** Normaliza o nome do charset; null se o iconv-lite não o conhece. */
function normalizeCharset(label: string | null | undefined): string | null {
  if (!label) return null;
  let name = label.trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (!name) return null;
  // Convenção web (WHATWG): latin1/ascii são, na prática, windows-1252.
  if (["iso-8859-1", "iso8859-1", "latin1", "l1", "us-ascii", "ascii"].includes(name)) {
    name = "windows-1252";
  }
  if (name === "utf8") name = "utf-8";
  // utf-16 declarado em <meta> não pode ser real (o meta seria ilegível): trate como utf-8.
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
  // Cobre <meta charset="x"> e <meta http-equiv="Content-Type" content="...; charset=x">.
  const m = /<meta\s[^>]*?charset\s*=\s*["']?\s*([A-Za-z0-9_.:-]+)/i.exec(head);
  return m?.[1] ?? null;
}

function decodeWith(buf: Buffer, encoding: string): string {
  // stripBOM padrão do iconv-lite remove o BOM do início.
  return iconv.decode(buf, encoding);
}

function decodeText(buf: Buffer, headerCharset: string | undefined, isHtml: boolean): string {
  // 1. BOM tem precedência sobre qualquer declaração (como no HTML5).
  const bom = detectBom(buf);
  if (bom) return decodeWith(buf, bom.encoding);

  // 2. charset do header.
  const fromHeader = normalizeCharset(headerCharset);
  if (fromHeader) return decodeWith(buf, fromHeader);

  // 3. <meta> (só HTML).
  if (isHtml) {
    const fromMeta = normalizeCharset(sniffMetaCharset(buf));
    if (fromMeta && !fromMeta.startsWith("utf-16")) return decodeWith(buf, fromMeta);
  }

  // 4. UTF-8 válido é quase certamente UTF-8; senão, detecção automática.
  if (isValidUtf8(buf)) return decodeWith(buf, "utf-8");
  // Só o início: o chardet é O(n) em JS puro e travaria o event loop num corpo de dezenas de MB.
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

// --------------------------------------------------------------------- fetch único

/** Contexto compartilhado pelas tentativas de uma chamada a fetchPage. */
interface FetchContext {
  fetchImpl: typeof fetch;
  dispatcher: Dispatcher | undefined;
  proxyEnv: ProxyEnv;
  policy: NetworkPolicy;
  maxBodyBytes: number;
  /** Orçamento total (para a mensagem de timeout). */
  totalMs: number;
  /** Instante (Date.now) em que o orçamento acaba. */
  deadline: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  /** Revalidação de uma entrada do cache (requisição condicional). */
  validators?: Validators;
  /** Só Markdown e text/plain (que não pareça HTML); HTML vira content-type não suportado. */
  textOnly: boolean;
  /** Pede só HTML (seletores CSS precisam do DOM): Accept sem text/markdown. */
  htmlOnly: boolean;
  /** Só em fetchTextResource: aceita APENAS estes tipos de texto (nunca HTML/Markdown) e devolve o texto cru. */
  textResource?: TextResourceSpec;
}

/** Resultado de fetchOnce com ctx.textResource: o texto cru. */
type TextFetch = { kind: "text" } & TextResource;

/** Accept com seletores CSS: só HTML, para um servidor que negocia Markdown mandar a página com DOM. */
const HTML_ONLY_ACCEPT = "text/html, application/xhtml+xml;q=0.9";

/** Accept das buscas que só aceitam texto (variante .md, llms.txt). */
const TEXT_ONLY_ACCEPT = "text/markdown, text/plain;q=0.9";

/** Status de redirect seguidos manualmente (cada salto é validado antes de ser requisitado). */
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 10;

/** Validadores de uma entrada do cache, enviados só ao salto cuja URL é a URL final guardada. */
interface Validators {
  finalUrl: string;
  etag: string | null;
  lastModified: string | null;
}

/** Resposta bruta (já validada: status 2xx, tipo suportado, corpo dentro do limite) ou 304 da revalidação. */
type RawFetch =
  | {
      notModified: false;
      finalUrl: string;
      contentType: string | null;
      body: Buffer;
      etag: string | null;
      lastModified: string | null;
      cacheControl: string | null;
      /** Veio de uma busca só-texto: decodificar sempre como Markdown. */
      textOnly: boolean;
      /** URL pedida, quando a resposta veio de uma URL alternativa (variante .md). */
      requestedUrl?: string;
    }
  | { notModified: true; finalUrl: string; cacheControl: string | null; requestedUrl?: string };

/** Decodifica a resposta bruta (da rede ou do cache) no FetchResult. */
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
      if (hops >= MAX_REDIRECTS) throw errors.network(url, `mais de ${MAX_REDIRECTS} redirecionamentos`);
      let next: URL;
      try {
        next = new URL(location, current);
      } catch {
        throw errors.network(url, "redirecionamento com destino inválido");
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw errors.network(url, "redirecionamento para um esquema não suportado");
      }
      // Destino proibido tem precedência: o erro de downgrade não pode revelar nada sobre ele.
      checkDestination(next, ctx.policy);
      if (current.protocol === "https:" && next.protocol === "http:" && !ctx.policy.allowHttpsDowngrade) {
        throw errors.network(
          url,
          `o servidor redirecionou de https:// para http:// (conexão sem criptografia), o que foi recusado. Para permitir, defina ${ALLOW_DOWNGRADE_ENV}=1`,
        );
      }
      current = next;
    }
    const finalUrl = res.url || current.href;

    // 304 só vale como resposta a uma requisição condicional nossa (senão é um status inesperado).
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
      // Opção estreita (robots.txt/sitemaps do crawl): só os tipos pedidos (ou ausente), nunca HTML/Markdown.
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
      // Só nesta busca explícita text/plain é aceito; HTML (inclusive soft 404) e tipo ausente, não.
      if (!isMarkdown && type !== "text/plain") {
        await res.body?.cancel().catch(() => undefined);
        throw errors.unsupportedContentType(type, url);
      }
      const text = await readBody(res, url, ctx.maxBodyBytes);
      if (looksLikeHtml(text)) throw errors.unsupportedContentType(`${type} (corpo HTML)`, url);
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

/** Espera (ms) antes da próxima tentativa, ou null se o erro não é repetível. */
function retryDelayMs(err: unknown, attempt: number, random: () => number): number | null {
  let retryAfter: number | undefined;
  if (err instanceof HttpFailure) {
    if (!RETRY_STATUS_CODES.includes(err.status)) return null;
    retryAfter = err.retryAfterMs;
  } else if (err instanceof NetworkFailure) {
    if (!err.transient) return null;
  } else {
    return null; // timeout, tipo não suportado, URL inválida, corpo grande, etc.
  }
  if (retryAfter !== undefined) {
    // O servidor pediu mais do que toleramos esperar: retentar antes só martelaria o host.
    if (retryAfter > RETRY_MAX_DELAY_MS) return null;
    return retryAfter;
  }
  // Backoff exponencial com jitter entre 50% e 100% do valor nominal.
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
      // Sem tempo para esperar e ainda tentar de novo: falha agora, sem estourar o orçamento.
      if (delay >= ctx.deadline - ctx.now()) throw err;
      await ctx.sleep(delay);
    }
  }
}

// -------------------------------------------------------------------------- API

/** Extensões de FetchOptions voltadas a testes; a pipeline não precisa informá-las. */
export interface FetchPageOptions extends FetchOptions {
  /** Padrão: process.env. */
  env?: NodeJS.ProcessEnv;
  /** Padrão: setTimeout real. */
  sleep?: (ms: number) => Promise<void>;
  /** Padrão: Math.random (jitter do backoff). */
  random?: () => number;
  /** Padrão: Date.now. */
  now?: () => number;
  /** Só para testes: resolvedor de DNS e classificador de IPs resolvidos da política de rede. */
  netHooks?: PolicyHooks;
  /**
   * Opção estreita (web2md_site_index): aceita só Markdown e text/plain que não pareça HTML. O padrão
   * continua recusando text/plain. Desliga as URLs alternativas.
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
    if (raw.notModified) throw errors.network(url.href, "resposta 304 inesperada");
    const result = decodeRaw(raw.finalUrl, raw.contentType, raw.body, raw.textOnly, raw.requestedUrl);
    return cache ? { ...result, cache: "bypass" } : result;
  }

  // A política de rede vale antes de qualquer uso do cache: um host bloqueado depois do fetch não é servido.
  checkDestination(url, policy);
  const key = cacheKey(url, opts.textOnly ? "text" : opts.htmlOnly ? "html" : opts.preferMarkdown ? "prefer-md" : "");
  const entry = await readCacheEntry(cache.dir, key, maxBytes);
  if (entry && cache.mode === "use" && isFresh(entry.meta, cache.ttlMs, now())) {
    let finalUrl: URL | null = null;
    try {
      finalUrl = new URL(entry.meta.final_url);
    } catch {
      // entrada inválida: segue para a rede.
    }
    // A política de downgrade vale de novo a cada uso: uma entrada que chegou a http:// a partir de https://
    // (permitida quando foi gravada) não é servida depois que WEB2MD_ALLOW_HTTPS_DOWNGRADE é desligado; a
    // busca segue para a rede, que recusa o redirect com a mensagem de sempre.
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
  if (raw.notModified) throw errors.network(url.href, "resposta 304 inesperada");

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
  // Falha do cache nunca derruba a conversão; o detalhe fica só no stderr.
  console.error("[web2md] não foi possível gravar no cache:", err instanceof Error ? err.message : err);
}

/** Contexto das tentativas de uma chamada (dispatcher com a política de rede, proxy, orçamento de tempo). */
function buildContext(
  opts: FetchPageOptions,
  proxyEnv: ProxyEnv,
  policy: NetworkPolicy,
  now: () => number,
  maxBytes: number,
  validators: Validators | undefined,
): FetchContext {
  // Bloqueio de rede privada: conexões diretas passam por um lookup que valida o IP resolvido.
  // Com proxy, quem resolve o nome é o proxy (só vale a checagem de nome/IP literal da URL).
  const lookup = policy.blockPrivate ? getGuardedLookup(policy) : undefined;
  const dispatcher = getProxyDispatcher(proxyEnv, lookup) ?? (lookup ? getGuardedAgent(lookup) : undefined);
  // O fetch embutido do Node não aceita com segurança um Dispatcher de outra cópia do undici:
  // com proxy, usamos o fetch do próprio undici.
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

/** Bytes do início do corpo examinados por looksLikeMarkdown. */
const MARKDOWN_PROBE_BYTES = 64 * 1024;

/**
 * Sinal mínimo de Markdown num corpo text/plain (variante .md): heading ATX, item de lista, bloco de código
 * cercado, link/imagem inline ou tabela GFM. Texto curto sem nada disso (ex.: "Not Found") não conta.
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

/** Sem ctx.textResource, fetchOnce nunca devolve texto cru; isto só estreita o tipo. */
function asRaw(result: RawFetch | TextFetch, url: URL): RawFetch {
  if ("kind" in result) throw errors.unsupportedContentType(result.contentType, url.href);
  return result;
}

/** Busca na rede (com reescrita por domínio e fallback), opcionalmente condicional. */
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

  // Só-texto (llms.txt) e só-HTML (seletores) não tentam URLs alternativas: elas trariam Markdown.
  const alternatives = opts.textOnly || opts.htmlOnly ? [] : findAlternatives(url, opts.preferMarkdown === true);
  if (alternatives.length === 0) return asRaw(await fetchWithRetry(url, ctx), url);
  // As alternativas dividem o orçamento da chamada; só uma falha definitiva cai para a próxima.
  for (const alt of alternatives) {
    try {
      const result = asRaw(await fetchWithRetry(alt.url, { ...ctx, textOnly: alt.textOnly }), alt.url);
      // text/plain só vale como variante .md se o corpo parecer Markdown: um "Not Found" ou outro texto
      // qualquer servido com 200 não pode substituir a página pedida.
      if (alt.textOnly && !result.notModified && !isMarkdownType(result.contentType) && !looksLikeMarkdown(result.body)) {
        continue;
      }
      const requested = new URL(url.href);
      requested.hash = "";
      return { ...result, requestedUrl: requested.href };
    } catch (err) {
      // 429 (e demais status já retentados) esgotados não caem para a URL original: é o mesmo host.
      if (!isDefinitiveMiss(err)) throw err;
    }
  }
  // O fallback tem orçamento próprio (totalMs segue como teto por URL).
  return asRaw(await fetchWithRetry(url, { ...ctx, deadline: now() + totalMs }), url);
}

// ------------------------------------------------------- recursos de texto (crawl)

/** Recursos de texto que o crawl precisa ler e que fetchPage recusa de propósito. */
export type TextResourceKind = "xml" | "robots" | "llms";

interface TextResourceSpec {
  accept: string;
  types: readonly string[];
  maxBytes: number;
}

/** Teto de bytes por recurso: robots.txt até 512 KiB (como no RFC 9309), sitemap até 5 MiB. */
const TEXT_RESOURCES: Record<TextResourceKind, TextResourceSpec> = {
  xml: { accept: "application/xml, text/xml;q=0.9", types: ["application/xml", "text/xml"], maxBytes: 5 * 1024 * 1024 },
  robots: { accept: "text/plain", types: ["text/plain"], maxBytes: 512 * 1024 },
  // llms.txt: Markdown servido como text/markdown ou text/plain; o corpo é validado por looksLikeLlmsTxt.
  llms: {
    accept: "text/markdown, text/plain;q=0.9",
    types: ["text/markdown", "text/x-markdown", "text/plain"],
    maxBytes: 5 * 1024 * 1024,
  },
};

export interface TextResource {
  finalUrl: string;
  /** Content-type recebido (vazio se o servidor não informou). */
  contentType: string;
  text: string;
}

/**
 * Como fetchPage (mesma política de rede a cada salto, proxy, retry e limites), mas aceita SÓ os tipos de
 * `kind` ("xml": application/xml e text/xml; "robots": text/plain; "llms": text/markdown e text/plain) e devolve o texto cru, sem conversão.
 * Usado apenas pelo crawl (sitemaps e robots.txt); fetchPage continua recusando esses tipos. Sem cache.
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
  // Sem as regras de reescrita por domínio: elas valem só para páginas.
  const result = await fetchWithRetry(url, ctx);
  if (!("kind" in result)) throw errors.unsupportedContentType("", url.href);
  return { finalUrl: result.finalUrl, contentType: result.contentType, text: result.text };
}

/** Status HTTP e Retry-After (ms) de uma falha HTTP de fetchPage/fetchTextResource; null para outros erros. */
export function httpFailureInfo(err: unknown): { status: number; retryAfterMs: number | undefined } | null {
  return err instanceof HttpFailure ? { status: err.status, retryAfterMs: err.retryAfterMs } : null;
}
