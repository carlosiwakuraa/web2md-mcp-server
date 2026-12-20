import * as z from "zod/v4";
import { MAX_EXCLUDE_SELECTORS, MAX_SELECTOR_CHARS } from "../stages/selectors.js";

/** Campos de seletores CSS compartilhados pela tool de URL única e pela de lote (ver stages/selectors.ts). */
export function selectorFields(scope: "single" | "batch") {
  const all = scope === "batch" ? " Vale para todas as URLs do lote." : "";
  return {
    include_selector: z
      .string()
      .trim()
      .min(1)
      .max(MAX_SELECTOR_CHARS)
      .optional()
      .describe(
        `Seletor CSS (1–${MAX_SELECTOR_CHARS} caracteres) do conteúdo a converter, ex.: "main .markdown-body" ou "#docs article, .changelog". O conteúdo passa a ser os elementos que casam, em ordem de documento, sem Readability (mode article/full não escolhe mais o conteúdo); título e frontmatter continuam vindo da página. Use quando article/full trouxerem lixo ou perderem conteúdo. Sem match é erro.${all}`,
      ),
    exclude_selectors: z
      .array(z.string().trim().min(1).max(MAX_SELECTOR_CHARS))
      .min(1)
      .max(MAX_EXCLUDE_SELECTORS)
      .optional()
      .describe(
        `Lista (1–${MAX_EXCLUDE_SELECTORS}) de seletores CSS removidos da página antes da extração, em qualquer modo, ex.: [".cookie-banner", ".feedback-widget", "div.sidebar"]. Útil para banners, widgets e blocos laterais feitos com div.${all}`,
      ),
  };
}
