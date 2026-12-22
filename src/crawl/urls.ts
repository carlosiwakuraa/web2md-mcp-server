/** URL normalization and filters for the crawl. Pure, no I/O. */

/** File extensions that are not HTML pages: they never enter the crawl. */
const NON_HTML_EXTENSIONS = new Set(
  (
    "png jpg jpeg gif svg webp avif ico bmp tif tiff heic psd " +
    "pdf ps eps doc docx xls xlsx ppt pptx odt ods odp rtf epub mobi csv tsv " +
    "zip gz tgz bz2 xz 7z rar tar zst jar war apk ipa dmg pkg deb rpm msi exe bin iso img " +
    "mp3 mp4 m4a m4v wav ogg oga ogv webm mov avi mkv flac aac wmv " +
    "css js mjs cjs map json xml rss atom txt wasm woff woff2 ttf otf eot"
  ).split(" "),
);

/** true if the last path segment ends in an extension that is not a page (image, zip, pdf...). */
export function hasNonHtmlExtension(pathname: string): boolean {
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  if (dot <= 0) return false;
  return NON_HTML_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

/**
 * Resolves `raw` against `base` and normalizes it for the crawl: http(s) only, no credentials, no fragment.
 * Returns null for anything that is not a candidate page (mailto:, tel:, javascript:, invalid...).
 */
export function normalizeCrawlUrl(raw: string, base?: string | URL): URL | null {
  let url: URL;
  try {
    url = base === undefined ? new URL(raw.trim()) : new URL(raw.trim(), base);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  url.hash = "";
  return url;
}

/** Default prefix: the directory of the root URL (`/docs/guide/intro` -> `/docs/guide/`; `/docs/` -> `/docs/`). */
export function defaultPathPrefix(root: URL): string {
  const path = root.pathname || "/";
  return path.slice(0, path.lastIndexOf("/") + 1) || "/";
}

/** Prefix provided by the user: always starts with "/" (no query or fragment). */
export function normalizePathPrefix(raw: string): string {
  const value = raw.trim().replace(/[?#].*$/, "");
  return value.startsWith("/") ? value : `/${value}`;
}

/**
 * Exclusion patterns. With `*` or `?` it is a path glob, matched against the WHOLE pathname: `*` = any
 * sequence without "/", `**` = any sequence (including "/"), `?` = one character that is not "/".
 * Without a wildcard it is a substring searched for in path+query.
 */
export function compileExcludes(patterns: readonly string[]): (url: URL) => boolean {
  const matchers = patterns.map((pattern): ((url: URL) => boolean) => {
    if (!/[*?]/.test(pattern)) return (url) => (url.pathname + url.search).includes(pattern);
    const tokens = tokenizeGlob(pattern);
    return (url) => globMatch(tokens, url.pathname);
  });
  return (url) => matchers.some((m) => m(url));
}

type GlobToken = { t: "lit"; c: string } | { t: "one" } | { t: "star" } | { t: "globstar" };

function tokenizeGlob(pattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "*") {
      let run = 1;
      while (pattern[i + 1] === "*") {
        i++;
        run++;
      }
      tokens.push({ t: run > 1 ? "globstar" : "star" });
    } else if (ch === "?") {
      tokens.push({ t: "one" });
    } else {
      tokens.push({ t: "lit", c: ch });
    }
  }
  return tokens;
}

/**
 * Glob matching by dynamic programming, O(pattern x text): no exponential RegExp backtracking.
 * Uses two reused Uint8Arrays and stops as soon as no prefix of the text matches any more.
 */
function globMatch(tokens: GlobToken[], text: string): boolean {
  const n = text.length;
  // prev[j] = 1 if the tokens seen so far match text[0..j).
  let prev = new Uint8Array(n + 1);
  let next = new Uint8Array(n + 1);
  prev[0] = 1;
  for (const token of tokens) {
    next.fill(0);
    let any = 0;
    if (token.t === "star" || token.t === "globstar") {
      next[0] = prev[0]!;
      any = next[0]!;
      const star = token.t === "star";
      for (let j = 1; j <= n; j++) {
        const v = prev[j]! || (next[j - 1]! && !(star && text.charCodeAt(j - 1) === 47 /* / */)) ? 1 : 0;
        next[j] = v;
        any |= v;
      }
    } else {
      const code = token.t === "lit" ? token.c.charCodeAt(0) : -1;
      for (let j = 1; j <= n; j++) {
        if (!prev[j - 1]) continue;
        const ch = text.charCodeAt(j - 1);
        const v = token.t === "one" ? (ch !== 47 ? 1 : 0) : ch === code ? 1 : 0;
        next[j] = v;
        any |= v;
      }
    }
    // No prefix of the text matches any more: the next tokens will not match either (cuts the cost in the common case).
    if (!any) return false;
    [prev, next] = [next, prev];
  }
  return prev[n] === 1;
}

/** Link targets of a Markdown document (`[x](url)`, `<https://...>`), resolved against `base`. */
export function markdownLinkTargets(markdown: string, base: string): string[] {
  const out: string[] = [];
  const inline = /\]\(\s*<?([^\s)<>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  for (let m = inline.exec(markdown); m; m = inline.exec(markdown)) out.push(m[1]!);
  const auto = /<(https?:\/\/[^\s<>]+)>/g;
  for (let m = auto.exec(markdown); m; m = auto.exec(markdown)) out.push(m[1]!);
  return out.map((href) => normalizeCrawlUrl(href, base)?.href).filter((h): h is string => h !== undefined);
}
