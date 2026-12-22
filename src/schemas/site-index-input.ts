import * as z from "zod/v4";
import { DEFAULT_MAX_CHARS } from "../constants.js";
import { httpUrl, MAX_MAX_CHARS, MIN_MAX_CHARS } from "./input.js";

export const SiteIndexInputSchema = z
  .object({
    url: httpUrl.describe(
      "Qualquer página do site (http:// ou https://). Usa a origem e, se a URL tiver um primeiro diretório (ex.: https://ex.com/docs/x), tenta antes https://ex.com/docs/llms.txt.",
    ),
    full: z
      .boolean()
      .default(false)
      .describe("Se true, busca /llms-full.txt (conteúdo completo da documentação, geralmente grande) em vez de /llms.txt (índice). Padrão false."),
    max_chars: z
      .number()
      .int()
      .min(MIN_MAX_CHARS)
      .max(MAX_MAX_CHARS)
      .default(DEFAULT_MAX_CHARS)
      .describe(`Máximo de caracteres por resposta (${MIN_MAX_CHARS}–${MAX_MAX_CHARS}, padrão ${DEFAULT_MAX_CHARS}). Se o arquivo for maior, a resposta termina com um marcador indicando o start_index da continuação.`),
    start_index: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe("Posição (em caracteres) do documento onde a resposta começa (padrão 0), para paginar."),
    return_content: z
      .boolean()
      .default(true)
      .describe(
        "Se true (padrão), devolve o texto do llms.txt no contexto (paginado). Se false, só salva em disco e devolve metadados; o índice estruturado (sections) vem no structuredContent de qualquer forma.",
      ),
  })
  .strict();

export type SiteIndexInput = z.infer<typeof SiteIndexInputSchema>;

const LinkSchema = z.object({
  title: z.string().describe("Texto do link (dado da página)."),
  url: z.string().describe("URL absoluta http(s) do link."),
  description: z.string().nullable().describe("Descrição depois do link, ou null."),
});

export const SiteIndexOutputSchema = z.object({
  source_url: z.string().describe("URL de onde o llms.txt veio (depois de redirects)."),
  title: z.string().nullable().describe("H1 do arquivo."),
  summary: z.string().nullable().describe("Blockquote logo depois do H1, ou null."),
  sections: z
    .array(z.object({ name: z.string().describe('Nome da seção H2 ("" para links antes do primeiro H2).'), links: z.array(LinkSchema) }))
    .describe("Seções e links do índice, limitados a 500 links no total (veja links_truncated)."),
  total_links: z.number().int().describe("Total de links válidos encontrados no arquivo."),
  links_truncated: z.boolean().describe("true se sections lista menos links do que o arquivo tem."),
  total_chars: z.number().int().describe("Tamanho do documento paginado (frontmatter + arquivo)."),
  next_start_index: z.number().int().nullable().describe("start_index para continuar a leitura, ou null."),
  saved_path: z.string().nullable().describe("Caminho absoluto do .md salvo, ou null se a gravação falhou."),
});
