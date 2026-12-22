/**
 * llms.txt (https://llmstxt.org): índice curado em Markdown que sites de documentação publicam em
 * `/llms.txt` (e a versão com o conteúdo completo em `/llms-full.txt`).
 *
 * Este módulo tem duas partes:
 *  - funções PURAS (sem I/O): `parseLlmsTxt`, `looksLikeLlmsTxt`, `llmsTxtCandidates`. O parser é a
 *    fonte de URLs reutilizável por outras tools (ex.: crawl);
 *  - `fetchLlmsTxt`: busca os candidatos pelo mesmo `fetchPage` das outras tools (política de rede,
 *    proxy, retry, redirects e limite de corpo), com a opção estreita `textOnly`.
 *
 * Princípio: o servidor nunca troca a página pedida por outra coisa. Esta é uma tool separada,
 * chamada de propósito para descobrir as páginas de um site.
 */
import { errors, redactUrl, Web2mdError } from "./errors.js";
import { fetchPage, isDefinitiveMiss, type FetchPageOptions } from "./stages/fetch.js";
import { sanitizeInline } from "./untrusted.js";

/** Teto padrão de links devolvidos pelo parser (o texto completo continua paginável). */
export const MAX_LLMS_LINKS = 500;
/** Tamanho máximo de título/nome de seção e de descrição no resultado estruturado. */
const MAX_TITLE_CHARS = 300;
const MAX_DESCRIPTION_CHARS = 1000;

export interface LlmsTxtLink {
  title: string;
  /** URL absoluta http(s), resolvida contra a base. */
  url: string;
  description: string | null;
}

export interface LlmsTxtSection {
  /** Nome do H2; "" para links que aparecem antes do primeiro H2. */
  name: string;
  links: LlmsTxtLink[];
}

export interface ParsedLlmsTxt {
  title: string | null;
  /** Blockquote logo depois do H1 (linhas unidas por espaço), ou null. */
  summary: string | null;
  sections: LlmsTxtSection[];
  /** Total de links válidos encontrados (antes do corte em maxLinks). */
  total_links: number;
  /** true se a lista foi cortada em maxLinks. */
  links_truncated: boolean;
}

