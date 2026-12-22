import { describe, expect, it } from "vitest";
import { Web2mdError } from "../src/errors.js";
import { fetchLlmsTxt, llmsTxtCandidates, looksLikeLlmsTxt, parseLlmsTxt } from "../src/llms-txt.js";
import { SiteIndexInputSchema } from "../src/schemas/site-index-input.js";
import { handleSiteIndex } from "../src/site-index.js";

const LLMS = `# Exemplo Docs

> Documentação do Exemplo: SDK, API e guias.

Detalhes opcionais sobre o projeto.

## Guias

- [Começando](https://ex.com/docs/start.md): Instale e rode o primeiro exemplo
- [Autenticação](/docs/auth.md) - Tokens e escopos
- [Sem descrição](docs/plain.md)

## API

- [Referência](https://ex.com/docs/api.md "título"): Todos os endpoints
- [Perigoso](javascript:alert(1)): não entra
- [Email](mailto:a@b.c)

\`\`\`md
## Não é seção
- [Dentro do bloco](https://ex.com/nao.md)
\`\`\`

## Optional

- [Changelog](https://ex.com/changelog.md)
`;

type Handler = (url: string) => Response;
function recorder(handler: Handler) {
  const calls: string[] = [];
  const fetchImpl = (async (u: string | URL) => {
    calls.push(String(u));
    return handler(String(u));
  }) as typeof fetch;
  return { calls, fetchImpl };
}
const res = (body: string, type: string | null, status = 200) =>
  new Response(body, { status, headers: type ? { "content-type": type } : {} });
const noSleep = { sleep: async () => undefined, random: () => 0 };

