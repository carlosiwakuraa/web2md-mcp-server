import { describe, expect, it } from "vitest";
import { Web2mdError } from "../src/errors.js";
import { runPipeline } from "../src/pipeline.js";
import { InputSchema } from "../src/schemas/input.js";
import { parseHeadings } from "../src/stages/outline.js";
import {
  PARAGRAPH_CHUNK_CHARS,
  headingPaths,
  paragraphChunks,
  rankChunks,
  renderResults,
  searchDocument,
  splitChunks,
  tokenize,
} from "../src/stages/search.js";
import type { ToolInput } from "../src/types.js";

const DOC = [
  "# Guia",
  "",
  "Intro do guia.",
  "",
  "## Instalação",
  "",
  "Como instalar o pacote no seu projeto.",
  "",
  "### npm",
  "",
  "Rode npm install web2md.",
  "",
  "### yarn",
  "",
  "Rode yarn add web2md.",
  "",
  "## Configuração",
  "",
  "Defina a variável de ambiente WEB2MD_OUTPUT_DIR para mudar a pasta de saída.",
  "",
  "## Perguntas frequentes",
  "",
  "Respostas sobre proxy e timeout.",
  "",
].join("\n");

function rank(md: string, query: string) {
  return rankChunks(md, splitChunks(md, parseHeadings(md)), query);
}

describe("tokenize", () => {
  it("sem caixa e sem acento, sem stopwords e sem letras soltas; números ficam", () => {
    expect(tokenize("A Configuração do Proxy e o TIMEOUT de 30 s")).toEqual(["configuracao", "proxy", "timeout", "30"]);
    expect(tokenize("How to install the package")).toEqual(["install", "package"]);
    expect(tokenize("v1.6 node20")).toEqual(["v1", "6", "node20"]);
  });
});

describe("splitChunks", () => {
  it("cada heading até o próximo heading de qualquer nível; texto antes do primeiro heading é um trecho", () => {
    const md = "Preâmbulo solto.\n\n" + DOC;
    const chunks = splitChunks(md, parseHeadings(md));
    expect(chunks[0]).toMatchObject({ heading: null, label: "(antes do primeiro heading)", start: 0 });
    expect(md.slice(chunks[0]!.start, chunks[0]!.end)).toBe("Preâmbulo solto.\n");
    const inst = chunks.find((c) => c.heading?.slug === "instalacao")!;
    expect(md.slice(inst.start, inst.end)).toBe("## Instalação\n\nComo instalar o pacote no seu projeto.\n");
    expect(chunks.map((c) => c.label)).toEqual([
      "(antes do primeiro heading)",
      "Guia",
      "Instalação",
      "npm",
      "yarn",
      "Configuração",
      "Perguntas frequentes",
    ]);
  });

  it("caminho de headings sem o H1 único da página", () => {
    const paths = headingPaths(parseHeadings(DOC));
    expect(paths[0]).toEqual(["Guia"]);
    expect(paths[2]).toEqual(["Instalação", "npm"]);
    const twoH1 = headingPaths(parseHeadings("# A\n\n## x\n\n# B\n\n## y\n"));
    expect(twoH1[3]).toEqual(["B", "y"]);
  });

  it("com within, só os trechos da seção", () => {
    const hs = parseHeadings(DOC);
    const inst = hs.find((h) => h.slug === "instalacao")!;
    expect(splitChunks(DOC, hs, inst).map((c) => c.label)).toEqual(["Instalação", "npm", "yarn"]);
  });
});

describe("rankChunks (BM25)", () => {
  it("relevância: o trecho com os termos vem primeiro; só score > 0", () => {
    const r = rank(DOC, "variável de ambiente pasta");
    expect(r[0]!.heading!.slug).toBe("configuracao");
    expect(r.every((x) => x.score > 0)).toBe(true);
    expect(r).toHaveLength(1);
  });

  it("compara sem acento e sem caixa", () => {
    expect(rank(DOC, "CONFIGURACAO")[0]!.heading!.slug).toBe("configuracao");
    expect(rank(DOC, "instalação")[0]!.heading!.slug).toBe("instalacao");
  });

  it("peso extra para termos no heading", () => {
    const md = "## Outro assunto\n\nAqui falamos de cache uma vez.\n\n## Cache\n\nTexto qualquer sobre o tema.\n";
    const r = rank(md, "cache");
    expect(r.map((x) => x.heading!.slug)).toEqual(["cache", "outro-assunto"]);
    expect(r[0]!.score).toBeGreaterThan(r[1]!.score);
  });

  it("termos de ancestrais contam (caminho) e o heading do próprio trecho conta mais", () => {
    const r = rank(DOC, "instalação npm");
    expect(r[0]!.heading!.slug).toBe("npm");
    expect(r.map((x) => x.heading!.slug)).toContain("instalacao");
  });

  it("sem nenhum termo em comum: vazio", () => {
    expect(rank(DOC, "kubernetes helm")).toEqual([]);
    expect(rank(DOC, "de the a")).toEqual([]); // só stopwords
  });
});

