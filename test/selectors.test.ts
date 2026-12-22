/**
 * Seletores CSS de inclusão e exclusão (include_selector / exclude_selectors).
 * Os casos "felizes" de conversão estão nos golden files fixtures/selectors-*.
 */
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handleBatch } from "../src/batch.js";
import type { BatchStructured, PipelineResult } from "../src/batch-types.js";
import { Web2mdError } from "../src/errors.js";
import { cleanupOldFiles, outputFileName, saveConversion } from "../src/output.js";
import { runPipeline } from "../src/pipeline.js";
import { BatchInputSchema } from "../src/schemas/batch-input.js";
import { InputSchema } from "../src/schemas/input.js";
import { normalizeSelectorOptions, selectorFileTag } from "../src/stages/selectors.js";
import type { ToolInput } from "../src/types.js";
import { convertHtmlInWorker, createConversionPool, type ConversionPool, type HtmlTask } from "../src/worker/client.js";
import { convertHtml } from "../src/worker/convert-core.js";

const URL_ = "https://exemplo.com/docs/p";
const LOREM = "texto de exemplo suficiente para passar da heurística de conteúdo vazio. ".repeat(4);

const PAGE = `<!DOCTYPE html><html lang="pt-BR"><head><title>Página de teste</title></head><body>
<nav><a href="/menu">Menu</a></nav>
<div class="banner"><p>Banner promocional que não deveria aparecer no resultado final.</p></div>
<main>
<h1>Título principal</h1>
<p>${LOREM}</p>
<div class="feedback"><p>Esta página foi útil?</p></div>
<h2>Detalhes</h2>
<div class="box"><p>Primeira caixa de conteúdo relevante.</p></div>
<div class="box"><p>Segunda caixa de conteúdo relevante.</p></div>
</main>
</body></html>`;

const convert = (opts: { mode?: "article" | "full"; includeSelector?: string; excludeSelectors?: string[] } = {}) =>
  convertHtml(PAGE, URL_, { mode: opts.mode ?? "article", includeLinks: false, ...opts }).body;

function catchErr(fn: () => unknown): Web2mdError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(Web2mdError);
    return err as Web2mdError;
  }
  throw new Error("esperava um erro");
}

describe("convertHtml com seletores", () => {
  it("exclude_selectors remove elementos em mode article e full", () => {
    for (const mode of ["article", "full"] as const) {
      const body = convert({ mode, excludeSelectors: [".feedback", ".banner"] });
      expect(body).not.toContain("foi útil");
      expect(body).not.toContain("Banner promocional");
      expect(body).toContain("Primeira caixa");
    }
  });

  it("include_selector junta os matches em ordem de documento e usa o título da página", () => {
    const body = convert({ includeSelector: ".box" });
    expect(body).toBe("# Página de teste\n\nPrimeira caixa de conteúdo relevante.\n\nSegunda caixa de conteúdo relevante.\n");
  });

  it("include_selector não duplica descendentes de outro match", () => {
    const body = convert({ includeSelector: "main, .box" });
    expect(body.match(/Primeira caixa/g)).toHaveLength(1);
  });

  it("include_selector fora do main funciona em mode article (sem Readability)", () => {
    const body = convert({ includeSelector: ".banner" });
    expect(body).toContain("Banner promocional");
    expect(body).not.toContain("Primeira caixa");
  });

  it("include_selector em body devolve o corpo inteiro", () => {
    const body = convert({ includeSelector: "body" });
    expect(body).toContain("Banner promocional");
    expect(body).toContain("Menu");
  });

  it("include + exclude: a exclusão vale dentro da inclusão", () => {
    const body = convert({ includeSelector: "main", excludeSelectors: [".feedback"] });
    expect(body).toContain("# Título principal");
    expect(body).not.toContain("foi útil");
  });

  it("seletor inválido vira INVALID_ARGUMENT citando o seletor sanitizado", () => {
    const inc = catchErr(() => convert({ includeSelector: "div[[\n<<<WEB2MD" }));
    expect(inc.code).toBe("INVALID_ARGUMENT");
    expect(inc.message).toContain("Invalid or unsupported CSS selector");
    expect(inc.message).toContain("include_selector");
    expect(inc.message).toContain('"div[[ <<<WEB2MD"');
    expect(inc.message).not.toContain("\n");

    const exc = catchErr(() => convert({ excludeSelectors: [".ok", "p:::x"] }));
    expect(exc.code).toBe("INVALID_ARGUMENT");
    expect(exc.message).toContain("exclude_selectors");
    expect(exc.message).toContain('"p:::x"');
  });

  it("include_selector sem match: erro claro sugerindo conferir o seletor ou mode=full", () => {
    const err = catchErr(() => convert({ includeSelector: ".nao-existe" }));
    expect(err.code).toBe("EMPTY_CONTENT");
    expect(err.message).toContain('".nao-existe"');
    expect(err.message).toContain("Check the selector");
    expect(err.message).toContain('mode="full"');
  });

  it("include_selector que casa só com o <head> conta como sem match", () => {
    expect(catchErr(() => convert({ includeSelector: "title" })).code).toBe("EMPTY_CONTENT");
  });

  it("exclusão que remove tudo: erro de página vazia", () => {
    for (const sel of ["body", "html", "nav, .banner, main"]) {
      const err = catchErr(() => convert({ excludeSelectors: [sel] }));
      expect(err.code).toBe("EMPTY_CONTENT");
      expect(err.message).toContain("exclude_selectors");
    }
  });

  it("include_links coleta os links da página sem os excluídos", () => {
    const html = PAGE.replace("<p>Primeira", '<p><a href="/x">link x</a> Primeira');
    const { links } = convertHtml(html, URL_, {
      mode: "article",
      includeLinks: true,
      includeSelector: ".box",
      excludeSelectors: ["nav"],
    });
    expect(links.map((l) => l.href)).toEqual(["https://exemplo.com/x"]);
  });
});

