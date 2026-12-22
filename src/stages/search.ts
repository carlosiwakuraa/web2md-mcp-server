/**
 * Busca dentro da página (parâmetro `query`): divide o Markdown convertido em trechos pequenos e
 * ranqueia os trechos com BM25, comparando sem caixa e sem acento.
 *
 * Trechos: cada heading até o PRÓXIMO heading de qualquer nível (para ficarem pequenos; diferente da
 * seção de `section`, que inclui as subseções), mais o texto antes do primeiro heading. Página sem
 * headings: blocos de parágrafos de tamanho limitado, sem quebrar blocos de código cercados.
 *
 * Todos os offsets são índices de string (UTF-16) no texto em que os headings foram parseados (o corpo);
 * quem chama desloca para o documento completo, como no outline.
 */
import { isJsWhitespace } from "../text-util.js";
import { foldText, plainText, type HeadingInfo } from "./outline.js";
import { nextFenceState, type FenceState } from "./postprocess.js";

/** Parâmetros do BM25. */
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;
/** Peso de uma ocorrência no texto do próprio heading (somado à frequência do corpo). */
export const HEADING_BOOST = 3;
/** Peso de uma ocorrência no texto de um heading ancestral (caminho). */
export const PATH_BOOST = 1;
/** Tamanho-alvo dos blocos de parágrafos em páginas sem headings. */
export const PARAGRAPH_CHUNK_CHARS = 1500;
export const DEFAULT_MAX_RESULTS = 3;
export const MAX_MAX_RESULTS = 10;
/** Mensagens das combinações inválidas (usadas no schema e no pipeline). */
export const QUERY_WITH_OUTLINE_MESSAGE =
  'query não pode ser usada com mode="outline": use um ou outro (o outline lista os headings; query devolve os trechos mais relevantes).';
export const QUERY_WITH_START_INDEX_MESSAGE =
  "query não pode ser usada com start_index > 0: a resposta da busca não é paginada. Use max_chars/max_results ou leia um resultado com section.";
/** Separador entre o caminho de headings exibido. */
export const PATH_SEPARATOR = " > ";

/** Stopwords mínimas (pt e en), já sem acento. */
const STOPWORDS = new Set(
  (
    "a o as os um uma uns umas de do da dos das no na nos nas em por para pra com sem e ou que se ao aos " +
    "como mais mas nao sao ser esta este isso essa esse eh e la lo " +
    "the an and or of to in on at for with by from is are be as it this that these those was were what " +
    "how do does can i you we"
  ).split(" "),
);

/** Tokens (palavras e números) sem caixa e sem acento, sem stopwords e sem letras soltas. */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of foldText(text).matchAll(/[\p{L}\p{N}]+/gu)) {
    const t = m[0];
    if (STOPWORDS.has(t)) continue;
    if (t.length < 2 && !/^\p{N}$/u.test(t)) continue;
    out.push(t);
  }
  return out;
}

export interface SearchChunk {
  /** Heading que abre o trecho, ou null (texto antes do primeiro heading ou bloco de parágrafos). */
  heading: HeadingInfo | null;
  /** Texto exibido do heading (para trechos sem heading, um rótulo entre parênteses). */
  label: string;
  /** Caminho de headings, do mais externo ao próprio heading. */
  path: string[];
  start: number;
  end: number;
}

export interface RankedChunk extends SearchChunk {
  score: number;
}

/** Fim sem o whitespace final (mantém um "\n" se havia), como em parseHeadings. */
function trimEnd(md: string, start: number, limit: number): number {
  let e = limit;
  while (e > start && isJsWhitespace(md.charCodeAt(e - 1))) e--;
  return e < limit ? e + 1 : e;
}

/**
 * Caminho de headings (ancestrais + o próprio) de cada heading, pela pilha de níveis. Um H1 único (o título
 * da página) não entra no caminho das outras seções: "Instalação > npm", não "Guia > Instalação > npm".
 */
