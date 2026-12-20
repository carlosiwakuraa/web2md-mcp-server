/**
 * Seletores CSS de inclusão e exclusão (include_selector / exclude_selectors).
 *
 * Roda DENTRO do worker de conversão, sobre o DOM do jsdom:
 * - `exclude_selectors` remove do documento tudo o que casa, em qualquer modo, antes da limpeza e da extração;
 * - `include_selector` substitui a extração: o conteúdo passa a ser os elementos que casam, em ordem de
 *   documento (sem repetir quem já está dentro de outro match), sem Readability nem remoção de chrome.
 *
 * Custo: cada seletor tem no máximo MAX_SELECTOR_CHARS caracteres e há no máximo MAX_EXCLUDE_SELECTORS; o DOM
 * já passou pelos limites de nós/profundidade (guards.ts) e a tarefa inteira está sob o timeout do worker, que
 * descarta (terminate) o worker se um seletor patológico demorar demais. Nada disso roda na thread principal.
 */
import { createHash } from "node:crypto";
import { Web2mdError } from "../errors.js";
import { sanitizeInline } from "../untrusted.js";

/** Tamanho máximo de cada seletor (o schema da tool aplica o mesmo limite). */
export const MAX_SELECTOR_CHARS = 500;
/** Quantidade máxima de seletores em exclude_selectors. */
export const MAX_EXCLUDE_SELECTORS = 20;
/** Quanto do seletor aparece nas mensagens de erro. */
const SELECTOR_DISPLAY_CHARS = 120;

export interface SelectorOptions {
  includeSelector?: string;
  excludeSelectors?: string[];
}

const MEDIA_SELECTOR = "img, picture, video, audio, iframe, math";

function shown(selector: string): string {
  return JSON.stringify(sanitizeInline(selector, SELECTOR_DISPLAY_CHARS));
}

function invalidArgument(message: string): Web2mdError {
  return new Web2mdError("INVALID_ARGUMENT", message);
}

function validSelector(value: unknown, param: string): string {
  if (typeof value !== "string") throw invalidArgument(`${param} deve ser uma string com um seletor CSS.`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw invalidArgument(`${param} não pode ser vazio.`);
  if (trimmed.length > MAX_SELECTOR_CHARS) {
    throw invalidArgument(`${param} excede o limite de ${MAX_SELECTOR_CHARS} caracteres.`);
  }
  return trimmed;
}

/**
 * Valida (de novo, já dentro do worker) os seletores recebidos pelo protocolo: tipos, quantidade e tamanho.
 * Devolve as opções normalizadas (strings aparadas; listas vazias viram undefined).
 */
export function normalizeSelectorOptions(raw: { includeSelector?: unknown; excludeSelectors?: unknown }): SelectorOptions {
  const out: SelectorOptions = {};
  if (raw.includeSelector !== undefined) out.includeSelector = validSelector(raw.includeSelector, "include_selector");
  if (raw.excludeSelectors !== undefined) {
    if (!Array.isArray(raw.excludeSelectors)) {
      throw invalidArgument("exclude_selectors deve ser uma lista de seletores CSS.");
    }
    if (raw.excludeSelectors.length > MAX_EXCLUDE_SELECTORS) {
      throw invalidArgument(`exclude_selectors aceita no máximo ${MAX_EXCLUDE_SELECTORS} seletores.`);
    }
    const list = raw.excludeSelectors.map((s) => validSelector(s, "exclude_selectors"));
    if (list.length > 0) out.excludeSelectors = list;
  }
  return out;
}

export function hasSelectors(opts: SelectorOptions): boolean {
  return opts.includeSelector !== undefined || (opts.excludeSelectors?.length ?? 0) > 0;
}

/** querySelectorAll com seletor inválido (ou não suportado pelo jsdom) virando Web2mdError claro. */
function queryAll(doc: Document, selector: string, param: string): Element[] {
  try {
    return Array.from(doc.querySelectorAll(selector));
  } catch (err) {
    // A DOMException vem do realm do jsdom: compara pelo nome, não por instanceof.
    if (err && typeof err === "object" && (err as { name?: unknown }).name === "SyntaxError") {
      throw invalidArgument(
        `Seletor CSS inválido ou não suportado em ${param}: ${shown(selector)}. Corrija a sintaxe (ex.: "main .conteudo", "div#docs > article", ".banner, .feedback").`,
      );
    }
    throw err;
  }
}

function hasText(el: Element): boolean {
  return (el.textContent ?? "").trim().length > 0 || el.querySelector(MEDIA_SELECTOR) !== null;
}

/**
 * Remove do documento todos os elementos que casam com algum seletor. `<html>`, `<head>` e `<body>` nunca são
 * removidos (o documento precisa deles); um seletor que case com `<body>` ou `<html>` esvazia o corpo.
 * Se nada sobrar no corpo, lança o erro de página vazia (EMPTY_CONTENT).
 */
export function applyExcludeSelectors(doc: Document, selectors: readonly string[] | undefined): void {
  if (!selectors || selectors.length === 0) return;
  const body = doc.body;
  // Primeiro valida e coleta todos (um seletor inválido falha antes de qualquer remoção).
  const matches = selectors.map((s) => queryAll(doc, s, "exclude_selectors"));
  for (const list of matches) {
    for (const el of list) {
      if (el === doc.documentElement || el === body) {
        body?.replaceChildren();
        continue;
      }
      if (el === doc.head) continue;
      el.remove();
    }
  }
  if (!body || !hasText(body)) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      "A página ficou vazia depois de aplicar exclude_selectors: os seletores removeram todo o conteúdo. Revise os seletores de exclusão.",
    );
  }
}