export interface ParseLlmsTxtOptions {
  /** Padrão: MAX_LLMS_LINKS. */
  maxLinks?: number;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;
const H1_RE = /^ {0,3}#[ \t]+(.*)$/;
const H2_RE = /^ {0,3}##[ \t]+(.*)$/;
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/;
/** Item de lista com link: `- [título](url "opcional"): descrição`. Sem quantificadores aninhados. */
const LINK_ITEM_RE = /^[ \t]*[-*+][ \t]+\[([^\]\n]*)\]\([ \t]*<?([^\s()<>]+)>?(?:[ \t]+"[^"\n]*")?[ \t]*\)(.*)$/;

/** Texto do heading sem a sequência de fechamento opcional (`## Título ##`), sem regex com retrocesso. */
function headingText(raw: string): string {
  const text = raw.trimEnd();
  let end = text.length;
  while (end > 0 && text[end - 1] === "#") end--;
  if (end === text.length) return text;
  if (end === 0) return "";
  return text[end - 1] === " " || text[end - 1] === "\t" ? text.slice(0, end).trimEnd() : text;
}

/** Texto inline limpo: uma linha, sem controles/invisíveis, truncado. */
function clean(value: string, max: number): string {
  return sanitizeInline(value, max);
}

/** URL absoluta http(s), ou null (esquemas como javascript:, mailto: e URLs inválidas são descartados). */
function resolveHttpUrl(raw: string, baseUrl: string): string | null {
  try {
    const url = new URL(raw, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Descrição depois do link: `: texto`, ` - texto` ou ` — texto`. */
function linkDescription(rest: string): string | null {
  const m = /^[ \t]*(?::|[-–—])[ \t]*(.*)$/.exec(rest);
  const text = m ? m[1]! : rest;
  const value = clean(text, MAX_DESCRIPTION_CHARS);
  return value === "" ? null : value;
}

/**
 * Parse puro de um llms.txt: H1 (título), blockquote inicial (resumo), seções H2 e itens de lista com
 * link. URLs relativas são resolvidas contra `baseUrl`; só http(s) entram. Blocos de código são
 * ignorados. Os campos de texto saem em linha única e truncados (são dados da página).
 */
export function parseLlmsTxt(text: string, baseUrl: string, opts: ParseLlmsTxtOptions = {}): ParsedLlmsTxt {
  const maxLinks = opts.maxLinks ?? MAX_LLMS_LINKS;
  const lines = text.replace(/^\ufeff/, "").split(/\r\n|\r|\n/);
  let title: string | null = null;
  const summaryLines: string[] = [];
  let summaryState: "before" | "in" | "done" = "before";
  const sections: LlmsTxtSection[] = [];
  let current: LlmsTxtSection | null = null;
  let fence: string | null = null;
  let total = 0;
  let listed = 0;

  for (const line of lines) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence !== null) {
      if (fenceMatch && fenceMatch[1]![0] === fence[0] && fenceMatch[1]!.length >= fence.length) fence = null;
      continue;
    }
    if (fenceMatch) {
      fence = fenceMatch[1]!;
      if (summaryState === "in") summaryState = "done";
      continue;
    }

    const h2 = H2_RE.exec(line);
    if (h2) {
      summaryState = "done";
      current = { name: clean(headingText(h2[1]!), MAX_TITLE_CHARS), links: [] };
      sections.push(current);
      continue;
    }
    const h1 = H1_RE.exec(line);
    if (h1) {
      if (title === null && sections.length === 0) title = clean(headingText(h1[1]!), MAX_TITLE_CHARS) || null;
      continue;
    }

    if (summaryState !== "done" && title !== null && sections.length === 0) {
      const quote = QUOTE_RE.exec(line);
      if (quote) {
        summaryState = "in";
        summaryLines.push(quote[1]!);
        continue;
      }
      if (line.trim() === "") continue;
      summaryState = "done";
    }

    const item = LINK_ITEM_RE.exec(line);
    if (!item) continue;
    const url = resolveHttpUrl(item[2]!, baseUrl);
    if (url === null) continue;
    total++;
    if (listed >= maxLinks) continue;
    listed++;
    if (current === null) {
      current = { name: "", links: [] };
      sections.push(current);
    }
    current.links.push({
      title: clean(item[1]!, MAX_TITLE_CHARS),
      url,
      description: linkDescription(item[3]!),
    });
  }

  const summary = clean(summaryLines.join(" "), MAX_DESCRIPTION_CHARS);
  return {
    title,
    summary: summary === "" ? null : summary,
    sections,
    total_links: total,
    links_truncated: total > listed,
  };
}

/** Corpo que começa como HTML (soft 404 servido como texto). */
function startsLikeHtml(text: string): boolean {
  return /^\s*<(?:!doctype|html|head|body|\?xml)\b/i.test(text.replace(/^\ufeff/, ""));
}

/**
 * O corpo parece um llms.txt? `/llms.txt` precisa começar (após espaços) com um H1 `# `.
 * `/llms-full.txt` não tem formato fixo: basta não ser vazio nem HTML.
 */
export function looksLikeLlmsTxt(text: string, full = false): boolean {
  const body = text.replace(/^\ufeff/, "");
  if (startsLikeHtml(body)) return false;
  if (full) return body.trim() !== "";
  return /^\s*# \S/.test(body);
}

/**
 * Candidatos, em ordem (no máximo 2): se a URL tem um primeiro segmento de diretório
 * (`https://ex.com/docs/x` ou `https://ex.com/docs/`), `<origem>/docs/llms.txt`; depois `<origem>/llms.txt`.
 */
export function llmsTxtCandidates(pageUrl: string, full = false): string[] {
  const url = new URL(pageUrl);
  const file = full ? "llms-full.txt" : "llms.txt";
  const out: string[] = [];
  const m = /^\/([^/]+)\/./.exec(url.pathname) ?? /^\/([^/]+)\/$/.exec(url.pathname);
  if (m && m[1] !== "." && m[1] !== "..") out.push(new URL(`/${m[1]}/${file}`, url.origin).href);
  out.push(new URL(`/${file}`, url.origin).href);
  return out;
}

export interface FetchedLlmsTxt {
  /** URL de onde o arquivo veio (depois de redirects). */
  source_url: string;
  text: string;
  /** Candidatos tentados, na ordem. */
  tried: string[];
}

/**
 * Busca o primeiro candidato que existe e parece llms.txt. Ausência (4xx definitivo, content-type
 * não suportado, HTML ou corpo fora do formato) passa para o próximo candidato; 429/5xx esgotados,
 * timeout, erro de rede e bloqueio da política de rede são propagados (nunca viram "ausente").
 */
export async function fetchLlmsTxt(pageUrl: string, full: boolean, opts: FetchPageOptions = {}): Promise<FetchedLlmsTxt> {
  let candidates: string[];
  try {
    candidates = llmsTxtCandidates(pageUrl, full);
  } catch {
    throw errors.invalidUrl(pageUrl);
  }
  const tried: string[] = [];
  for (const candidate of candidates) {
    tried.push(candidate);
    let result;
    try {
      result = await fetchPage(candidate, { ...opts, textOnly: true, preferMarkdown: false });
    } catch (err) {
      if (isDefinitiveMiss(err)) continue;
      throw err;
    }
    if (result.kind !== "native-markdown" || !looksLikeLlmsTxt(result.markdown, full)) continue;
    return { source_url: result.finalUrl, text: result.markdown, tried };
  }
  const file = full ? "llms-full.txt" : "llms.txt";
  throw new Web2mdError(
    "LLMS_TXT_NOT_FOUND",
    `O site ${redactUrl(new URL(pageUrl).origin)} não publica ${file} (tentei: ${tried.map(redactUrl).join(", ")}). Para ler uma página específica, use a tool web2md_fetch_markdown.`,
  );
}