export function headingPaths(headings: HeadingInfo[]): string[][] {
  const h1s = headings.filter((h) => h.level === 1);
  const title = h1s.length === 1 ? h1s[0] : undefined;
  const stack: HeadingInfo[] = [];
  return headings.map((h) => {
    while (stack.length > 0 && stack[stack.length - 1]!.level >= h.level) stack.pop();
    stack.push(h);
    const shown = h === title ? stack : stack.filter((s) => s !== title);
    return shown.map((s) => s.text || "(sem texto)");
  });
}

/**
 * Blocos de parágrafos de [start, end) com até ~`target` caracteres cada. Um bloco de código cercado nunca é
 * quebrado (pode passar do alvo); o corte só acontece em linha em branco fora de cercas.
 */
export function paragraphChunks(md: string, start = 0, end = md.length, target = PARAGRAPH_CHUNK_CHARS): Array<[number, number]> {
  // Limites possíveis: início de cada parágrafo (linha não vazia depois de linha vazia, fora de cerca).
  const blocks: Array<[number, number]> = [];
  let fence: FenceState | null = null;
  let blockStart = -1;
  let pos = start;
  let prevBlank = true;
  while (pos < end) {
    let nl = md.indexOf("\n", pos);
    if (nl === -1 || nl >= end) nl = end;
    const line = md.slice(pos, nl);
    if (fence) {
      fence = nextFenceState(line, fence);
    } else {
      const blank = line.trim() === "";
      if (!blank && prevBlank) {
        if (blockStart !== -1) blocks.push([blockStart, pos]);
        blockStart = pos;
      }
      fence = nextFenceState(line, null);
      prevBlank = blank && !fence;
    }
    pos = nl + 1;
  }
  if (blockStart !== -1) blocks.push([blockStart, end]);

  const out: Array<[number, number]> = [];
  let cur: [number, number] | null = null;
  for (const b of blocks) {
    if (cur && b[1] - cur[0] <= target) cur[1] = b[1];
    else {
      if (cur) out.push(cur);
      cur = [b[0], b[1]];
    }
  }
  if (cur) out.push(cur);
  return out
    .map(([s, e]): [number, number] => [s, trimEnd(md, s, e)])
    .filter(([s, e]) => md.slice(s, e).trim() !== "");
}

/**
 * Divide `md` em trechos de busca. Com `within` (seção de `section`), só os headings dessa seção entram
 * (o caminho continua incluindo os ancestrais dela) e o texto antes do primeiro heading não existe.
 */
export function splitChunks(md: string, headings: HeadingInfo[], within?: HeadingInfo): SearchChunk[] {
  const lo = within ? within.start : 0;
  const hi = within ? within.end : md.length;
  if (headings.length === 0) {
    let n = 0;
    return paragraphChunks(md, lo, hi).map(([start, end]) => ({
      heading: null,
      label: `(trecho ${++n})`,
      path: [],
      start,
      end,
    }));
  }
  const paths = headingPaths(headings);
  const chunks: SearchChunk[] = [];
  const first = headings[0]!;
  if (!within && first.start > 0) {
    const end = trimEnd(md, 0, first.start);
    if (md.slice(0, end).trim() !== "") chunks.push({ heading: null, label: "(antes do primeiro heading)", path: [], start: 0, end });
  }
  for (let i = 0; i < headings.length; i++) {
    const h = headings[i]!;
    if (h.start < lo || h.start >= hi) continue;
    const next = headings[i + 1];
    const limit = Math.min(hi, next ? next.start : md.length);
    chunks.push({ heading: h, label: h.text || "(sem texto)", path: paths[i]!, start: h.start, end: trimEnd(md, h.start, limit) });
  }
  return chunks;
}

/**
 * Ranqueia os trechos com BM25 (variante BM25F simplificada): a frequência de cada termo é a do corpo
 * do trecho somada a HEADING_BOOST vezes a do texto do heading e PATH_BOOST vezes a dos ancestrais.
 * Devolve só os trechos com score > 0, do mais relevante ao menos (empate: ordem do documento).
 */
