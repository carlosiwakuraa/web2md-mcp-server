import * as z from "zod/v4";
import { DEFAULT_MAX_CHARS, MAX_URL_LENGTH } from "../constants.js";
import { DEFAULT_MAX_RESULTS, MAX_MAX_RESULTS } from "../stages/search.js";
import { selectorFields } from "./selectors.js";

export const MIN_MAX_CHARS = 100;
export const MAX_MAX_CHARS = 500_000;

/** Validador de URL http(s) compartilhado pela tool de URL única e pela de lote. */
export const httpUrl = z
  .string()
  .max(MAX_URL_LENGTH, { error: `A URL excede o limite de ${MAX_URL_LENGTH} caracteres`, abort: true })
  .url()
  .refine((value) => /^https?:\/\//i.test(value), {
    message: "A URL deve começar com http:// ou https://",
  });

/** Uso do cache local de respostas HTTP (compartilhado com a tool de lote). */
export const CacheModeSchema = z
  .enum(["use", "refresh", "bypass"])
  .default("use")
  .describe(
    'Cache local da resposta HTTP. "use" (padrão): dentro do TTL reaproveita a página já baixada sem rede (paginar com start_index ou pedir outline/section em sequência não baixa de novo); depois do TTL revalida com o servidor. "refresh": sempre revalida com o servidor antes de usar. "bypass": ignora o cache e não grava. Use "refresh" ou "bypass" quando o usuário pedir a versão mais recente da página.',
  );

/** prefer_markdown, compartilhado pela tool de URL única e pela de lote. */
export const preferMarkdown = z
  .boolean()
  .default(false)
  .describe(
    'Se true, tenta antes a versão Markdown que o próprio site publica (/a/b -> /a/b.md; /a/b/ -> /a/b/index.md e /a/b.md). Só é aceita se vier como Markdown (text/markdown ou text/plain que não seja HTML); senão (404, HTML etc.) a URL pedida é convertida normalmente. Quando a variante é usada, o frontmatter traz source: native-markdown, url com a variante e requested_url com a URL pedida. Padrão false.',
  );

export const InputSchema = z
  .object({
    url: httpUrl.describe(
        "URL absoluta http:// ou https:// da página a converter. Exemplo: https://developer.mozilla.org/en-US/docs/Web/HTML/Element/table",
      ),
    mode: z
      .enum(["article", "full", "outline"])
      .default("article")
      .describe(
        'Modo de extração. "article" (padrão) devolve só o conteúdo principal, sem menu, rodapé ou barra lateral. "full" converte o <body> inteiro; use se "article" devolver pouco conteúdo ou o conteúdo errado. "outline" converte como "article", mas devolve só o índice de headings (nível, texto, slug, offset e tamanho de cada seção) para economizar contexto; depois leia a seção desejada com o parâmetro section. O texto do índice respeita max_chars: se não couber, mostra só os primeiros headings e termina com um aviso de truncamento.',
      ),
    max_chars: z
      .number()
      .int()
      .min(MIN_MAX_CHARS)
      .max(MAX_MAX_CHARS)
      .default(DEFAULT_MAX_CHARS)
      .describe(
        `Máximo de caracteres por resposta (${MIN_MAX_CHARS}–${MAX_MAX_CHARS}, padrão ${DEFAULT_MAX_CHARS}). Se o documento for maior, a resposta termina com um marcador indicando o start_index da continuação. Com mode="outline" limita o tamanho do índice (que não é paginado): o que não couber é omitido, com um aviso no fim.`,
      ),
    start_index: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Posição (em caracteres) do documento completo onde a resposta começa (padrão 0). Para páginas longas, use o valor indicado no marcador de truncamento da resposta anterior.",
      ),
    include_links: z
      .boolean()
      .default(false)
      .describe(
        'Se true, anexa ao final a seção "## Links da página" com todos os links do conteúdo convertido (texto e URL absoluta). Padrão false.',
      ),
    section: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Devolve só uma seção do documento convertido: o heading e tudo até o próximo heading de nível igual ou menor (subseções incluídas). Aceita o slug do heading (ver mode="outline"), o texto do heading (sem diferenciar caixa/acentos; prefixo ou trecho vale se for unívoco) ou o id HTML. Sem section, o fragmento "#x" da URL é usado se casar com um heading. max_chars/start_index paginam dentro da seção. Seção inexistente ou ambígua devolve erro listando os headings disponíveis. Com mode="outline", restringe o índice a essa seção.',
      ),
    return_content: z
      .boolean()
      .default(true)
      .describe(
        'Se true (padrão), devolve o Markdown completo no contexto do modelo com paginação via max_chars/start_index. Se false, salva o arquivo em disco e devolve apenas metadados (url, título, tamanho, caminho) — útil para fetch em lote ou quando o conteúdo será lido depois por uma ferramenta de arquivo. Use false quando o usuário só pedir para salvar, baixar ou exportar a página, sem perguntar nada sobre o conteúdo.',
      ),
    cache: CacheModeSchema,
    query: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe(
        'Busca dentro da página: em vez do documento inteiro, devolve só os trechos mais relevantes para estes termos (cada heading até o próximo; ranqueamento BM25, sem diferenciar caixa/acentos, com peso extra para o texto do heading). Cada trecho vem precedido do caminho de headings (ex.: "Instalação > npm"). Use para uma pergunta específica sobre uma página longa. Com section, busca só dentro da seção. Não combina com mode="outline" nem com start_index > 0.',
      ),
    max_results: z
      .number()
      .int()
      .min(1)
      .max(MAX_MAX_RESULTS)
      .default(DEFAULT_MAX_RESULTS)
      .describe(
        `Com query: máximo de trechos devolvidos (1–${MAX_MAX_RESULTS}, padrão ${DEFAULT_MAX_RESULTS}), em ordem de relevância. Se não couberem em max_chars, vêm menos trechos, com um aviso. Ignorado sem query.`,
      ),
    ...selectorFields("single"),
    prefer_markdown: preferMarkdown,
  })
  .strict();