describe("página sem headings", () => {
  const para = (i: number) => `Parágrafo ${i} com texto de enchimento sobre assuntos variados. `.repeat(6).trim();

  it("divide em blocos de parágrafos de tamanho limitado", () => {
    const md = Array.from({ length: 20 }, (_, i) => para(i)).join("\n\n") + "\n";
    const blocks = paragraphChunks(md);
    expect(blocks.length).toBeGreaterThan(3);
    for (const [s, e] of blocks) expect(e - s).toBeLessThanOrEqual(PARAGRAPH_CHUNK_CHARS + 1);
    // cobre todo o texto, em ordem, sem sobreposição
    expect(md.slice(blocks[0]![0], blocks.at(-1)![1])).toBe(md);
  });

  it("não quebra bloco de código cercado, mesmo com linhas em branco e maior que o alvo", () => {
    const code = "```js\n" + Array.from({ length: 80 }, (_, i) => `const v${i} = ${i};\n`).join("\n") + "```";
    const md = `${para(1)}\n\n${code}\n\n${para(2)}\n`;
    const blocks = paragraphChunks(md).map(([s, e]) => md.slice(s, e));
    const withCode = blocks.find((b) => b.includes("const v0"))!;
    expect(withCode).toContain("const v79 = 79;");
    expect(withCode).toContain("```js");
    expect(withCode.trimEnd().endsWith("```")).toBe(true);
  });

  it("busca devolve o bloco certo, com rótulo e sem slug", () => {
    const md = Array.from({ length: 20 }, (_, i) => para(i)).join("\n\n") + "\n\nO segredo zebra fica aqui.\n";
    const out = searchDocument(md, [], { query: "zebra", maxResults: 3, maxChars: 50_000, base: 0, prefix: "" });
    expect(out.matches).toHaveLength(1);
    expect(out.matches[0]).toMatchObject({ slug: null, level: 0, path: [] });
    expect(out.matches[0]!.heading).toMatch(/^\(trecho \d+\)$/);
    expect(out.text).toContain("O segredo zebra fica aqui.");
  });
});

describe("renderResults / searchDocument", () => {
  it("inclui menos trechos quando não cabem em max_chars e avisa", () => {
    const md = Array.from({ length: 5 }, (_, i) => `## Item ${i}\n\nalfa ${"texto ".repeat(40)}\n`).join("\n");
    const full = searchDocument(md, parseHeadings(md), { query: "alfa", maxResults: 5, maxChars: 50_000, base: 0, prefix: "" });
    expect(full.matches).toHaveLength(5);
    expect(full.notice).toBeUndefined();
    const small = searchDocument(md, parseHeadings(md), { query: "alfa", maxResults: 5, maxChars: 600, base: 0, prefix: "" });
    expect(small.text.length).toBeLessThanOrEqual(600);
    expect(small.matches.length).toBeGreaterThan(0);
    expect(small.matches.length).toBeLessThan(5);
    expect(small.notice).toContain(`exibidos ${small.matches.length} de 5 resultados`);
  });

  it("primeiro trecho maior que max_chars é cortado numa linha, fechando a cerca de código", () => {
    const md = "## Código\n\nalfa\n\n```py\n" + "x = 1\n".repeat(200) + "```\n";
    const hs = parseHeadings(md);
    const ranked = rankChunks(md, splitChunks(md, hs), "alfa");
    const out = renderResults(md, ranked, 0, "", 300);
    expect(out.firstTruncated).toBe(true);
    expect(out.text.length).toBeLessThanOrEqual(300);
    expect(out.text.trimEnd().endsWith("```")).toBe(true);
    const s = searchDocument(md, hs, { query: "alfa", maxResults: 3, maxChars: 300, base: 0, prefix: "" });
    expect(s.notice).toContain('section="codigo"');
  });

  it("sem resultado: mensagem com os primeiros headings e aviso sugerindo outline", () => {
    const out = searchDocument(DOC, parseHeadings(DOC), { query: "kubernetes", maxResults: 3, maxChars: 50_000, base: 0, prefix: "" });
    expect(out.matches).toEqual([]);
    expect(out.text).toContain("Nenhum trecho corresponde à busca.");
    expect(out.text).toContain("slug: `instalacao`");
    expect(out.notice).toContain('mode="outline"');
  });
});

// ----------------------------------------------------------- pipeline (fetch injetado)

function fakeFetch(markdown: string): typeof fetch {
  return (async () =>
    new Response(markdown, { status: 200, headers: { "content-type": "text/markdown; charset=utf-8" } })) as typeof fetch;
}

function input(over: Partial<ToolInput> = {}): ToolInput {
  return {
    url: "https://exemplo.com/guia.md",
    mode: "article",
    max_chars: 50_000,
    start_index: 0,
    include_links: false,
    return_content: true,
    ...over,
  };
}

const run = (over: Partial<ToolInput> = {}, md = DOC) => runPipeline(input(over), { fetchImpl: fakeFetch(md) });

