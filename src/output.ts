import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, lstatSync } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, stat, unlink } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_SAVED_DOC_BYTES,
  OUTPUT_DIR_ENV,
  RETENTION_DAYS_ENV,
} from "./constants.js";
import { effectiveEnv } from "./env.js";
import type { Mode } from "./types.js";

const MAX_SLUG_CHARS = 100;
/** Hex digits of the SHA-256 in the file name: 64 bits. */
const HASH_HEX_CHARS = 16;
/** A leftover write temporary (killed process) is discarded after this time. */
const STALE_TEMP_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Name of our files (and of the `.tmp-<hex>` temporaries): the cleanup only touches this pattern. */
const OWN_FILE_RE = /^[A-Za-z0-9._-]*-[0-9a-f]{16}(?:\.sel-[0-9a-f]{8})?(?:\.full)?\.md(\.tmp-[0-9a-f]{12})?$/;

const isWindows = process.platform === "win32";

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

/** Identifier of the current user for the folder name: uid (POSIX) or user name. */
function userTag(): string {
  const uid = currentUid();
  if (uid !== undefined) return String(uid);
  let name = "user";
  try {
    name = os.userInfo().username || name;
  } catch {
    // no user entry: keeps the generic one.
  }
  return name.replace(/[^A-Za-z0-9._-]+/g, "_") || "user";
}

/** `XDG_RUNTIME_DIR` only counts if it is absolute, exists as a real directory, is owned by the user and has no group/other access. */
function validRuntimeDir(value: string | undefined): string | undefined {
  const dir = effectiveEnv(value);
  if (!dir || isWindows || !path.isAbsolute(dir)) return undefined;
  try {
    const st = lstatSync(dir);
    const uid = currentUid();
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) return undefined;
    return dir;
  } catch {
    return undefined;
  }
}

/**
 * Default folder, per user: `$XDG_RUNTIME_DIR/web2md` (if valid) or `<tmpdir>/web2md-<uid|user>`.
 * It used to be `<tmpdir>/web2md`, predictable and shared between users on Linux.
 */
export function defaultOutputDir(env: NodeJS.ProcessEnv = process.env): string {
  const runtime = validRuntimeDir(env.XDG_RUNTIME_DIR);
  if (runtime) return path.join(runtime, "web2md");
  return path.join(os.tmpdir(), `web2md-${userTag()}`);
}

/** Expands a leading `~` (`~`, `~/x`, `~\x`); `~username` is not supported and is kept as a relative path. */
function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Output folder: `WEB2MD_OUTPUT_DIR` (with `~` expanded) or the default per-user folder.
 * Does not throw: a relative value is returned as is and saving fails with a clear error
 * (see `prepareOutputDir`), instead of depending on the client's cwd.
 */
export function resolveOutputDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = effectiveEnv(env[OUTPUT_DIR_ENV]);
  if (custom) {
    const expanded = expandHome(custom);
    return path.isAbsolute(expanded) ? path.resolve(expanded) : expanded;
  }
  return defaultOutputDir(env);
}

/**
 * Stable file name for the conversion: `<host>_<path>-<hash>[.full].md`.
 * The hash is the first 16 hex digits (64 bits) of the SHA-256 of the whole URL (with query). It is not an absolute
 * guarantee of uniqueness: an accidental collision is unlikely (~2^-33 with 2^16 URLs), but not impossible.
 * With CSS selectors, `selectorTag` (8 hex, see stages/selectors.ts) goes in as `.sel-<tag>` before `.full`,
 * so as not to overwrite the conversion without selectors; without it, the name is the same as always.
 */
export function outputFileName(pageUrl: string, mode: Mode, selectorTag?: string): string {
  let slug = pageUrl;
  try {
    const u = new URL(pageUrl);
    let pathname = u.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      // malformed percent-encoding: continue with the raw path.
    }
    slug = `${u.hostname}${pathname}`;
  } catch {
    // URL already validated by the schema; the fallback only avoids throwing here.
  }
  slug = slug
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9.-]+/g, "_")
    .replace(/^[_.]+|[_.]+$/g, "")
    .slice(0, MAX_SLUG_CHARS)
    .replace(/_+$/, "");
  const hash = createHash("sha256").update(pageUrl).digest("hex").slice(0, HASH_HEX_CHARS);
  const sel = selectorTag !== undefined && /^[0-9a-f]{8}$/.test(selectorTag) ? `.sel-${selectorTag}` : "";
  const suffix = mode === "full" ? ".full" : "";
  return `${slug || "page"}-${hash}${sel}${suffix}.md`;
}

const warnedDirs = new Set<string>();
const cleanedDirs = new Set<string>();

/**
 * Creates (0700) and validates the output folder.
 * - Default folder (`strict`): must be a real directory (not a link), owned by the current uid; if it is open to
 *   group/others, fixes it to 0700. Otherwise it refuses, and nothing is written.
 * - Folder chosen by the user: requires an absolute path and a directory; open permissions only produce a warning.
 */