// As combinações inválidas de query (com outline ou start_index > 0) são checadas em runPipeline, antes de
// qualquer requisição (assertSearchCombination): um refine aqui impediria .pick()/.omit() neste schema.

/** Heading/seção no structuredContent. Offsets em caracteres do documento completo salvo (frontmatter incluído). */
export const HeadingSchema = z.object({
  heading: z.string().describe("Texto do heading."),
  level: z.number().int().describe("Nível do heading (1–6)."),
  slug: z.string().describe("Slug estável e único no documento; use em section."),
  id: z.string().nullable().describe("Id HTML original do heading, se houver."),
  start: z.number().int().describe("Offset inicial da seção no documento completo."),
  end: z.number().int().describe("Offset final (exclusivo) da seção: até o próximo heading de nível igual ou menor."),
  chars: z.number().int().describe("Tamanho da seção (end - start)."),
});

export type InputType = z.infer<typeof InputSchema>;

/** Contrato do structuredContent devolvido pela tool. */
export const OutputSchema = z.object({
  url: z.string().describe("URL final, depois de redirects."),
  source: z.enum(["html", "native-markdown"]).describe("Origem do Markdown."),
  total_chars: z
    .number()
    .int()
    .describe(
      "Tamanho total (em caracteres) do texto que é paginado por start_index: o documento completo ou, com section, o documento da seção (frontmatter + seção). Com mode=\"outline\", o tamanho do documento completo.",
    ),
  document_chars: z
    .number()
    .int()
    .describe("Tamanho do documento completo salvo em disco (frontmatter + corpo), com ou sem section/outline."),
  section: HeadingSchema.nullable().describe("A seção devolvida (com section ou fragmento da URL); null caso contrário."),
  headings: z
    .array(HeadingSchema)
    .nullable()
    .describe(
      'Lista estruturada de headings com mode="outline" (e return_content=true); null caso contrário. Limitada a 500 itens (veja headings_truncated), independentemente de max_chars.',
    ),
  headings_truncated: z
    .boolean()
    .describe("true se headings foi cortada em 500 itens (a página tem mais headings do que os listados); false caso contrário."),
  matches: z
    .array(
      z.object({
        slug: z.string().nullable().describe("Slug do heading do trecho (use em section), ou null para trechos sem heading."),
        heading: z.string().describe("Texto do heading do trecho (ou um rótulo entre parênteses, para trechos sem heading)."),
        level: z.number().int().describe("Nível do heading (1–6), ou 0 para trechos sem heading."),
        path: z.array(z.string()).describe("Caminho de headings, do mais externo ao do trecho."),
        score: z.number().describe("Relevância BM25 (maior é melhor)."),
        start: z.number().int().describe("Offset inicial do trecho no documento completo (frontmatter incluído)."),
        end: z.number().int().describe("Offset final (exclusivo) do trecho: até o próximo heading de qualquer nível."),
        chars: z.number().int().describe("Tamanho do trecho (end - start)."),
      }),
    )
    .nullable()
    .describe("Com query (e return_content=true): trechos exibidos, em ordem de relevância (vazio se nada casou); null caso contrário."),
  next_start_index: z
    .number()
    .int()
    .nullable()
    .describe("start_index para continuar a leitura, ou null se esta resposta chegou ao fim."),
  saved_path: z
    .string()
    .nullable()
    .describe("Caminho absoluto do arquivo .md com o documento completo salvo em disco, ou null se a gravação falhou."),
  cache: z
    .enum(["hit", "revalidated", "miss", "bypass"])
    .describe(
      'Origem da resposta HTTP: "hit" (cache local, sem rede), "revalidated" (servidor confirmou com 304 que não mudou), "miss" (baixada agora) ou "bypass" (cache não usado).',
    ),
});