describe("normalizeSelectorOptions (validação no worker)", () => {
  it("apara e aceita valores válidos", () => {
    expect(normalizeSelectorOptions({ includeSelector: "  main ", excludeSelectors: [" .a "] })).toEqual({
      includeSelector: "main",
      excludeSelectors: [".a"],
    });
    expect(normalizeSelectorOptions({})).toEqual({});
  });

  it.each([
    [{ includeSelector: 42 }],
    [{ includeSelector: "   " }],
    [{ includeSelector: "a".repeat(501) }],
    [{ excludeSelectors: ".a" }],
    [{ excludeSelectors: Array(21).fill(".a") }],
    [{ excludeSelectors: [""] }],
    [{ excludeSelectors: [null] }],
  ])("rejeita %j", (raw) => {
    expect(() => normalizeSelectorOptions(raw as never)).toThrow(Web2mdError);
  });
});

describe("schemas", () => {
  const base = { url: URL_ };
  it("tool única aceita os parâmetros e aplica limites", () => {
    expect(InputSchema.parse({ ...base, include_selector: " main ", exclude_selectors: [".a"] })).toMatchObject({
      include_selector: "main",
      exclude_selectors: [".a"],
    });
    expect(InputSchema.safeParse({ ...base, include_selector: "" }).success).toBe(false);
    expect(InputSchema.safeParse({ ...base, include_selector: "a".repeat(501) }).success).toBe(false);
    expect(InputSchema.safeParse({ ...base, include_selector: "a".repeat(500) }).success).toBe(true);
    expect(InputSchema.safeParse({ ...base, exclude_selectors: [] }).success).toBe(false);
    expect(InputSchema.safeParse({ ...base, exclude_selectors: Array(21).fill(".a") }).success).toBe(false);
    expect(InputSchema.safeParse({ ...base, exclude_selectors: Array(20).fill(".a") }).success).toBe(true);
    expect(InputSchema.safeParse({ ...base, exclude_selectors: ["a".repeat(501)] }).success).toBe(false);
  });

  it("lote aceita os parâmetros", () => {
    const parsed = BatchInputSchema.parse({ urls: [URL_], include_selector: ".x", exclude_selectors: [".y"] });
    expect(parsed.include_selector).toBe(".x");
    expect(parsed.exclude_selectors).toEqual([".y"]);
    expect(BatchInputSchema.safeParse({ urls: [URL_], exclude_selectors: Array(21).fill(".a") }).success).toBe(false);
  });
});