export function rankChunks(md: string, chunks: SearchChunk[], query: string): RankedChunk[] {
  const terms = [...new Set(tokenize(query))];
  if (terms.length === 0 || chunks.length === 0) return [];
  const termSet = new Set(terms);

  const stats = chunks.map((c) => {
    const body = tokenize(plainText(md.slice(c.start, c.end)));
    const tf = new Map<string, number>();
    const add = (t: string, w: number) => {
      if (termSet.has(t)) tf.set(t, (tf.get(t) ?? 0) + w);
    };
    for (const t of body) add(t, 1);
    if (c.heading) {
      for (const t of tokenize(c.heading.text)) add(t, HEADING_BOOST);
      for (const ancestor of c.path.slice(0, -1)) for (const t of tokenize(ancestor)) add(t, PATH_BOOST);
    }
    return { len: body.length, tf };
  });

  const n = chunks.length;
  const avgdl = stats.reduce((s, x) => s + x.len, 0) / n || 1;
  const idf = new Map<string, number>();
  for (const t of terms) {
    const df = stats.filter((s) => s.tf.has(t)).length;
    idf.set(t, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
  }

  const ranked: Array<RankedChunk & { order: number }> = [];
  chunks.forEach((c, order) => {
    const { len, tf } = stats[order]!;
    let score = 0;
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      score += idf.get(t)! * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * len) / avgdl)));
    }
    if (score > 0) ranked.push({ ...c, score, order });
  });
  ranked.sort((a, b) => b.score - a.score || a.order - b.order);
  return ranked.map(({ order: _order, ...r }) => r);
}

/** Corta `text` em até `max` caracteres numa quebra de linha, fechando uma cerca de código que fique aberta. */
function cutAtLine(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = "";
  let fence: FenceState | null = null;
  for (const line of text.split("\n")) {
    const after: FenceState | null = nextFenceState(line, fence);
    const candidate = out ? `${out}\n${line}` : line;
    // Reserva espaço para fechar a cerca que ficar aberta depois desta linha.
    const closer = after ? `\n${after.char.repeat(after.len)}` : "";
    if (candidate.length + closer.length > max) break;
    out = candidate;
    fence = after;
  }
  if (out === "") return text.slice(0, max);
  if (fence) out += `\n${fence.char.repeat(fence.len)}`;
  return out;
}

export interface RenderedSearch {
  /** Texto (vai dentro do envelope de conteúdo não confiável). */
  text: string;
  /** Quantos resultados couberam. */
  shown: number;
  /** true se o único resultado exibido foi cortado para caber em max_chars. */
  firstTruncated: boolean;
}

/** Linha que precede cada resultado: posição, caminho de headings e offsets no documento completo. */
export function resultHeader(i: number, total: number, r: RankedChunk, base: number): string {
  const path = r.path.length > 0 ? r.path.join(PATH_SEPARATOR) : r.label;
  return `[Resultado ${i} de ${total}: ${path} — offset ${r.start + base}–${r.end + base}]`;
}

const RESULT_SEPARATOR = "\n\n---\n\n";

/**
 * Monta o texto da resposta: `prefix` (frontmatter) e os resultados, em ordem, enquanto couberem em
 * `maxChars`. Se nem o primeiro couber, ele é cortado numa quebra de linha (e o frontmatter descartado
 * se for preciso) para a resposta nunca vir vazia.
 */
export function renderResults(md: string, results: RankedChunk[], base: number, prefix: string, maxChars: number): RenderedSearch {
  const parts = results.map((r, i) => `${resultHeader(i + 1, results.length, r, base)}\n\n${md.slice(r.start, r.end).replace(/\n+$/, "")}`);
  let text = prefix;
  let shown = 0;
  for (const p of parts) {
    const next = text + (shown > 0 ? RESULT_SEPARATOR : "") + p;
    if (next.length > maxChars) break;
    text = next;
    shown++;
  }
  if (shown > 0 || parts.length === 0) return { text, shown, firstTruncated: false };
  // Nem o primeiro coube: corta-o (sem frontmatter se o frontmatter ocupar mais da metade do orçamento).
  const keepPrefix = prefix.length <= maxChars / 2;
  const head = keepPrefix ? prefix : "";
  const first = parts[0]!;
  const nl = first.indexOf("\n\n");
  const header = first.slice(0, nl + 2);
  const room = maxChars - head.length - header.length;
  const body = room > 0 ? cutAtLine(first.slice(nl + 2), room) : "";
  return { text: (head + header + body).slice(0, maxChars), shown: 1, firstTruncated: true };
}

