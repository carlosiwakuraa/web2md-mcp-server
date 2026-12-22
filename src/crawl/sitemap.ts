/**
 * Leitura de sitemaps XML (urlset e sitemapindex) sem parser XML: nada de DTD, entidades externas ou expansão
 * de entidades declaradas (sem XXE nem "billion laughs"). Só extrai o texto dos elementos <loc> por varredura
 * linear (indexOf), decodificando as cinco entidades predefinidas do XML e referências numéricas. Um <loc> com
 * qualquer outra entidade (`&xxe;`) é descartado. Puro, sem I/O.
 */

export type SitemapKind = "urlset" | "index" | "unknown";

export interface ParsedSitemap {
  kind: SitemapKind;
  /** Conteúdo dos <loc> na ordem do documento (já decodificado, sem espaços nas pontas). */
  locs: string[];
  /** true se havia mais <loc> do que `maxLocs`. */
  truncated: boolean;
}

/** Prefixos de extensões de sitemap cujos <loc> não são páginas (imagens, vídeos, links alternativos). */
const FOREIGN_PREFIXES = new Set(["image", "video", "news", "xhtml"]);

const PREDEFINED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Decodifica entidades predefinidas e numéricas; null se houver qualquer outra referência de entidade. */
function decodeXmlText(raw: string): string | null {
  let ok = true;
  const out = raw.replace(/&(#x[0-9a-f]+|#[0-9]+|[A-Za-z_][\w.-]*);/gi, (_m, ref: string) => {
    if (ref[0] === "#") {
      const code = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) {
        ok = false;
        return "";
      }
      return String.fromCodePoint(code);
    }
    const value = PREDEFINED[ref];
    if (value === undefined) ok = false;
    return value ?? "";
  });
  // Um "&" solto também é XML malformado: descarta.
  if (!ok || /&(?![A-Za-z#])/.test(raw)) return null;
  return out;
}

/** Remove comentários, DOCTYPE (com subconjunto interno) e instruções de processamento, de forma linear. */
function stripMarkup(xml: string): string {
  let out = "";
  let i = 0;
  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      out += xml.slice(i);
      break;
    }
    out += xml.slice(i, lt);
    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? xml.length : end + 3;
    } else if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? xml.length : end + 2;
    } else if (/^<!doctype/i.test(xml.slice(lt, lt + 9))) {
      // DOCTYPE com subconjunto interno: [ ... ]> ; sem ele: até o primeiro ">".
      const bracket = xml.indexOf("[", lt);
      const close = xml.indexOf(">", lt);
      if (bracket !== -1 && (close === -1 || bracket < close)) {
        const end = xml.indexOf("]", bracket);
        const after = end === -1 ? -1 : xml.indexOf(">", end);
        i = after === -1 ? xml.length : after + 1;
      } else {
        i = close === -1 ? xml.length : close + 1;
      }
    } else {
      out += "<";
      i = lt + 1;
    }
  }
  return out;
}

/** Tira um bloco CDATA que envolva o valor inteiro (`<loc><![CDATA[...]]></loc>`). */
function unwrapCdata(value: string): { text: string; cdata: boolean } {
  const m = /^\s*<!\[CDATA\[([\s\S]*)\]\]>\s*$/.exec(value);
  return m ? { text: m[1] ?? "", cdata: true } : { text: value, cdata: false };
}

export function parseSitemap(xml: string, maxLocs: number): ParsedSitemap {
  // CDATA precisa sobreviver a stripMarkup (que só remove "<!--", "<?" e "<!DOCTYPE").
  const doc = stripMarkup(xml.replace(/^\uFEFF/, ""));
  const root = /<(?:[\w.-]+:)?(urlset|sitemapindex)[\s>/]/i.exec(doc);
  const kind: SitemapKind = !root ? "unknown" : root[1]!.toLowerCase() === "urlset" ? "urlset" : "index";
  const locs: string[] = [];
  let truncated = false;
  if (kind === "unknown") return { kind, locs, truncated };

  const open = /<(?:([\w.-]+):)?loc(?:\s[^<>]*)?>/gi;
  for (let m = open.exec(doc); m; m = open.exec(doc)) {
    const prefix = m[1]?.toLowerCase();
    const closeTag = `</${m[1] ? `${m[1]}:` : ""}loc`;
    const start = m.index + m[0].length;
    const end = doc.indexOf(closeTag, start);
    if (end === -1) break; // sem fechamento adiante: nada mais a ler
    open.lastIndex = end + closeTag.length;
    if (prefix && FOREIGN_PREFIXES.has(prefix)) continue;
    const { text, cdata } = unwrapCdata(doc.slice(start, end));
    const value = cdata ? text : decodeXmlText(text);
    if (value === null) continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    if (locs.length >= maxLocs) {
      truncated = true;
      break;
    }
    locs.push(trimmed);
  }
  return { kind, locs, truncated };
}
