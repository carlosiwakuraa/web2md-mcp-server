/**
 * CONTRATOS entre os estágios do pipeline web2md.
 * Cada estágio é implementado em paralelo por um agente diferente;
 * mudar uma assinatura aqui exige coordenação. Não edite sem necessidade.
 */
import type TurndownService from "turndown";

/** Modos de conversão (também definem o nome do arquivo salvo). */
export type Mode = "article" | "full";

/** Modos aceitos pela tool de URL única: "outline" converte como "article" e devolve só o índice de headings. */
export type ToolMode = Mode | "outline";

/** Entrada já validada da tool (ver schemas/input.ts). */
export interface ToolInput {
  url: string;
  mode: ToolMode;
  max_chars: number;
  start_index: number;
  include_links: boolean;
  return_content: boolean;
  /** Slug ou texto do heading cuja seção deve ser devolvida (estrito: erro se não casar). */
  section?: string;
  /** Fragmento da URL (`#x`) usado como seção quando `section` não vem (leniente: ignorado se não casar). */
  fragment?: string;
  /** Uso do cache local de respostas (padrão "use"). */
  cache?: CacheMode;
  /** Busca dentro da página: devolve só os trechos mais relevantes (ver stages/search.ts). */
  query?: string;
  /** Máximo de trechos devolvidos com `query` (padrão 3). */
  max_results?: number;
  /** Seletor CSS cujo(s) elemento(s) viram o conteúdo, sem Readability (ver stages/selectors.ts). */
  include_selector?: string;
  /** Seletores CSS removidos do documento antes da limpeza e da extração. */
  exclude_selectors?: string[];
  /** Tenta antes a variante `.md` da URL (Markdown nativo publicado pelo site). Padrão false. */
  prefer_markdown?: boolean;
}

/** Política do cache local por chamada: "use" (padrão), "refresh" (sempre revalida) ou "bypass" (nem lê nem grava). */
export type CacheMode = "use" | "refresh" | "bypass";

/** Como a resposta foi obtida: do cache sem rede, revalidada (304), baixada, ou sem cache. */
export type CacheStatus = "hit" | "revalidated" | "miss" | "bypass";

/** Configuração resolvida do cache de respostas (ver stages/cache.ts). */
export interface CacheOptions {
  mode: CacheMode;
  /** Pasta das entradas (`<pasta de saída>/.cache`). */
  dir: string;
  /** Tempo de vida de uma entrada sem revalidar, em ms. 0 desliga o cache. */
  ttlMs: number;
  /** Teto do tamanho total da pasta, em bytes. */
  maxBytes: number;
}

// ---------------------------------------------------------------- etapas 1-2

export interface FetchOptions {
  /** Padrão: FETCH_TIMEOUT_MS (30 s). */
  timeoutMs?: number;
  /** Injetável para testes. Padrão: globalThis.fetch. */
  fetchImpl?: typeof fetch;
  /** Cache local de respostas; ausente = sem cache. */
  cache?: CacheOptions;
  /** prefer_markdown: tenta antes as variantes `.md` da URL (só aceitas como Markdown/text/plain). */
  preferMarkdown?: boolean;
  /** Pede só HTML (Accept sem text/markdown) e não tenta URLs alternativas: usado com seletores CSS. */
  htmlOnly?: boolean;
}

export type FetchResult = (
  | {
      kind: "native-markdown";
      /** URL final, depois de redirects. */
      finalUrl: string;
      markdown: string;
      /** Presente quando o cache foi consultado (FetchOptions.cache). */
      cache?: CacheStatus;
      /** Só em hit do cache: momento (ms) em que a resposta foi obtida do servidor. */
      fetchedAt?: number;
    }
  | {
      kind: "html";
      finalUrl: string;
      /** HTML já decodificado (header charset > <meta charset> > chardet). */
      html: string;
      cache?: CacheStatus;
      fetchedAt?: number;
    }
) & {
  /** URL pedida (sem fragmento), presente só quando o conteúdo veio de uma URL alternativa (variante .md). */
  requestedUrl?: string;
};

// ---------------------------------------------------------------- etapas 3-4

export interface PageMeta {
  /** URL final (depois de redirects). */
  url: string;
  canonical?: string;
  title?: string;
  description?: string;
  lang?: string;
  /** Base para resolver URLs relativas: <base href> resolvido contra `url`, senão `url`. */
  baseUrl: string;
}

export type ExtractStrategy = "main" | "article" | "role-main" | "readability" | "body";

export interface ExtractResult {
  root: Element;
  strategy: ExtractStrategy;
}

// ------------------------------------------------------------------ etapa 5

export interface LinkRecord {
  text: string;
  href: string;
}

export interface ConvertContext {
  /** Base absoluta para resolver URLs relativas. */
  baseUrl: string;
  /** Resolve href/src relativo para absoluto. Devolve o original se inválido. */
  resolveUrl(raw: string): string;
}

/** Cada arquivo em rules/ exporta uma função com esta assinatura. */
export type RuleRegistrar = (td: TurndownService, ctx: ConvertContext) => void;

// ---------------------------------------------------------------- etapa 6 / saída

export type Source = "html" | "native-markdown";

export interface Frontmatter {
  url: string;
  /** URL pedida, quando o conteúdo veio de uma variante (`url` é a variante usada). */
  requested_url?: string;
  canonical?: string;
  title?: string;
  description?: string;
  lang?: string;
  /** ISO 8601 com offset local, ex.: 2026-10-20T22:32:00-03:00 */
  fetched_at: string;
  source: Source;
  /** Só no modo outline. */
  mode?: "outline";
  /** Texto e slug do heading quando o documento é só uma seção (parâmetro `section` ou fragmento). */
  section?: string;
  section_slug?: string;
}

/** Resultado da conversão, ainda sem paginação. `body` começa com o H1. */
export interface ConvertedPage {
  meta: PageMeta;
  body: string;
  links: LinkRecord[];
  source: Source;
}

export interface PageSlice {
  /** Texto a devolver ao Claude (já com marcador de continuação se truncado). */
  text: string;
  total_chars: number;
  /** null quando não há mais conteúdo. */
  next_start_index: number | null;
}