describe("nome do arquivo salvo", () => {
  it("sem seletores o nome não muda; com seletores ganha .sel-<hash>", () => {
    const plain = outputFileName(URL_, "article");
    expect(outputFileName(URL_, "article", undefined)).toBe(plain);
    expect(selectorFileTag(undefined, undefined)).toBeUndefined();
    expect(selectorFileTag(undefined, [])).toBeUndefined();

    const tag = selectorFileTag(".box", [".a", ".b"])!;
    expect(tag).toMatch(/^[0-9a-f]{8}$/);
    const withSel = outputFileName(URL_, "article", tag);
    expect(withSel).toBe(plain.replace(/\.md$/, `.sel-${tag}.md`));
    expect(outputFileName(URL_, "full", tag)).toBe(plain.replace(/\.md$/, `.sel-${tag}.full.md`));
  });

  it("a marca é estável, ignora ordem/repetição das exclusões e distingue inclusão de exclusão", () => {
    expect(selectorFileTag(".box", [".b", ".a", ".a"])).toBe(selectorFileTag(" .box ", [".a", ".b"]));
    expect(selectorFileTag(".a")).not.toBe(selectorFileTag(undefined, [".a"]));
    expect(selectorFileTag(".a")).not.toBe(selectorFileTag(".b"));
  });

  it("conversões com e sem seletores do mesmo URL não se sobrescrevem; a limpeza reconhece .sel-", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "web2md-sel-out-"));
    try {
      const a = await saveConversion("# A\n", URL_, "article", dir);
      const b = await saveConversion("# B\n", URL_, "article", dir, selectorFileTag(".box"));
      const c = await saveConversion("# C\n", URL_, "article", dir, selectorFileTag(".outro"));
      expect(new Set([a, b, c]).size).toBe(3);
      const old = Date.now() / 1000 - 30 * 86_400;
      for (const f of [a, b, c]) utimesSync(f, old, old);
      writeFileSync(path.join(dir, "alheio.sel-12345678.md"), "x");
      expect(await cleanupOldFiles(dir, 7)).toBe(3);
      expect(readdirSync(dir)).toEqual(["alheio.sel-12345678.md"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker e pipeline", { timeout: 30_000 }, () => {
  let pool: ConversionPool;
  beforeAll(() => {
    pool = createConversionPool({ maxWorkers: 2, taskTimeoutMs: 20_000 });
  });
  afterAll(() => pool.shutdown());

  const task = (over: Partial<HtmlTask> = {}): HtmlTask => ({
    html: PAGE,
    pageUrl: URL_,
    mode: "article",
    includeLinks: false,
    wantHeadings: false,
    ...over,
  });

  it("seletores atravessam o protocolo do worker", async () => {
    const out = await convertHtmlInWorker(task({ includeSelector: ".box", excludeSelectors: [".box + .box"] }), { pool });
    expect(out.body).toContain("Primeira caixa");
    expect(out.body).not.toContain("Segunda caixa");
  });

  it("erro de seletor inválido chega como Web2mdError (não genérico)", async () => {
    const err = await convertHtmlInWorker(task({ includeSelector: "##" }), { pool }).catch((e) => e);
    expect(err).toBeInstanceOf(Web2mdError);
    expect(err.code).toBe("INVALID_ARGUMENT");
  });

  it("o worker revalida o que recebe pelo protocolo", async () => {
    const bad = { ...task(), kind: "html" as const, excludeSelectors: [7], limits: { maxNodes: 100_000, maxDepth: 512 } };
    const err = await pool.run(bad as never).catch((e) => e);
    expect(err).toBeInstanceOf(Web2mdError);
    expect(err.code).toBe("INVALID_ARGUMENT");
  });

  it("seletor patológico é cortado pelo timeout do worker e o pool segue funcionando", async () => {
    const short = createConversionPool({ maxWorkers: 1, taskTimeoutMs: 3_000 });
    try {
      const depth = 200;
      const deep = `<html><body><main><p>${LOREM}</p>${"<div>".repeat(depth)}x${"</div>".repeat(depth)}</main></body></html>`;
      const err = await convertHtmlInWorker(task({ html: deep, excludeSelectors: [":has(div div div span)"] }), {
        pool: short,
      }).catch((e) => e);
      expect(err).toMatchObject({ code: "CONVERSION_TIMEOUT" });
      const ok = await convertHtmlInWorker(task({ excludeSelectors: [".banner"] }), { pool: short });
      expect(ok.body).toContain("Título principal");
    } finally {
      await short.shutdown();
    }
  });

  const input = (over: Partial<ToolInput> = {}): ToolInput => ({
    url: URL_,
    mode: "article",
    max_chars: 50_000,
    start_index: 0,
    include_links: false,
    return_content: true,
    ...over,
  });
  const fetchImpl = (body: string, contentType = "text/html; charset=utf-8") =>
    (async () => new Response(body, { status: 200, headers: { "content-type": contentType } })) as unknown as typeof fetch;

  it("outline e section continuam funcionando com seletores (frontmatter com o título da página)", async () => {
    const outline = await runPipeline(
      input({ mode: "outline", include_selector: "main", exclude_selectors: [".feedback"] }),
      { fetchImpl: fetchImpl(PAGE) },
      { pool },
    );
    expect(outline.headings?.map((h) => h.heading)).toEqual(["Título principal", "Detalhes"]);
    expect(outline.document).toContain("title: Página de teste");
    expect(outline.document).not.toContain("foi útil");

    const section = await runPipeline(
      input({ section: "detalhes", exclude_selectors: [".box + .box"] }),
      { fetchImpl: fetchImpl(PAGE) },
      { pool },
    );
    expect(section.text).toContain("## Detalhes");
    expect(section.text).toContain("Primeira caixa");
    expect(section.text).not.toContain("Segunda caixa");
  });

  it("servidor que negocia Markdown: com seletores, pede só HTML e aplica os seletores", async () => {
    const accepts: string[] = [];
    const negotiating = (async (_u: string | URL, init?: RequestInit) => {
      const accept = String((init?.headers as Record<string, string>)?.Accept ?? "");
      accepts.push(accept);
      return accept.includes("text/markdown")
        ? new Response("# Doc\n\ntexto\n", { headers: { "content-type": "text/markdown" } })
        : new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } });
    }) as typeof fetch;
    const page = await runPipeline(
      input({ exclude_selectors: [".box + .box"], prefer_markdown: true }),
      { fetchImpl: negotiating },
      { pool },
    );
    expect(page.source).toBe("html");
    expect(page.text).toContain("Primeira caixa");
    expect(page.text).not.toContain("Segunda caixa");
    expect(accepts).toHaveLength(1);
    expect(accepts[0]).not.toContain("text/markdown");
    // Sem seletores, o mesmo servidor continua entregando Markdown nativo.
    const plain = await runPipeline(input({}), { fetchImpl: negotiating }, { pool });
    expect(plain.source).toBe("native-markdown");
  });

  it("Markdown nativo com seletores: erro claro", async () => {
    const err = await runPipeline(
      input({ exclude_selectors: [".x"] }),
      { fetchImpl: fetchImpl("# Doc\n\ntexto\n", "text/markdown") },
      { pool },
    ).catch((e) => e);
    expect(err).toBeInstanceOf(Web2mdError);
    expect(err.code).toBe("INVALID_ARGUMENT");
    expect(err.message).toContain("native Markdown");
  });
});

