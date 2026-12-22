import { describe, expect, it } from "vitest";
import { Web2mdError } from "../src/errors.js";
import { runPipeline } from "../src/pipeline.js";
import { InputSchema } from "../src/schemas/input.js";
import { BatchInputSchema } from "../src/schemas/batch-input.js";
import { fetchPage, markdownVariants } from "../src/stages/fetch.js";
import type { ToolInput } from "../src/types.js";

const HTML =
  "<!doctype html><html><head><title>Página HTML</title></head><body><main><h1>Página HTML</h1><p>" +
  "Conteúdo convertido a partir do HTML com texto suficiente para não ser considerado vazio. ".repeat(4) +
  "</p></main></body></html>";
const MD = "# Página nativa\n\nConteúdo em Markdown publicado pelo site.\n";

type Handler = (url: string) => Response;

function recorder(handler: Handler) {
  const calls: Array<{ url: string; accept: string }> = [];
  const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(u), accept: headers.Accept ?? "" });
    return handler(String(u));
  }) as typeof fetch;
  return { calls, urls: () => calls.map((c) => c.url), fetchImpl };
}

const res = (body: string, type: string | null, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { ...(type ? { "content-type": type } : {}), ...headers } });
const md = (type = "text/markdown; charset=utf-8") => res(MD, type);
const html = () => res(HTML, "text/html; charset=utf-8");
const noSleep = { sleep: async () => undefined, random: () => 0 };

async function expectCode(p: Promise<unknown>, code: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(Web2mdError);
  expect((err as Web2mdError).code).toBe(code);
  return err as Web2mdError;
}

describe("markdownVariants", () => {
  const v = (u: string) => markdownVariants(new URL(u)).map((x) => x.href);
  it("anexa .md, trata barra final, preserva query e descarta fragmento", () => {
    expect(v("https://ex.com/a/b")).toEqual(["https://ex.com/a/b.md"]);
    expect(v("https://ex.com/a/b/")).toEqual(["https://ex.com/a/b/index.md", "https://ex.com/a/b.md"]);
    expect(v("https://ex.com/a/b?x=1#sec")).toEqual(["https://ex.com/a/b.md?x=1"]);
    expect(v("https://ex.com/")).toEqual(["https://ex.com/index.md"]);
  });
  it("URL que já termina em .md não tem variante", () => {
    expect(v("https://ex.com/a/b.md")).toEqual([]);
    expect(v("https://ex.com/a/B.MD?x=1")).toEqual([]);
  });
});