export async function prepareOutputDir(dir: string, strict: boolean): Promise<void> {
  if (!path.isAbsolute(dir)) {
    throw new Error(
      `${OUTPUT_DIR_ENV} must be an absolute path (or start with ~): received "${dir}". Fix the value; the conversion was not saved.`,
    );
  }
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const uid = currentUid();
  if (strict) {
    const st = await lstat(dir);
    if (st.isSymbolicLink()) {
      throw new Error(`The output folder ${dir} is a symbolic link; refused to write to it. Remove it or set ${OUTPUT_DIR_ENV}.`);
    }
    if (!st.isDirectory()) {
      throw new Error(`The output folder ${dir} exists but is not a directory. Remove it or set ${OUTPUT_DIR_ENV}.`);
    }
    if (uid !== undefined && st.uid !== uid) {
      throw new Error(
        `The output folder ${dir} belongs to another user (uid ${st.uid}); refused to write to it. Set ${OUTPUT_DIR_ENV} to a folder of yours.`,
      );
    }
    if (!isWindows && (st.mode & 0o077) !== 0) await chmod(dir, 0o700);
    return;
  }
  const st = await stat(dir);
  if (!st.isDirectory()) throw new Error(`${OUTPUT_DIR_ENV} points to something that is not a directory: ${dir}.`);
  if (!isWindows && (st.mode & 0o077) !== 0 && !warnedDirs.has(dir)) {
    warnedDirs.add(dir);
    console.error(
      `[web2md] warning: the output folder ${dir} is accessible to other users (mode ${(st.mode & 0o777).toString(8)}); they may be able to read the saved content. Consider chmod 700.`,
    );
  }
}

/** Retention days: `WEB2MD_RETENTION_DAYS` (0 disables) or the default; an invalid value falls back to the default. */
function retentionDays(env: NodeJS.ProcessEnv): { days: number; explicit: boolean } {
  const raw = effectiveEnv(env[RETENTION_DAYS_ENV]);
  if (raw !== undefined) {
    const n = Number(raw);
    if (Number.isFinite(n) && n >= 0) return { days: n, explicit: true };
  }
  return { days: DEFAULT_RETENTION_DAYS, explicit: false };
}

/**
 * Deletes our files (name matching `...-<16 hex>[.sel-<8 hex>][.full].md` and `.tmp-` temporaries) older than
 * `days` days. Ignores everything that does not match the pattern, links and subfolders. `days <= 0` does nothing.
 * Returns how many files were removed.
 */
export async function cleanupOldFiles(dir: string, days: number, now: number = Date.now()): Promise<number> {
  if (!(days > 0)) return 0;
  let removed = 0;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const m = OWN_FILE_RE.exec(name);
    if (!m) continue;
    const limit = m[1] ? Math.min(days * DAY_MS, STALE_TEMP_MS) : days * DAY_MS;
    const file = path.join(dir, name);
    try {
      const st = await lstat(file);
      if (!st.isFile() || now - st.mtimeMs <= limit) continue;
      await unlink(file);
      removed++;
    } catch {
      // vanished or no permission: continue.
    }
  }
  return removed;
}

/**
 * Opportunistic cleanup, at most once per process and folder. In the default folder the 7-day default applies;
 * in a folder chosen by the user it only runs if `WEB2MD_RETENTION_DAYS` is explicitly set.
 */
async function cleanupOnce(dir: string, strict: boolean, env: NodeJS.ProcessEnv): Promise<void> {
  if (cleanedDirs.has(dir)) return;
  cleanedDirs.add(dir);
  const { days, explicit } = retentionDays(env);
  if (!strict && !explicit) return;
  try {
    await cleanupOldFiles(dir, days);
  } catch {
    // cleanup is best-effort.
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rename with a few retries on Windows, where replacing a file held open by a reader fails with EPERM/EBUSY. */
async function renameReplace(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (!isWindows || attempt >= 4 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw err;
      await sleep(25 * (attempt + 1));
    }
  }
}

/**
 * Writes atomically: writes to `<name>.tmp-<random>` (`wx` flags, 0600, without following links),
 * fsync and `rename` over the destination, so a concurrent reader never sees a partial file. Refuses a
 * destination that is a link or is not a regular file.
 */
export async function writeFileAtomic(file: string, document: string | Uint8Array): Promise<void> {
  const tmp = `${file}.tmp-${randomBytes(6).toString("hex")}`;
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  const fh = await open(tmp, flags, 0o600);
  try {
    try {
      await (typeof document === "string" ? fh.writeFile(document, "utf8") : fh.writeFile(document));
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      const st = await lstat(file);
      if (!st.isFile()) throw new Error(`the destination ${file} exists and is not a regular file (link or folder); refused to overwrite it.`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
    await renameReplace(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => undefined);
    throw err;
  }
}

/** Writes the full document (without pagination) and returns the absolute path of the file. */
export async function saveConversion(
  document: string,
  pageUrl: string,
  mode: Mode,
  dir: string = resolveOutputDir(),
  selectorTag?: string,
): Promise<string> {
  if (Buffer.byteLength(document, "utf8") > MAX_SAVED_DOC_BYTES) {
    throw new Error(
      `The document exceeds the ${Math.round(MAX_SAVED_DOC_BYTES / 1024 / 1024)} MB limit for saving; it was not saved.`,
    );
  }
  const strict = dir === defaultOutputDir();
  await prepareOutputDir(dir, strict);
  await cleanupOnce(dir, strict, process.env);
  const file = path.join(dir, outputFileName(pageUrl, mode, selectorTag));
  await writeFileAtomic(file, document);
  return file;
}
