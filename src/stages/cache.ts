import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, unlink } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { effectiveEnv } from "../env.js";
import { defaultOutputDir, prepareOutputDir, resolveOutputDir, writeFileAtomic } from "../output.js";
import type { CacheMode, CacheOptions, FetchOptions } from "../types.js";
import { blockedError, checkDestination, type NetworkPolicy } from "./netpolicy.js";
import { selectProxy, type ProxyEnv } from "./proxy.js";

/**
 * Cache local de respostas HTTP (camada de fetch). Guarda a resposta bruta (corpo, content-type, URL final,
 * validadores e momento do fetch), nunca o Markdown: mudar mode/include_links/section continua valendo.
 * Chave: a URL pedida sem o fragmento. Fica em `<pasta de saída>/.cache/`, com as garantias da pasta de saída
 * (0700, gravação atômica, sem seguir link) e limpeza por idade e tamanho total.
 */

export const CACHE_TTL_ENV = "WEB2MD_CACHE_TTL_SECONDS";
export const CACHE_MAX_MB_ENV = "WEB2MD_CACHE_MAX_MB";
export const DEFAULT_CACHE_TTL_SECONDS = 600;
export const DEFAULT_CACHE_MAX_MB = 100;
/** Teto aceito para WEB2MD_CACHE_MAX_MB (valores maiores são ajustados). */
export const CACHE_MAX_MB_MAX = 10_240;
export const CACHE_SUBDIR = ".cache";

/** Entradas sem uso há mais que isso (ou 2x o TTL, o que for maior) são apagadas na limpeza. */
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Temporário de gravação que sobrou (processo morto) é descartado após esse tempo. */
const STALE_TEMP_MS = 60 * 60 * 1000;
/** Limpeza no máximo a cada minuto por pasta, ou antes se muito foi gravado desde a última. */
const PRUNE_INTERVAL_MS = 60 * 1000;
/** Teto da linha de metadados de uma entrada. */
const MAX_META_BYTES = 64 * 1024;
const ENTRY_VERSION = 1;

/** Nome das entradas (e dos temporários): a limpeza só toca nesse padrão. */
const ENTRY_RE = /^[0-9a-f]{64}\.entry(\.tmp-[0-9a-f]{12})?$/;

const isWindows = process.platform === "win32";

// ------------------------------------------------------------------ configuração

/** TTL em ms: WEB2MD_CACHE_TTL_SECONDS (0 desliga; inválido ou negativo cai no padrão). */
export function cacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = effectiveEnv(env[CACHE_TTL_ENV]);
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }
  return DEFAULT_CACHE_TTL_SECONDS * 1000;
}

/** Teto total em bytes: WEB2MD_CACHE_MAX_MB (0 desliga; inválido cai no padrão; acima do máximo é ajustado). */
export function cacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = effectiveEnv(env[CACHE_MAX_MB_ENV]);
  let mb = DEFAULT_CACHE_MAX_MB;
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) mb = Math.min(n, CACHE_MAX_MB_MAX);
  }
  return Math.round(mb * 1024 * 1024);
}

/** Configuração do cache a partir do ambiente (pasta de saída, TTL e teto). */
export function cacheOptionsFromEnv(mode: CacheMode = "use", env: NodeJS.ProcessEnv = process.env): CacheOptions {
  return {
    mode,
    dir: path.join(resolveOutputDir(env), CACHE_SUBDIR),
    ttlMs: cacheTtlMs(env),
    maxBytes: cacheMaxBytes(env),
  };
}

/**
 * Opções de fetch com o cache resolvido para a pipeline. Cache explícito em `fetchOpts.cache` prevalece;
 * com `fetchImpl` injetado (testes) e sem cache explícito, não há cache.
 */
export function withCacheOptions(fetchOpts: FetchOptions | undefined, mode: CacheMode | undefined): FetchOptions {
  const opts = { ...fetchOpts };
  if (opts.cache) {
    if (mode) opts.cache = { ...opts.cache, mode };
  } else if (!opts.fetchImpl) {
    opts.cache = cacheOptionsFromEnv(mode ?? "use");
  }
  return opts;
}

/** O cache está ativo para esta chamada (modo diferente de bypass, TTL e teto positivos)? */
export function cacheEnabled(opts: CacheOptions | undefined): opts is CacheOptions {
  return !!opts && opts.mode !== "bypass" && opts.ttlMs > 0 && opts.maxBytes > 0;
}

// ------------------------------------------------------------------ Cache-Control

export interface CacheDirectives {
  noStore: boolean;
  noCache: boolean;
  /** max-age em segundos, se presente. */
  maxAge?: number;
}

