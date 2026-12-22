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
 * Local cache of HTTP responses (fetch layer). Stores the raw response (body, content type, final URL,
 * validators and fetch time), never the Markdown: changing mode/include_links/section still takes effect.
 * Key: the requested URL without the fragment. Lives in `<output folder>/.cache/`, with the output folder's guarantees
 * (0700, atomic writes, no link following) and cleanup by age and total size.
 */

export const CACHE_TTL_ENV = "WEB2MD_CACHE_TTL_SECONDS";
export const CACHE_MAX_MB_ENV = "WEB2MD_CACHE_MAX_MB";
export const DEFAULT_CACHE_TTL_SECONDS = 600;
export const DEFAULT_CACHE_MAX_MB = 100;
/** Maximum accepted for WEB2MD_CACHE_MAX_MB (larger values are clamped). */
export const CACHE_MAX_MB_MAX = 10_240;
export const CACHE_SUBDIR = ".cache";

/** Entries unused for longer than this (or 2x the TTL, whichever is greater) are deleted during cleanup. */
const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A leftover temporary write file (dead process) is discarded after this time. */
const STALE_TEMP_MS = 60 * 60 * 1000;
/** Cleanup at most once a minute per folder, or sooner if a lot was written since the last one. */
const PRUNE_INTERVAL_MS = 60 * 1000;
/** Cap on an entry's metadata line. */
const MAX_META_BYTES = 64 * 1024;
const ENTRY_VERSION = 1;

/** Name of the entries (and of the temporary files): cleanup only touches this pattern. */
const ENTRY_RE = /^[0-9a-f]{64}\.entry(\.tmp-[0-9a-f]{12})?$/;

const isWindows = process.platform === "win32";

// ------------------------------------------------------------------ configuration

/** TTL in ms: WEB2MD_CACHE_TTL_SECONDS (0 turns it off; invalid or negative falls back to the default). */
export function cacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = effectiveEnv(env[CACHE_TTL_ENV]);
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 1000);
  }
  return DEFAULT_CACHE_TTL_SECONDS * 1000;
}

/** Total cap in bytes: WEB2MD_CACHE_MAX_MB (0 turns it off; invalid falls back to the default; above the maximum is clamped). */
export function cacheMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = effectiveEnv(env[CACHE_MAX_MB_ENV]);
  let mb = DEFAULT_CACHE_MAX_MB;
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) mb = Math.min(n, CACHE_MAX_MB_MAX);
  }
  return Math.round(mb * 1024 * 1024);
}

/** Cache configuration from the environment (output folder, TTL and cap). */
export function cacheOptionsFromEnv(mode: CacheMode = "use", env: NodeJS.ProcessEnv = process.env): CacheOptions {
  return {
    mode,
    dir: path.join(resolveOutputDir(env), CACHE_SUBDIR),
    ttlMs: cacheTtlMs(env),
    maxBytes: cacheMaxBytes(env),
  };
}

/**
 * Fetch options with the cache resolved for the pipeline. An explicit cache in `fetchOpts.cache` prevails;
 * with an injected `fetchImpl` (tests) and no explicit cache, there is no cache.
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

/** Is the cache active for this call (mode other than bypass, positive TTL and cap)? */
export function cacheEnabled(opts: CacheOptions | undefined): opts is CacheOptions {
  return !!opts && opts.mode !== "bypass" && opts.ttlMs > 0 && opts.maxBytes > 0;
}

// ------------------------------------------------------------------ Cache-Control

