/** Normalização e filtros de URL do crawl. Puro, sem I/O. */

/** Extensões de arquivo que não são páginas HTML: nunca entram no crawl. */
const NON_HTML_EXTENSIONS = new Set(
  (
    "png jpg jpeg gif svg webp avif ico bmp tif tiff heic psd " +
    "pdf ps eps doc docx xls xlsx ppt pptx odt ods odp rtf epub mobi csv tsv " +
    "zip gz tgz bz2 xz 7z rar tar zst jar war apk ipa dmg pkg deb rpm msi exe bin iso img " +
    "mp3 mp4 m4a m4v wav ogg oga ogv webm mov avi mkv flac aac wmv " +
    "css js mjs cjs map json xml rss atom txt wasm woff woff2 ttf otf eot"
  ).split(" "),
);

/** true se o último segmento do caminho termina numa extensão que não é página (imagem, zip, pdf...). */
export function hasNonHtmlExtension(pathname: string): boolean {
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  const dot = last.lastIndexOf(".");
  if (dot <= 0) return false;
  return NON_HTML_EXTENSIONS.has(last.slice(dot + 1).toLowerCase());
}

/**
 * Resolve `raw` contra `base` e normaliza para o crawl: só http(s), sem credenciais, sem fragmento.
 * Devolve null para o que não é uma página candidata (mailto:, tel:, javascript:, inválida...).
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

/** Prefixo padrão: o diretório da URL raiz (`/docs/guide/intro` -> `/docs/guide/`; `/docs/` -> `/docs/`). */
export function defaultPathPrefix(root: URL): string {
  const path = root.pathname || "/";
  return path.slice(0, path.lastIndexOf("/") + 1) || "/";
}

/** Prefixo informado pelo usuário: sempre começa com "/" (sem query nem fragmento). */
export function normalizePathPrefix(raw: string): string {
  const value = raw.trim().replace(/[?#].*$/, "");
  return value.startsWith("/") ? value : `/${value}`;
}

/**
 * Padrões de exclusão. Com `*` ou `?` é um glob de caminho, casado com o pathname INTEIRO: `*` = qualquer
 * sequência sem "/", `**` = qualquer sequência (inclusive "/"), `?` = um caractere que não é "/".
 * Sem curinga é uma substring procurada em caminho+query.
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
 * Casamento de glob por programação dinâmica, O(padrão x texto): sem backtracking exponencial de RegExp.
 * Usa dois Uint8Array reaproveitados e para assim que nenhum prefixo do texto casa mais.
 */
function globMatch(tokens: GlobToken[], text: string): boolean {
  const n = text.length;
  // prev[j] = 1 se os tokens já vistos casam com text[0..j).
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
    // Nenhum prefixo do texto casa mais: os próximos tokens também não casam (corte do custo no caso comum).
    if (!any) return false;
    [prev, next] = [next, prev];
  }
  return prev[n] === 1;
}

/** Destinos dos links de um documento Markdown (`[x](url)`, `<https://...>`), resolvidos contra `base`. */
export function markdownLinkTargets(markdown: string, base: string): string[] {
  const out: string[] = [];
  const inline = /\]\(\s*<?([^\s)<>]+)>?(?:\s+"[^"]*")?\s*\)/g;
  for (let m = inline.exec(markdown); m; m = inline.exec(markdown)) out.push(m[1]!);
  const auto = /<(https?:\/\/[^\s<>]+)>/g;
  for (let m = auto.exec(markdown); m; m = auto.exec(markdown)) out.push(m[1]!);
  return out.map((href) => normalizeCrawlUrl(href, base)?.href).filter((h): h is string => h !== undefined);
}