describe("fetchPage com preferMarkdown", () => {
  it("padrão (sem preferMarkdown) não tenta variante", async () => {
    const r = recorder(html);
    await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl });
    expect(r.urls()).toEqual(["https://ex.com/docs/x"]);
  });

  it("variante aceita (text/markdown) devolve Markdown nativo e a URL pedida", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? md() : html()));
    const out = await fetchPage("https://ex.com/docs/x#topo", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(r.urls()).toEqual(["https://ex.com/docs/x.md"]);
    expect(r.calls[0]!.accept).not.toContain("text/html");
    expect(out.kind).toBe("native-markdown");
    expect(out.finalUrl).toBe("https://ex.com/docs/x.md");
    expect(out.requestedUrl).toBe("https://ex.com/docs/x");
  });

  it("aceita text/x-markdown e text/plain que parece Markdown", async () => {
    for (const type of ["text/x-markdown", "text/plain; charset=utf-8"]) {
      const r = recorder((u) => (u.endsWith(".md") ? md(type) : html()));
      const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
      expect(out.kind).toBe("native-markdown");
    }
  });

  it("variante 404 cai para o HTML da URL original", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res("nf", "text/html", 404) : html()));
    const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(r.urls()).toEqual(["https://ex.com/docs/x.md", "https://ex.com/docs/x"]);
    expect(out.kind).toBe("html");
    expect(out.requestedUrl).toBeUndefined();
  });

  it("barra final: tenta index.md, depois .md, depois a original", async () => {
    const r = recorder((u) => (u.endsWith("/b.md") ? md() : res("nf", null, 404)));
    const out = await fetchPage("https://ex.com/a/b/", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(r.urls()).toEqual(["https://ex.com/a/b/index.md", "https://ex.com/a/b.md"]);
    expect(out.finalUrl).toBe("https://ex.com/a/b.md");
    const r2 = recorder((u) => (u.endsWith(".md") ? res("nf", null, 404) : html()));
    await fetchPage("https://ex.com/a/b/", { fetchImpl: r2.fetchImpl, preferMarkdown: true });
    expect(r2.urls()).toEqual(["https://ex.com/a/b/index.md", "https://ex.com/a/b.md", "https://ex.com/a/b/"]);
  });

  it("variante text/html é recusada e cai para a original", async () => {
    const r = recorder(html);
    const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(r.urls()).toEqual(["https://ex.com/docs/x.md", "https://ex.com/docs/x"]);
    expect(out.kind).toBe("html");
  });

  it("variante text/plain com corpo HTML (soft 404) é recusada", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res(HTML, "text/plain") : html()));
    const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(out.kind).toBe("html");
    expect(r.urls()).toHaveLength(2);
  });

  it("variante text/plain sem sinal de Markdown (\"Not Found\" com 200) cai para a original", async () => {
    for (const body of ["Not Found", "OK", "erro: recurso inexistente"]) {
      const r = recorder((u) => (u.endsWith(".md") ? res(body, "text/plain") : html()));
      const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
      expect(out.kind).toBe("html");
      expect(r.urls()).toEqual(["https://ex.com/docs/x.md", "https://ex.com/docs/x"]);
    }
  });

  it("text/markdown é aceito mesmo sem sinal de Markdown (o servidor declarou o tipo)", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res("só texto", "text/markdown") : html()));
    const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(out.kind).toBe("native-markdown");
  });

  it("variante sem content-type é recusada", async () => {
    // Corpo binário: o Response não inventa content-type (com string ele assume text/plain).
    const r = recorder((u) => (u.endsWith(".md") ? new Response(new TextEncoder().encode(MD)) : html()));
    const out = await fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(out.kind).toBe("html");
  });

  it("503 esgotado na variante não cai para a original", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res("x", "text/plain", 503) : html()));
    await expectCode(fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true, ...noSleep }), "HTTP_ERROR");
    expect(r.urls().every((u) => u.endsWith(".md"))).toBe(true);
    expect(r.urls()).toHaveLength(3); // 1 + 2 retentativas
  });

  it("429 esgotado na variante não cai para a original", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res("x", "text/plain", 429) : html()));
    await expectCode(fetchPage("https://ex.com/docs/x", { fetchImpl: r.fetchImpl, preferMarkdown: true, ...noSleep }), "HTTP_ERROR");
    expect(r.urls().some((u) => !u.endsWith(".md"))).toBe(false);
  });

  it("política de rede vale para a variante (redirect para host bloqueado não cai para a original)", async () => {
    const r = recorder((u) =>
      u.endsWith(".md") ? res("", null, 302, { location: "https://interno.corp/x.md" }) : html(),
    );
    const err = await expectCode(
      fetchPage("https://ex.com/docs/x", {
        fetchImpl: r.fetchImpl,
        preferMarkdown: true,
        env: { WEB2MD_BLOCKED_HOSTS: "interno.corp" },
      }),
      "NETWORK_ERROR",
    );
    expect(err.message).toContain("política de rede");
    expect(r.urls()).toEqual(["https://ex.com/docs/x.md"]);
  });

  it("text/plain continua recusado na busca normal", async () => {
    const r = recorder(() => res(MD, "text/plain"));
    await expectCode(fetchPage("https://ex.com/notas.txt", { fetchImpl: r.fetchImpl }), "UNSUPPORTED_CONTENT_TYPE");
    const r2 = recorder(() => res(MD, "text/plain"));
    // Com prefer_markdown, a URL original (fallback) continua recusando text/plain.
    await expectCode(fetchPage("https://ex.com/notas.md", { fetchImpl: r2.fetchImpl, preferMarkdown: true }), "UNSUPPORTED_CONTENT_TYPE");
  });

  it("URL que já termina em .md é buscada uma vez, sem variante", async () => {
    const r = recorder(() => md());
    await fetchPage("https://ex.com/a.md", { fetchImpl: r.fetchImpl, preferMarkdown: true });
    expect(r.urls()).toEqual(["https://ex.com/a.md"]);
  });
});

describe("runPipeline com prefer_markdown", () => {
  const input = (over: Partial<ToolInput> = {}): ToolInput => ({
    url: "https://ex.com/docs/x",
    mode: "article",
    max_chars: 50_000,
    start_index: 0,
    include_links: false,
    return_content: true,
    ...over,
  });

  it("frontmatter registra source native-markdown, url da variante e requested_url", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? md() : html()));
    const page = await runPipeline(input({ prefer_markdown: true }), { fetchImpl: r.fetchImpl });
    expect(page.source).toBe("native-markdown");
    expect(page.url).toBe("https://ex.com/docs/x.md");
    expect(page.document).toMatch(/^---\nurl: https:\/\/ex\.com\/docs\/x\.md\nrequested_url: https:\/\/ex\.com\/docs\/x\n/);
    expect(page.document).toContain("source: native-markdown");
  });

  it("sem prefer_markdown o comportamento é o atual (sem requested_url)", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? md() : html()));
    const page = await runPipeline(input(), { fetchImpl: r.fetchImpl });
    expect(r.urls()).toEqual(["https://ex.com/docs/x"]);
    expect(page.source).toBe("html");
    expect(page.document).not.toContain("requested_url");
  });

  it("fallback para HTML não registra requested_url", async () => {
    const r = recorder((u) => (u.endsWith(".md") ? res("nf", null, 404) : html()));
    const page = await runPipeline(input({ prefer_markdown: true }), { fetchImpl: r.fetchImpl });
    expect(page.source).toBe("html");
    expect(page.document).not.toContain("requested_url");
  });
});

describe("schemas", () => {
  it("prefer_markdown é opcional, padrão false, na tool única e no lote", () => {
    expect(InputSchema.parse({ url: "https://ex.com/" }).prefer_markdown).toBe(false);
    expect(InputSchema.parse({ url: "https://ex.com/", prefer_markdown: true }).prefer_markdown).toBe(true);
    expect(BatchInputSchema.parse({ urls: ["https://ex.com/"] }).prefer_markdown).toBe(false);
    expect(() => InputSchema.parse({ url: "https://ex.com/", prefer_markdown: "sim" })).toThrow();
  });
});