export interface CacheDirectives {
  noStore: boolean;
  noCache: boolean;
  /** max-age in seconds, if present. */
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

// ------------------------------------------------------------------ entries

/** Metadata of an entry (no secrets: no request headers and nothing from the proxy). */
export interface CacheEntryMeta {
  v: number;
  /** Final URL (after redirects), for the frontmatter. */
  final_url: string;
  content_type: string | null;
  etag: string | null;
  last_modified: string | null;
  cache_control: string | null;
  /** Time (ms) of the fetch or of the last revalidation. */
  stored_at: number;
  body_bytes: number;
  /** Response from a text-only fetch (.md variant, llms.txt): always decoded as Markdown. */
  text_only?: boolean;
  /** Requested URL, when the content came from an alternative URL (.md variant). */
  requested_url?: string | null;
}

export interface CacheEntry {
  meta: CacheEntryMeta;
  body: Buffer;
}

/**
 * Cache key: the requested URL, normalized by the URL parser and without the fragment. `variant` separates fetches
 * that accept different responses for the same URL (prefer_markdown, text-only), so one does not serve the other.
 */
export function cacheKey(url: URL, variant = ""): string {
  const u = new URL(url.href);
  u.hash = "";
  return variant ? `${variant} ${u.href}` : u.href;
}

function entryPath(dir: string, key: string): string {
  return path.join(dir, `${createHash("sha256").update(key).digest("hex")}.entry`);
}

/** Within the TTL (and without a no-cache/max-age that forces revalidation)? */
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
 * Creates and validates the cache folder: the output folder is prepared as in output.ts; the subfolder must be
 * a real directory (not a link), owned by the current user, and is set to 0700.
 */
async function prepareCacheDir(dir: string): Promise<void> {
  const parent = path.dirname(dir);
  await prepareOutputDir(parent, parent === defaultOutputDir());
  await mkdir(dir, { mode: 0o700 }).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "EEXIST") throw err;
  });
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`the cache folder ${dir} is not a real directory; the cache was ignored`);
  }
  const uid = currentUid();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`the cache folder ${dir} belongs to another user (uid ${st.uid}); the cache was ignored`);
  }
  if (!isWindows && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
}

/** Does the folder exist as a real directory (not a link) owned by the current user? Only then are entries read. */
async function trustedCacheDir(dir: string): Promise<boolean> {
  try {
    const st = await lstat(dir);
    const uid = currentUid();
    return st.isDirectory() && !st.isSymbolicLink() && (uid === undefined || st.uid === uid);
  } catch {
    return false;
  }
}

/** Reads an entry; null if it does not exist, is corrupted, is a link, the folder is not trusted or it exceeds the limits. */
export async function readCacheEntry(dir: string, key: string, maxBodyBytes: number): Promise<CacheEntry | null> {
  if (!(await trustedCacheDir(dir))) return null;
  const file = entryPath(dir, key);
  let fh;
  try {
    // O_NOFOLLOW: a link in place of the entry is not followed.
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

/** Writes (atomically, 0600) an entry; entries larger than the total cap are not written. */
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

/** Removes the entry (e.g. the response started coming with no-store). */
export async function deleteCacheEntry(dir: string, key: string): Promise<void> {
  const file = entryPath(dir, key);
  try {
    const st = await lstat(file);
    if (st.isFile() || st.isSymbolicLink()) await unlink(file);
  } catch {
    // does not exist: nothing to do.
  }
}

/**
 * Cleanup: deletes old temporary files, entries older than `maxAgeMs` and, if the total exceeds `maxBytes`,
 * the least recent entries until it fits. Only touches regular files matching the entry pattern.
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
      // gone or no permission: carry on.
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
        // carry on.
      }
    }
  }
  return removed;
}

// ------------------------------------------------------------------ network policy

/**
 * Before serving an entry without the network, applies the current network policy to the requested URL and the final URL:
 * allowlist/blocklist and private names/IPs; with private network blocking (and no proxy for the host), it also
 * resolves the name and refuses if any address is private, as the connection would. A resolution failure refuses.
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
    if (net.isIP(host) !== 0) continue; // literal IP: already validated by checkDestination.
    let addresses: Array<{ address: string }>;
    try {
      addresses = await policy.resolver(host);
    } catch {
      throw blockedError();
    }
    if (addresses.length === 0 || addresses.some((a) => policy.isPrivateResolved(a.address))) throw blockedError();
  }
}