export function parseCacheControl(header: string | null | undefined): CacheDirectives {
  const out: CacheDirectives = { noStore: false, noCache: false };
  if (!header) return out;
  for (const part of header.split(",")) {
    const [rawName, ...rest] = part.split("=");
    const name = (rawName ?? "").trim().toLowerCase();
    const value = rest.join("=").trim().replace(/^"|"$/g, "");
    if (name === "no-store") out.noStore = true;
    else if (name === "no-cache") out.noCache = true;
    else if (name === "max-age" && /^\d+$/.test(value)) out.maxAge = Number(value);
  }
  return out;
}

// ------------------------------------------------------------------ entradas

/** Metadados de uma entrada (sem segredos: nada de cabeçalhos de requisição nem do proxy). */
export interface CacheEntryMeta {
  v: number;
  /** URL final (depois de redirects), para o frontmatter. */
  final_url: string;
  content_type: string | null;
  etag: string | null;
  last_modified: string | null;
  cache_control: string | null;
  /** Momento (ms) do fetch ou da última revalidação. */
  stored_at: number;
  body_bytes: number;
  /** Resposta de uma busca só-texto (variante .md, llms.txt): decodificada sempre como Markdown. */
  text_only?: boolean;
  /** URL pedida, quando o conteúdo veio de uma URL alternativa (variante .md). */
  requested_url?: string | null;
}

export interface CacheEntry {
  meta: CacheEntryMeta;
  body: Buffer;
}

/**
 * Chave do cache: a URL pedida, normalizada pelo parser de URL e sem o fragmento. `variant` separa buscas
 * que aceitam respostas diferentes para a mesma URL (prefer_markdown, só-texto), para uma não servir a outra.
 */
export function cacheKey(url: URL, variant = ""): string {
  const u = new URL(url.href);
  u.hash = "";
  return variant ? `${variant} ${u.href}` : u.href;
}

function entryPath(dir: string, key: string): string {
  return path.join(dir, `${createHash("sha256").update(key).digest("hex")}.entry`);
}

/** Dentro do TTL (e sem no-cache/max-age que obriguem revalidar)? */
export function isFresh(meta: CacheEntryMeta, ttlMs: number, now: number): boolean {
  const cc = parseCacheControl(meta.cache_control);
  if (cc.noCache || cc.noStore) return false;
  const limit = cc.maxAge === undefined ? ttlMs : Math.min(ttlMs, cc.maxAge * 1000);
  const age = now - meta.stored_at;
  return age >= 0 && age < limit;
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/**
 * Cria e valida a pasta do cache: a pasta de saída é preparada como em output.ts; a subpasta precisa ser
 * diretório real (não link), do usuário atual, e fica em 0700.
 */
async function prepareCacheDir(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  await prepareOutputDir(parent, parent === defaultOutputDir());
  await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`a pasta do cache ${dir} não é um diretório real; o cache foi ignorado`);
  }
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`a pasta do cache ${dir} pertence a outro usuário (uid ${st.uid}); o cache foi ignorado`);
  }
  if (!isWindows && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

/** A pasta existe como diretório real (não link) do usuário atual? Só então as entradas são lidas. */
async function trustedCacheDir(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir);
    const uid = currentUid();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

/** Lê uma entrada; null se não existe, está corrompida, é link, a pasta não é confiável ou passa dos limites. */
export async function readCacheEntry(dir: string, key: string, maxBodyBytes: number): Promise<CacheEntry | null> {
  if (!(await trustedCacheDir(dir))) return null;
  const file = entryPath(dir, key);
  let fh;
  try {
    // O_NOFOLLOW: um link no lugar da entrada não é seguido.
    fh = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBodyBytes + MAX_META_BYTES) return null;
    const data = await fh.readFile();
    const nl = data.indexOf(0x0a);
    if (nl <= 0 || nl > MAX_META_BYTES) return null;
    const meta = JSON.parse(data.subarray(0, nl).toString("utf8")) as Partial<CacheEntryMeta>;
    const body = data.subarray(nl + 1);
    if (
      meta.v !== ENTRY_VERSION ||
      typeof meta.final_url !== "string" ||
      typeof meta.stored_at !== "number" ||
      meta.body_bytes !== body.length ||
      body.length > maxBodyBytes
    ) {
      return null;
    }
    return {
      meta: {
        v: ENTRY_VERSION,
        final_url: meta.final_url,
        content_type: typeof meta.content_type === "string" ? meta.content_type : null,
        etag: typeof meta.etag === "string" ? meta.etag : null,
        last_modified: typeof meta.last_modified === "string" ? meta.last_modified : null,
        cache_control: typeof meta.cache_control === "string" ? meta.cache_control : null,
        stored_at: meta.stored_at,
        body_bytes: body.length,
        text_only: meta.text_only === true,
        requested_url: typeof meta.requested_url === "string" ? meta.requested_url : null,
      },
      body: Buffer.from(body),
    };
  } catch {
    return null;
  } finally {
    await fh.close().catch(() => undefined);
  }
}

