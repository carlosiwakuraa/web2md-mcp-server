import {
  MAX_DOM_DEPTH,
  MAX_DOM_NODES,
  MAX_HTML_BYTES_ENV,
  MAX_HTML_BYTES_FOR_CONVERSION,
  PRESCAN_DEPTH_FACTOR,
} from "../constants.js";
import { effectiveEnv } from "../env.js";
import { conversionErrors } from "./conversion-errors.js";

export interface ConversionLimits {
  maxHtmlBytes: number;
  maxNodes: number;
  maxDepth: number;
}

/** Limites efetivos: padrões das constantes, WEB2MD_MAX_HTML_BYTES (lida a cada chamada) e `overrides` (testes). */
export function resolveLimits(overrides: Partial<ConversionLimits> = {}): ConversionLimits {
  const raw = effectiveEnv(process.env[MAX_HTML_BYTES_ENV]);
  const parsed = raw !== undefined && /^\d+$/.test(raw) ? Number(raw) : NaN;
  const fromEnv = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : MAX_HTML_BYTES_FOR_CONVERSION;
  return {
    maxHtmlBytes: overrides.maxHtmlBytes ?? fromEnv,
    maxNodes: overrides.maxNodes ?? MAX_DOM_NODES,
    maxDepth: overrides.maxDepth ?? MAX_DOM_DEPTH,
  };
}

// Elementos que não abrem nível de aninhamento (void) ou que o parser fecha sozinho: não contam na
// profundidade da pré-checagem (evita falso positivo em HTML sem </p>, </li>, </td>...).
const NO_DEPTH = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr",
  "param", "keygen", "basefont", "bgsound", "frame",
  "p", "li", "dt", "dd", "tr", "td", "th", "thead", "tbody", "tfoot", "colgroup", "caption",
  "option", "optgroup", "rt", "rp", "html", "head", "body",
]);

// Conteúdo "texto cru": o que está dentro não é marcação (só FORA de <svg>/<math>; ver prescanHtml).
const RAW_TEXT = new Set(["script", "style", "textarea", "title", "xmp", "noembed", "noframes", "plaintext"]);

// Raízes de conteúdo estrangeiro: dentro delas <title>, <style> e <script> são parseados como marcação comum.
const FOREIGN_ROOTS = new Set(["svg", "math"]);

// Tag de abertura com cara de elemento dentro de um trecho pulado como texto cru.
const RAW_TAG_LIKE = /<[a-zA-Z]/g;

/**
 * Fator de folga para as "tags" encontradas dentro de texto cru (ex.: HTML em strings de <script>): contam no
 * limite de elementos com peso reduzido para não rejeitar páginas legítimas, mas impedem que um trecho que o
 * pré-scan julgou ser texto cru (e que o parser trata como marcação) esconda um volume ilimitado de elementos.
 */
const RAW_TAG_WEIGHT = 0.5;

const TAG_SOURCE = "<(!--|/?([a-zA-Z][^\\s/>]*))";

function countRawTags(html: string, from: number, to: number): number {
  const re = new RegExp(RAW_TAG_LIKE.source, "g");
  re.lastIndex = from;
  let n = 0;
  while (re.exec(html) !== null && re.lastIndex <= to) n++;
  return n;
}

/**
 * Pré-checagem BARATA (um scan linear por regex, sem parse): rejeita HTML com elementos demais ou
 * aninhamento absurdo antes de entregá-lo ao jsdom. A profundidade aqui é aproximada, então o corte só
 * vale acima de maxDepth x PRESCAN_DEPTH_FACTOR; o corte exato é feito depois do parse (assertDomWithinLimits).
 *
 * Erra sempre para o lado de contar A MAIS: dentro de <svg>/<math> nada é pulado como texto cru (lá <title>,
 * <style> e <script> contêm marcação de verdade), um elemento de texto cru sem fechamento não encerra o scan e
 * as tags dentro de trechos pulados ainda contam (com peso reduzido) no limite de elementos.
 */
export function prescanHtml(html: string, limits: Pick<ConversionLimits, "maxNodes" | "maxDepth">): void {
  const depthCap = limits.maxDepth * PRESCAN_DEPTH_FACTOR;
  const re = new RegExp(TAG_SOURCE, "g");
  let elements = 0;
  let rawTags = 0;
  let depth = 0;
  let foreign = 0;
  const tooMany = () => elements + rawTags * RAW_TAG_WEIGHT > limits.maxNodes;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    if (m[1] === "!--") {
      const end = html.indexOf("-->", m.index + 4);
      if (end === -1) break; // o resto é comentário também para o parser
      re.lastIndex = end + 3;
      continue;
    }
    const closing = m[1]!.charCodeAt(0) === 47; // "/"
    const name = m[2]!.toLowerCase();
    if (closing) {
      if (FOREIGN_ROOTS.has(name) && foreign > 0) foreign--;
      if (!NO_DEPTH.has(name) && depth > 0) depth--;
      continue;
    }
    ++elements;
    if (tooMany()) throw conversionErrors.tooManyNodes(limits.maxNodes);
    if (FOREIGN_ROOTS.has(name)) foreign++;
    if (RAW_TEXT.has(name) && foreign === 0) {
      const close = new RegExp(`</${name}[\\s/>]`, "ig");
      close.lastIndex = re.lastIndex;
      const c = close.exec(html);
      // Sem fechamento: continua escaneando normalmente (conta a mais, nunca a menos).
      if (!c) continue;
      rawTags += countRawTags(html, re.lastIndex, c.index);
      if (tooMany()) throw conversionErrors.tooManyNodes(limits.maxNodes);
      re.lastIndex = c.index; // o fechamento é processado normalmente
      continue;
    }
    if (!NO_DEPTH.has(name) && ++depth > depthCap) throw conversionErrors.tooDeep(limits.maxDepth);
  }
}

/** Checagem do tamanho (barata) + pré-scan. Roda na thread principal, antes de enfileirar a conversão. */
export function assertHtmlWithinLimits(html: string, limits: ConversionLimits): void {
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > limits.maxHtmlBytes) {
    throw conversionErrors.htmlTooLarge(bytes, limits.maxHtmlBytes, MAX_HTML_BYTES_ENV);
  }
  prescanHtml(html, limits);
}

/** Checagem exata pós-parse: contagem de elementos e profundidade, por travessia iterativa (sem recursão). */
export function assertDomWithinLimits(doc: Document, limits: Pick<ConversionLimits, "maxNodes" | "maxDepth">): void {
  const root = doc.documentElement;
  if (!root) return;
  let nodes = 0;
  let depth = 1;
  let node: Node = root;
  for (;;) {
    if (node.nodeType === 1 && ++nodes > limits.maxNodes) throw conversionErrors.tooManyNodes(limits.maxNodes);
    if (depth > limits.maxDepth) throw conversionErrors.tooDeep(limits.maxDepth);
    if (node.firstChild) {
      node = node.firstChild;
      depth++;
      continue;
    }
    for (;;) {
      if (node === root) return;
      if (node.nextSibling) {
        node = node.nextSibling;
        break;
      }
      node = node.parentNode as Node;
      depth--;
    }
  }
}