describe("runPipeline: query", () => {
  it("devolve os melhores trechos, com caminho de headings, e matches com offsets do documento completo", async () => {
    const r = await run({ query: "instalação npm" });
    expect(r.text.startsWith("---\nurl: https://exemplo.com/guia.md\n")).toBe(true);
    expect(r.text).toContain("[Resultado 1 de 3: Instalação > npm — offset");
    expect(r.text).not.toContain("WEB2MD_OUTPUT_DIR");
    expect(r.matches!.map((m) => m.slug)).toEqual(["npm", "instalacao", "yarn"]);
    for (const m of r.matches!) {
      const slice = r.document.slice(m.start, m.end);
      expect(slice.startsWith("#")).toBe(true);
      expect(m.chars).toBe(m.end - m.start);
      expect(r.text).toContain(slice.trimEnd());
    }
    expect(r.matches![0]).toMatchObject({ heading: "npm", level: 3, path: ["Instalação", "npm"] });
    expect(r.total_chars).toBe(r.document.length);
    expect(r.next_start_index).toBeNull();
    expect(r.document).toContain("WEB2MD_OUTPUT_DIR"); // o documento completo (o que é salvo) não muda
    expect(r.search_notice).toBeUndefined();
  });

  it("max_results limita os trechos", async () => {
    const r = await run({ query: "instalação npm", max_results: 1 });
    expect(r.matches!.map((m) => m.slug)).toEqual(["npm"]);
    expect(r.text).toContain("[Resultado 1 de 1:");
  });

  it("respeita max_chars", async () => {
    const md = "# Doc\n\n" + Array.from({ length: 6 }, (_, i) => `## Parte ${i}\n\nbeta ${"palavra ".repeat(60)}\n`).join("\n");
    const r = await run({ query: "beta", max_results: 6, max_chars: 1500 }, md);
    expect(r.text.length).toBeLessThanOrEqual(1500);
    expect(r.matches!.length).toBeGreaterThan(0);
    expect(r.matches!.length).toBeLessThan(6);
    expect(r.search_notice).toContain("por causa de max_chars");
  });

  it("nenhum resultado não é erro: mensagem e aviso", async () => {
    const r = await run({ query: "kubernetes" });
    expect(r.matches).toEqual([]);
    expect(r.text).toContain("Nenhum trecho corresponde à busca.");
    expect(r.search_notice).toContain('mode="outline"');
  });

  it("com section, a busca fica restrita à seção", async () => {
    const r = await run({ query: "web2md pasta", section: "instalacao" });
    expect(r.section!.slug).toBe("instalacao");
    expect(r.text).toContain("section_slug: instalacao");
    expect(r.matches!.map((m) => m.slug).sort()).toEqual(["npm", "yarn"]);
  });

  it("o fragmento da URL não restringe a busca", async () => {
    const r = await run({ url: "https://exemplo.com/guia.md#instalacao", fragment: "instalacao", query: "pasta" });
    expect(r.section).toBeNull();
    expect(r.matches![0]!.slug).toBe("configuracao");
  });

  it("combinações inválidas: outline e start_index > 0", async () => {
    await expect(run({ query: "npm", mode: "outline" })).rejects.toThrow(/mode="outline"/);
    await expect(run({ query: "npm", start_index: 10 })).rejects.toBeInstanceOf(Web2mdError);
  });
});

describe("InputSchema: query/max_results", () => {
  const url = "https://exemplo.com/";
  it("padrões e limites", () => {
    expect(InputSchema.parse({ url, query: "  npm  " })).toMatchObject({ query: "npm", max_results: 3 });
    expect(InputSchema.safeParse({ url, query: "" }).success).toBe(false);
    expect(InputSchema.safeParse({ url, query: "   " }).success).toBe(false);
    expect(InputSchema.safeParse({ url, query: "x".repeat(501) }).success).toBe(false);
    expect(InputSchema.safeParse({ url, query: "a", max_results: 0 }).success).toBe(false);
    expect(InputSchema.safeParse({ url, query: "a", max_results: 11 }).success).toBe(false);
    expect(InputSchema.safeParse({ url, query: "a", max_results: 10 }).success).toBe(true);
  });

  it("query com outline ou start_index > 0 é erro de validação com mensagem clara, antes de qualquer requisição", async () => {
    let fetched = false;
    const spy = (async () => {
      fetched = true;
      return new Response("# x\n", { status: 200, headers: { "content-type": "text/markdown" } });
    }) as typeof fetch;
    const o = runPipeline(input({ query: "a", mode: "outline" }), { fetchImpl: spy });
    await expect(o).rejects.toThrow('query não pode ser usada com mode="outline"');
    await expect(o).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(runPipeline(input({ query: "a", start_index: 5 }), { fetchImpl: spy })).rejects.toThrow("start_index > 0");
    expect(fetched).toBe(false);
    // o schema continua sem refine: .omit()/.pick() seguem disponíveis para outros schemas derivados
    expect(() => InputSchema.omit({ query: true })).not.toThrow();
  });
});