describe("lote com seletores", () => {
  const fakePage = (url: string): PipelineResult => ({
    text: "x",
    total_chars: 10,
    next_start_index: null,
    source: "html",
    url,
    document: `# T\n\n${url}\n`,
    title: "T",
    document_chars: 10,
    section: null,
    headings: null,
    headings_truncated: false,
  });

  it("repassa os seletores a cada URL e grava com nome distinto", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "web2md-sel-batch-"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const run = vi.fn(async (i: ToolInput) => fakePage(i.url));
      const urls = ["https://exemplo.com/a", "https://exemplo.com/b"];
      const withSel = await handleBatch(
        BatchInputSchema.parse({ urls, include_selector: ".doc", exclude_selectors: [".ad"], return_content: false }),
        { run, outputDir: dir },
      );
      for (const call of run.mock.calls) {
        expect(call[0]).toMatchObject({ include_selector: ".doc", exclude_selectors: [".ad"] });
      }
      const plain = await handleBatch(BatchInputSchema.parse({ urls, return_content: false }), { run, outputDir: dir });
      expect(run.mock.calls[2]![0]).not.toHaveProperty("include_selector");
      expect(run.mock.calls[2]![0]).not.toHaveProperty("exclude_selectors");

      const tag = selectorFileTag(".doc", [".ad"])!;
      const s1 = withSel.structuredContent as unknown as BatchStructured;
      const s2 = plain.structuredContent as unknown as BatchStructured;
      expect(s1.items.every((i) => i.status === "ok" && i.slug.endsWith(`.sel-${tag}`))).toBe(true);
      expect(s2.items.every((i) => i.status === "ok" && !i.slug.includes(".sel-"))).toBe(true);
      expect(readdirSync(dir)).toHaveLength(4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