const pruneState = new Map<string, { at: number; written: number }>();

/** Grava (atômico, 0600) uma entrada; entradas maiores que o teto total não são gravadas. */
export async function writeCacheEntry(
  opts: CacheOptions,
  key: string,
  entry: Omit<CacheEntryMeta, "v" | "body_bytes">,
  body: Buffer,
  now: number = Date.now(),
): Promise<void> {
  const meta: CacheEntryMeta = { v: ENTRY_VERSION, ...entry, body_bytes: body.length };
  const head = Buffer.from(`${JSON.stringify(meta)}\n`, "utf8");
  if (head.length > MAX_META_BYTES || head.length + body.length > opts.maxBytes) return;
  await prepareCacheDir(opts.dir);
  await writeFileAtomic(entryPath(opts.dir, key), Buffer.concat([head, body]));

  const state = pruneState.get(opts.dir) ?? { at: 0, written: 0 };
  state.written += head.length + body.length;
  if (now - state.at >= PRUNE_INTERVAL_MS || state.written > opts.maxBytes / 10) {
    state.at = now;
    state.written = 0;
    await pruneCache(opts.dir, opts.maxBytes, Math.max(CACHE_MAX_AGE_MS, 2 * opts.ttlMs), now);
  }
  pruneState.set(opts.dir, state);
}

/** Remove a entrada (ex.: resposta passou a vir com no-store). */
export async function deleteCacheEntry(dir: string, key: string): Promise<void> {
  const file = entryPath(dir, key);
  try {
    const st = await lstat(file);
    if (st.isFile() || st.isSymbolicLink()) await unlink(file);
  } catch {
    // não existe: nada a fazer.
  }
}

/**
 * Limpeza: apaga temporários velhos, entradas mais antigas que `maxAgeMs` e, se o total passar de `maxBytes`,
 * as entradas menos recentes até caber. Só toca em arquivos regulares no padrão das entradas.
 */
export async function pruneCache(dir: string, maxBytes: number, maxAgeMs: number, now: number = Date.now()): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  const kept: Array<{ file: string; size: number; mtime: number }> = [];
  for (const name of names) {
    const m = ENTRY_RE.exec(name);
    if (!m) continue;
    const file = path.join(dir, name);
    try {
      const st = await lstat(file);
      if (!st.isFile()) continue;
      const age = now - st.mtimeMs;
      if (age > (m[1] ? STALE_TEMP_MS : maxAgeMs)) {
        await unlink(file);
        removed++;
        continue;
      }
      if (!m[1]) kept.push({ file, size: st.size, mtime: st.mtimeMs });
    } catch {
      // sumiu ou sem permissão: segue.
    }
  }
  let total = kept.reduce((sum, e) => sum + e.size, 0);
  if (total > maxBytes) {
    kept.sort((a, b) => a.mtime - b.mtime);
    for (const e of kept) {
      if (total <= maxBytes) break;
      try {
        await unlink(e.file);
        total -= e.size;
        removed++;
      } catch {
        // segue.
      }
    }
  }
  return removed;
}

// ------------------------------------------------------------------ política de rede

/**
 * Antes de servir uma entrada sem rede, aplica a política de rede atual à URL pedida e à URL final:
 * allowlist/blocklist e nomes/IPs privados; com bloqueio de rede privada (e sem proxy para o host), também
 * resolve o nome e recusa se algum endereço for privado, como a conexão faria. Falha de resolução recusa.
 */
export async function assertCachedDestinationAllowed(
  urls: URL[],
  policy: NetworkPolicy,
  proxyEnv: ProxyEnv,
): Promise<void> {
  for (const url of urls) {
    checkDestination(url, policy);
    if (!policy.blockPrivate || selectProxy(url, proxyEnv)) continue;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (net.isIP(host) !== 0) continue; // IP literal: já validado por checkDestination.
    let addresses: Array<{ address: string }>;
    try {
      addresses = await policy.resolver(host);
    } catch {
      throw blockedError();
    }
    if (addresses.length === 0 || addresses.some((a) => policy.isPrivateResolved(a.address))) throw blockedError();
  }
}