describe("parseLlmsTxt", () => {
  it("extrai título, resumo, seções e links absolutos", () => {
    const p = parseLlmsTxt(LLMS, "https://ex.com/llms.txt");
    expect(p.title).toBe("Exemplo Docs");
    expect(p.summary).toBe("Documentação do Exemplo: SDK, API e guias.");
    expect(p.sections.map((s) => s.name)).toEqual(["Guias", "API", "Optional"]);
    expect(p.sections[0]!.links).toEqual([
      { title: "Começando", url: "https://ex.com/docs/start.md", description: "Instale e rode o primeiro exemplo" },
      { title: "Autenticação", url: "https://ex.com/docs/auth.md", description: "Tokens e escopos" },
      { title: "Sem descrição", url: "https://ex.com/docs/plain.md", description: null },
    ]);
    // Só http(s); javascript:/mailto: descartados; conteúdo de bloco de código ignorado.
    expect(p.sections[1]!.links).toEqual([
      { title: "Referência", url: "https://ex.com/docs/api.md", description: "Todos os endpoints" },
    ]);
    expect(p.total_links).toBe(5);
    expect(p.links_truncated).toBe(false);
  });

  it("resolve relativos contra a base (subcaminho)", () => {
    const p = parseLlmsTxt("# T\n\n- [a](a.md)\n- [b](../b.md)\n", "https://ex.com/docs/llms.txt");
    expect(p.sections[0]!.name).toBe("");
    expect(p.sections[0]!.links.map((l) => l.url)).toEqual(["https://ex.com/docs/a.md", "https://ex.com/b.md"]);
  });

  it("limita a quantidade de links e avisa", () => {
    const text = "# T\n\n## S\n\n" + Array.from({ length: 12 }, (_, i) => `- [p${i}](/p${i})`).join("\n");
    const p = parseLlmsTxt(text, "https://ex.com/", { maxLinks: 5 });
    expect(p.sections[0]!.links).toHaveLength(5);
    expect(p.total_links).toBe(12);
    expect(p.links_truncated).toBe(true);
  });

  it("campos saem em linha única, sem controles nem invisíveis", () => {
    const p = parseLlmsTxt("# Tí\u200btulo ##\n\n> linha 1\n> linha 2\n\n- [a\u0007b](https://ex.com/): d\u202ee\n", "https://ex.com/");
    expect(p.title).toBe("Título");
    expect(p.summary).toBe("linha 1 linha 2");
    expect(p.sections[0]!.links[0]).toEqual({ title: "a b", url: "https://ex.com/", description: "de" });
  });

  it("texto sem H1 nem links devolve estrutura vazia", () => {
    expect(parseLlmsTxt("nada aqui", "https://ex.com/")).toEqual({
      title: null,
      summary: null,
      sections: [],
      total_links: 0,
      links_truncated: false,
    });
  });

  it("linha patológica não trava (sem retrocesso quadrático)", () => {
    const line = "# " + " ".repeat(200_000) + "x" + " ".repeat(200_000) + "#y";
    const t0 = performance.now();
    parseLlmsTxt(`${line}\n## ${" ".repeat(200_000)}z\n- [${"a".repeat(100_000)}](${" ".repeat(100_000)}`, "https://ex.com/");
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});

describe("looksLikeLlmsTxt e candidatos", () => {
  it("exige H1 em llms.txt e recusa HTML", () => {
    expect(looksLikeLlmsTxt("\n  # Docs\n")).toBe(true);
    expect(looksLikeLlmsTxt("\ufeff# Docs")).toBe(true);
    expect(looksLikeLlmsTxt("Docs sem título")).toBe(false);
    expect(looksLikeLlmsTxt("## Seção")).toBe(false);
    expect(looksLikeLlmsTxt("<!DOCTYPE html><html>")).toBe(false);
    expect(looksLikeLlmsTxt("<!DOCTYPE html>", true)).toBe(false);
    expect(looksLikeLlmsTxt("Conteúdo completo sem H1", true)).toBe(true);
    expect(looksLikeLlmsTxt("   ", true)).toBe(false);
  });

  it("no máximo 2 candidatos: subcaminho de docs e raiz", () => {
    expect(llmsTxtCandidates("https://ex.com/docs/x")).toEqual(["https://ex.com/docs/llms.txt", "https://ex.com/llms.txt"]);
    expect(llmsTxtCandidates("https://ex.com/docs/a/b?q=1#f")).toEqual(["https://ex.com/docs/llms.txt", "https://ex.com/llms.txt"]);
    expect(llmsTxtCandidates("https://ex.com/docs/")).toEqual(["https://ex.com/docs/llms.txt", "https://ex.com/llms.txt"]);
    expect(llmsTxtCandidates("https://ex.com/pagina")).toEqual(["https://ex.com/llms.txt"]);
    expect(llmsTxtCandidates("https://ex.com/")).toEqual(["https://ex.com/llms.txt"]);
    expect(llmsTxtCandidates("https://ex.com:8443/docs/x", true)).toEqual([
      "https://ex.com:8443/docs/llms-full.txt",
      "https://ex.com:8443/llms-full.txt",
    ]);
  });
});

describe("fetchLlmsTxt", () => {
  it("aceita text/plain só nesta busca e usa o primeiro candidato existente", async () => {
    const r = recorder((u) => (u === "https://ex.com/llms.txt" ? res(LLMS, "text/plain; charset=utf-8") : res("nf", "text/html", 404)));
    const out = await fetchLlmsTxt("https://ex.com/docs/x", false, { fetchImpl: r.fetchImpl });
    expect(r.calls).toEqual(["https://ex.com/docs/llms.txt", "https://ex.com/llms.txt"]);
    expect(out.source_url).toBe("https://ex.com/llms.txt");
    expect(out.text).toBe(LLMS);
  });

  it("soft 404 (HTML com 200) conta como ausente", async () => {
    const soft = "<!doctype html><html><body>Página não encontrada</body></html>";
    for (const type of ["text/html", "text/plain", "text/markdown"]) {
      const r = recorder(() => res(soft, type));
      await expect(fetchLlmsTxt("https://ex.com/", false, { fetchImpl: r.fetchImpl })).rejects.toMatchObject({
        code: "LLMS_TXT_NOT_FOUND",
      });
    }
  });

  it("corpo fora do formato (sem H1) conta como ausente", async () => {
    const r = recorder(() => res("User-agent: *\nDisallow: /", "text/plain"));
    await expect(fetchLlmsTxt("https://ex.com/", false, { fetchImpl: r.fetchImpl })).rejects.toMatchObject({
      code: "LLMS_TXT_NOT_FOUND",
    });
  });

  it("ausência: erro claro listando os candidatos", async () => {
    const r = recorder(() => res("nf", null, 404));
    const err = (await fetchLlmsTxt("https://ex.com/docs/x", false, { fetchImpl: r.fetchImpl }).catch((e) => e)) as Web2mdError;
    expect(err).toBeInstanceOf(Web2mdError);
    expect(err.code).toBe("LLMS_TXT_NOT_FOUND");
    expect(err.message).toContain("does not publish llms.txt");
    expect(err.message).toContain("https://ex.com/docs/llms.txt");
    expect(err.message).toContain("web2md_fetch_markdown");
  });

  it("503 esgotado não vira ausência nem passa ao próximo candidato", async () => {
    const r = recorder(() => res("x", "text/plain", 503));
    await expect(fetchLlmsTxt("https://ex.com/docs/x", false, { fetchImpl: r.fetchImpl, ...noSleep })).rejects.toMatchObject({
      code: "HTTP_ERROR",
    });
    expect(new Set(r.calls)).toEqual(new Set(["https://ex.com/docs/llms.txt"]));
  });

  it("política de rede vale (host bloqueado)", async () => {
    const r = recorder(() => res(LLMS, "text/plain"));
    await expect(
      fetchLlmsTxt("https://ex.com/", false, { fetchImpl: r.fetchImpl, env: { WEB2MD_BLOCKED_HOSTS: "ex.com" } }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });
    expect(r.calls).toEqual([]);
  });

  it("full=true busca llms-full.txt", async () => {
    const r = recorder(() => res("Conteúdo completo", "text/markdown"));
    const out = await fetchLlmsTxt("https://ex.com/", true, { fetchImpl: r.fetchImpl });
    expect(r.calls).toEqual(["https://ex.com/llms-full.txt"]);
    expect(out.text).toBe("Conteúdo completo");
  });
});

describe("handleSiteIndex", () => {
  const input = (over: Record<string, unknown> = {}) => SiteIndexInputSchema.parse({ url: "https://ex.com/docs/x", ...over });
  const saved: string[] = [];
  const save = async (doc: string) => {
    saved.push(doc);
    return "/tmp/web2md-test/ex.com_llms.txt.md";
  };

  it("devolve o texto no envelope e o parse no structuredContent", async () => {
    const r = recorder((u) => (u.endsWith("/docs/llms.txt") ? res(LLMS, "text/markdown") : res("nf", null, 404)));
    const out = await handleSiteIndex(input(), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    expect(out.isError).toBeUndefined();
    const text = (out.content[0] as { text: string }).text;
    expect(text).toMatch(/^Content extracted from an external web page/);
    expect(text).toContain('<<<WEB2MD_UNTRUSTED_CONTENT id=');
    expect(text).toContain('source="https://ex.com/docs/llms.txt"');
    expect(text).toContain("url: https://ex.com/docs/llms.txt");
    expect(text).toContain("## Guias");
    const sc = out.structuredContent as any;
    expect(sc.source_url).toBe("https://ex.com/docs/llms.txt");
    expect(sc.title).toBe("Exemplo Docs");
    expect(sc.summary).toContain("SDK");
    expect(sc.sections[0].links[0].url).toBe("https://ex.com/docs/start.md");
    expect(sc.next_start_index).toBeNull();
    expect(sc.saved_path).toBe("/tmp/web2md-test/ex.com_llms.txt.md");
    expect(saved.at(-1)).toContain("<!-- web2md: content extracted from an external web page");
  });

  it("pagina com max_chars/start_index e põe o marcador fora do envelope", async () => {
    const r = recorder(() => res(LLMS, "text/plain"));
    const first = await handleSiteIndex(input({ max_chars: 200 }), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    const sc = first.structuredContent as any;
    expect(sc.next_start_index).toBeGreaterThan(0);
    const text = (first.content[0] as { text: string }).text;
    const close = text.indexOf("<<<END_WEB2MD_UNTRUSTED_CONTENT");
    expect(text.indexOf("[Content truncated:")).toBeGreaterThan(close);
    const second = await handleSiteIndex(input({ max_chars: 200, start_index: sc.next_start_index }), {
      fetchOpts: { fetchImpl: r.fetchImpl },
      save,
    });
    expect((second.structuredContent as any).total_chars).toBe(sc.total_chars);
    const beyond = await handleSiteIndex(input({ start_index: 10_000_000 }), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    expect(beyond.isError).toBe(true);
  });

  it("return_content=false devolve só metadados", async () => {
    const r = recorder(() => res(LLMS, "text/plain"));
    const out = await handleSiteIndex(input({ return_content: false }), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    const text = (out.content[0] as { text: string }).text;
    expect(text).not.toContain("WEB2MD_UNTRUSTED_CONTENT");
    expect(text).toContain("saved: /tmp/web2md-test/ex.com_llms.txt.md");
    expect((out.structuredContent as any).sections).toHaveLength(3);
  });

  it("avisa fora do envelope quando a lista de links é cortada", async () => {
    const big = "# T\n\n## S\n\n" + Array.from({ length: 520 }, (_, i) => `- [p${i}](/p${i})`).join("\n") + "\n";
    const r = recorder(() => res(big, "text/plain"));
    const out = await handleSiteIndex(input(), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    const sc = out.structuredContent as any;
    expect(sc.links_truncated).toBe(true);
    expect(sc.total_links).toBe(520);
    expect(sc.sections[0].links).toHaveLength(500);
    const text = (out.content[0] as { text: string }).text;
    expect(text.indexOf("[Index truncated:")).toBeGreaterThan(text.indexOf("<<<END_WEB2MD_UNTRUSTED_CONTENT"));
  });

  it("ausência vira isError com a mensagem clara", async () => {
    const r = recorder(() => res("nf", null, 404));
    const out = await handleSiteIndex(input(), { fetchOpts: { fetchImpl: r.fetchImpl }, save });
    expect(out.isError).toBe(true);
    expect((out.content[0] as { text: string }).text).toContain("does not publish llms.txt");
  });

  it("schema é estrito e tem os padrões esperados", () => {
    expect(input()).toEqual({ url: "https://ex.com/docs/x", full: false, max_chars: 50_000, start_index: 0, return_content: true });
    expect(() => SiteIndexInputSchema.parse({ url: "https://ex.com/", extra: 1 })).toThrow();
    expect(() => SiteIndexInputSchema.parse({ url: "ftp://ex.com/" })).toThrow();
  });
});