/**
 * Conteúdo de `include_selector`: um contêiner (fora do documento) com os elementos que casam, em ordem de
 * documento, sem repetir descendentes de outro match. Só valem elementos do `<body>`; um match em `<body>` ou
 * `<html>` devolve o próprio body. Sem match, ou com match sem conteúdo, lança Web2mdError.
 */
export function selectIncluded(doc: Document, selector: string): Element {
  const body = doc.body;
  const all = queryAll(doc, selector, "include_selector");
  if (body && all.some((el) => el === body || el === doc.documentElement)) return body;
  const inBody = body ? all.filter((el) => body.contains(el)) : [];
  if (inBody.length === 0) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      `include_selector ${shown(selector)} não casou com nenhum elemento do corpo da página. Confira o seletor (classes e ids mudam entre páginas) ou use mode="full" sem include_selector.`,
    );
  }
  // querySelectorAll já devolve em ordem de documento; descarta quem está dentro de um match anterior.
  const picked = new Set<Element>();
  const roots: Element[] = [];
  for (const el of inBody) {
    let ancestor = el.parentElement;
    let nested = false;
    while (ancestor) {
      if (picked.has(ancestor)) {
        nested = true;
        break;
      }
      ancestor = ancestor.parentElement;
    }
    picked.add(el);
    if (!nested) roots.push(el);
  }
  const container = doc.createElement("div");
  for (const el of roots) container.appendChild(el);
  if (!hasText(container)) {
    throw new Web2mdError(
      "EMPTY_CONTENT",
      `include_selector ${shown(selector)} casou com ${roots.length} elemento(s), mas sem conteúdo de texto (talvez removido na limpeza: scripts, ocultos, formulários). Confira o seletor ou use mode="full".`,
    );
  }
  return container;
}

/**
 * Marca curta (8 hex do SHA-256) que identifica a combinação de seletores, para o nome do arquivo salvo.
 * A ordem e as repetições em exclude_selectors não mudam a marca. Sem seletores: undefined.
 */
export function selectorFileTag(includeSelector?: string, excludeSelectors?: readonly string[]): string | undefined {
  const include = includeSelector?.trim() || null;
  const exclude = [...new Set((excludeSelectors ?? []).map((s) => s.trim()).filter((s) => s !== ""))].sort();
  if (include === null && exclude.length === 0) return undefined;
  return createHash("sha256").update(JSON.stringify({ i: include, e: exclude })).digest("hex").slice(0, 8);
}
