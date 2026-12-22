import * as z from "zod/v4";
import {
  CRAWL_DEFAULT_MAX_DEPTH,
  CRAWL_DEFAULT_MAX_PAGES,
  CRAWL_MAX_DEPTH,
  CRAWL_MAX_EXCLUDE_PATTERNS,
  CRAWL_MAX_PAGES,
} from "../crawl/constants.js";
import { httpUrl } from "./input.js";

/**
 * Fontes de descoberta aceitas. Ponto de extensão: uma fonte nova (ex.: "llms", a partir de parseLlmsTxt)
 * entra aqui e no registro LIST_SOURCES de src/crawl/sources.ts.
 */
export const CRAWL_SOURCES = ["auto", "sitemap", "llms", "links"] as const;

export const CrawlInputSchema = z
  .object({
    url: httpUrl.describe("URL raiz do crawl (http:// ou https://). Só páginas da MESMA origem dela entram."),
    source: z
      .enum(CRAWL_SOURCES)
      .default("auto")
      .describe(
        'De onde vêm as páginas. "auto" (padrão): sitemap se houver um com páginas dentro do escopo; senão llms.txt; senão links. "sitemap": linhas Sitemap: do robots.txt ou /sitemap.xml (sitemap index com um nível). "llms": links do llms.txt do site (o mesmo de web2md_site_index). "links": segue os links das páginas convertidas, em largura, a partir da raiz, até max_depth.',
      ),
    max_pages: z
      .number()
      .int()
      .min(1)
      .max(CRAWL_MAX_PAGES)
      .default(CRAWL_DEFAULT_MAX_PAGES)
      .describe(`Máximo de páginas buscadas (1–${CRAWL_MAX_PAGES}, padrão ${CRAWL_DEFAULT_MAX_PAGES}). Falhas contam. Ao atingir o limite, truncated=true.`),
    max_depth: z
      .number()
      .int()
      .min(0)
      .max(CRAWL_MAX_DEPTH)
      .default(CRAWL_DEFAULT_MAX_DEPTH)
      .describe(`Só para source "links": profundidade máxima a partir da raiz (0–${CRAWL_MAX_DEPTH}, padrão ${CRAWL_DEFAULT_MAX_DEPTH}; 0 = só a raiz).`),
    path_prefix: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .optional()
      .describe('Só URLs cujo caminho começa com este prefixo (ex.: "/docs/guide/"). Padrão: o diretório da URL raiz.'),
    exclude_patterns: z
      .array(z.string().min(1).max(200))
      .max(CRAWL_MAX_EXCLUDE_PATTERNS)
      .default([])
      .describe(
        `Até ${CRAWL_MAX_EXCLUDE_PATTERNS} padrões de URLs a ignorar. Sem curinga: substring do caminho+query (ex.: "/changelog"). Com * ou ?: glob do caminho inteiro (* não atravessa "/", ** atravessa; ex.: "/blog/**").`,
      ),
    mode: z
      .enum(["article", "full"])
      .default("article")
      .describe('Modo de extração de cada página: "article" (padrão) só o conteúdo principal; "full" o <body> inteiro.'),
    include_links: z
      .boolean()
      .default(false)
      .describe('Se true, anexa "## Links da página" em cada arquivo salvo. Padrão false.'),
  })
  .strict();

export type CrawlInput = z.infer<typeof CrawlInputSchema>;

export const CRAWL_SKIP_REASONS = ["robots", "prefix", "origin", "limit", "pattern"] as const;

export const CrawlOutputSchema = z.object({
  root: z.string().describe("URL raiz normalizada (sem fragmento)."),
  source_used: z.enum(["sitemap", "llms", "links"]).describe("Fonte de descoberta efetivamente usada."),
  path_prefix: z.string().describe("Prefixo de caminho aplicado."),
  discovered: z.number().int().describe("URLs distintas descobertas dentro do escopo (origem, prefixo, robots e exclusões)."),
  converted: z.number().int().describe("Páginas convertidas e salvas (arquivos em files)."),
  failed: z.array(z.object({ url: z.string(), error: z.string() })).describe("Páginas que falharam (cada falha é isolada)."),
  skipped: z
    .array(z.object({ url: z.string(), reason: z.enum(CRAWL_SKIP_REASONS) }))
    .describe("URLs ignoradas e o motivo (lista limitada; o total vai em skipped_total)."),
  skipped_total: z.number().int(),
  files: z
    .array(z.object({ url: z.string(), title: z.string().nullable(), saved_path: z.string(), chars: z.number().int() }))
    .describe("Arquivos .md salvos, na ordem do crawl. url é a URL final da página."),
  output_dir: z.string(),
  truncated: z.boolean().describe("true se havia mais páginas do que max_pages."),
  deadline_exceeded: z.boolean().describe("true se o prazo total do crawl estourou (resultado parcial)."),
  elapsed_ms: z.number().int(),
});

export type CrawlStructured = z.infer<typeof CrawlOutputSchema>;