// ------------------------------------------------------------ busca completa

/** Trecho devolvido no structuredContent (offsets no documento completo, com frontmatter). */
export interface SearchMatch {
  /** Slug do heading (use em section), ou null para trechos sem heading. */
  slug: string | null;
  heading: string;
  /** Nível do heading (1–6), ou 0 para trechos sem heading. */
  level: number;
  path: string[];
  score: number;
  start: number;
  end: number;
  chars: number;
}

export interface SearchOutcome {
  /** Texto para dentro do envelope de conteúdo não confiável. */
  text: string;
  /** Aviso do servidor (fora do envelope), ou undefined. */
  notice?: string;
  matches: SearchMatch[];
}

export interface SearchParams {
  query: string;
  maxResults: number;
  maxChars: number;
  /** Deslocamento do corpo no documento completo (tamanho do frontmatter + aviso). */
  base: number;
  /** Texto antes dos resultados (frontmatter), contado em maxChars. */
  prefix: string;
  /** Restringe a busca a esta seção (parâmetro section). */
  within?: HeadingInfo;
}

/** Quantos headings a resposta sem resultados lista. */
export const NO_RESULT_HEADINGS = 10;

/** Aviso (fora do envelope) quando nenhum trecho tem score > 0. */
export function noResultsNotice(): string {
  return '[Busca sem resultados: nenhum trecho contém os termos da query. Use mode="outline" para ver o índice completo e depois section="<slug>", ou reformule a query com outros termos]';
}

function toMatch(r: RankedChunk, base: number): SearchMatch {
  return {
    slug: r.heading ? r.heading.slug : null,
    heading: r.label,
    level: r.heading ? r.heading.level : 0,
    path: r.path,
    score: Math.round(r.score * 10_000) / 10_000,
    start: r.start + base,
    end: r.end + base,
    chars: r.end - r.start,
  };
}

/** Busca `query` em `md` (o corpo) e monta o texto e os matches da resposta. */
export function searchDocument(md: string, headings: HeadingInfo[], p: SearchParams): SearchOutcome {
  const ranked = rankChunks(md, splitChunks(md, headings, p.within), p.query).slice(0, p.maxResults);
  if (ranked.length === 0) {
    const listed = (p.within ? headings.filter((h) => h.start >= p.within!.start && h.end <= p.within!.end) : headings).slice(
      0,
      NO_RESULT_HEADINGS,
    );
    const lines = listed.map((h) => `- ${h.text || "(sem texto)"} (h${h.level}) — slug: \`${h.slug}\``);
    const body =
      "Nenhum trecho corresponde à busca.\n\n" +
      (lines.length > 0 ? `Primeiros headings:\n\n${lines.join("\n")}\n` : "O documento não tem headings.\n");
    let text = p.prefix + body;
    if (text.length > p.maxChars) text = cutAtLine(p.prefix.length <= p.maxChars / 2 ? text : body, p.maxChars);
    return { text, notice: noResultsNotice(), matches: [] };
  }
  const out = renderResults(md, ranked, p.base, p.prefix, p.maxChars);
  let notice: string | undefined;
  if (out.firstTruncated) {
    const r = ranked[0]!;
    const how = r.heading ? `section="${r.heading.slug}" (com paginação)` : `start_index=${r.start + p.base}`;
    notice = `[Busca: o resultado 1 foi cortado para caber em max_chars. Aumente max_chars ou leia o trecho inteiro com ${how}]`;
  } else if (out.shown < ranked.length) {
    notice = `[Busca: exibidos ${out.shown} de ${ranked.length} resultados por causa de max_chars. Aumente max_chars ou reduza max_results]`;
  }
  return { text: out.text, notice, matches: ranked.slice(0, out.shown).map((r) => toMatch(r, p.base)) };
}
