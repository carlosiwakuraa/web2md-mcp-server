import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { handleCrawl, type CrawlDeps } from "../src/crawl/crawl.js";
import { parseRobots } from "../src/crawl/robots.js";
import { parseSitemap } from "../src/crawl/sitemap.js";
import {
  compileExcludes,
  defaultPathPrefix,
  hasNonHtmlExtension,
  markdownLinkTargets,
  normalizeCrawlUrl,
} from "../src/crawl/urls.js";
import { Web2mdError } from "../src/errors.js";
import { CrawlInputSchema, type CrawlInput, type CrawlStructured } from "../src/schemas/crawl-input.js";
import { fetchPage, fetchTextResource } from "../src/stages/fetch.js";
import { BLOCKED_MESSAGE } from "../src/stages/netpolicy.js";

const tmp = mkdtempSync(path.join(tmpdir(), "web2md-crawl-test-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

const SECRET = "CONTEUDO-SECRETO-DA-PAGINA";
const ORIGIN = "https://site.test";

interface Route {
  status?: number;
  type?: string | null;
  body?: string;
  headers?: Record<string, string>;
}

function html(title: string, links: string[] = [], extra = ""): Route {
  const anchors = links.map((href, i) => `<li><a href="${href}">link ${i} ${title}</a></li>`).join("");
  return {
    type: "text/html; charset=utf-8",
    body: `<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${SECRET} ${title}: texto suficiente para a extração do conteúdo principal da página de teste.</p>${extra}<ul>${anchors}</ul></main></body></html>`,
  };
}

function xml(body: string): Route {
  return { type: "application/xml", body };
}

function urlset(paths: string[]): Route {
  return xml(
    `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths
      .map((p) => `<url><loc>${p.startsWith("http") ? p : ORIGIN + p}</loc></url>`)
      .join("")}</urlset>`,
  );
}

const NOT_FOUND: Route = { status: 404, type: "text/html", body: "nope" };

/** Site falso: mapa URL completa (ou caminho, na origem padrão) -> resposta. Registra as URLs pedidas. */
function site(routes: Record<string, Route>) {
  const requested: string[] = [];
  const times: number[] = [];
  const table = new Map(Object.entries(routes).map(([k, v]) => [k.startsWith("http") ? k : ORIGIN + k, v]));
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    requested.push(url);
    times.push(Date.now());
    const route = table.get(url) ?? NOT_FOUND;
    const headers: Record<string, string> = { ...(route.headers ?? {}) };
    if (route.type) headers["content-type"] = route.type;
    const status = route.status ?? 200;
    const nullBody = status === 204 || (status >= 300 && status < 400);
    return new Response(nullBody ? null : (route.body ?? ""), { status, headers });
  }) as typeof fetch;
  return { fetchImpl, requested, times };
}

function input(over: Partial<CrawlInput> & { url: string }): CrawlInput {
  return CrawlInputSchema.parse(over);
}

async function crawl(over: Partial<CrawlInput> & { url: string }, routes: Record<string, Route>, deps: CrawlDeps = {}) {
  const s = site(routes);
  const outputDir = mkdtempSync(path.join(tmp, "out-"));
  const result = await handleCrawl(input(over), {
    fetchImpl: s.fetchImpl,
    env: {},
    outputDir,
    delayMs: 0,
    ...deps,
  });
  const structured = result.structuredContent as CrawlStructured;
  const text = (result.content[0] as { text: string }).text;
  return { result, structured, text, requested: s.requested, times: s.times, outputDir };
}

const paths = (s: CrawlStructured) => s.files.map((f) => new URL(f.url).pathname);

// ---------------------------------------------------------------------------- unidades

describe("robots.txt", () => {
  it("aplica Allow/Disallow do grupo *, com o padrão mais longo vencendo e empate para Allow", () => {
    const r = parseRobots("User-agent: *\nDisallow: /docs/private\nAllow: /docs/private/ok\nDisallow: /*.php$\n");
    expect(r.isAllowed(new URL("https://x/docs/a"))).toBe(true);
    expect(r.isAllowed(new URL("https://x/docs/private/x"))).toBe(false);
    expect(r.isAllowed(new URL("https://x/docs/private/ok/1"))).toBe(true);
    expect(r.isAllowed(new URL("https://x/a/index.php"))).toBe(false);
    expect(r.isAllowed(new URL("https://x/a/index.php?x=1"))).toBe(true);
    expect(r.isAllowed(new URL("https://x/robots.txt"))).toBe(true);
  });

  it("prefere o grupo do user-agent do servidor ao grupo *", () => {
    const text = "User-agent: *\nDisallow: /\n\nUser-agent: Web2MD\nDisallow: /secreto\nCrawl-delay: 2\nSitemap: https://x/s.xml";
    const r = parseRobots(text);
    expect(r.isAllowed(new URL("https://x/docs"))).toBe(true);
    expect(r.isAllowed(new URL("https://x/secreto/a"))).toBe(false);
    expect(r.crawlDelaySec).toBe(2);
    expect(r.sitemaps).toEqual(["https://x/s.xml"]);
  });

  it("Disallow vazio e grupos de vários user-agents", () => {
    const r = parseRobots("User-agent: foo\nUser-agent: *\nDisallow:\n# comentário\n");
    expect(r.isAllowed(new URL("https://x/qualquer"))).toBe(true);
  });
});

describe("robots.txt sem ReDoS", () => {
  it("padrão com muitos * contra URL longa termina rápido e casa corretamente", () => {
    const evil = "/" + "*a".repeat(30) + "*!";
    const rules = parseRobots(`User-agent: *\nDisallow: ${evil}\nDisallow: /x*y$\nAllow: /p*q`);
    const long = new URL(`${ORIGIN}/${"a".repeat(2000)}`);
    const t0 = Date.now();
    expect(rules.isAllowed(long)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(rules.isAllowed(new URL(`${ORIGIN}/${"a".repeat(40)}!`))).toBe(false);
    expect(rules.isAllowed(new URL(`${ORIGIN}/x123y`))).toBe(false);
    expect(rules.isAllowed(new URL(`${ORIGIN}/x123yz`))).toBe(true);
    expect(rules.isAllowed(new URL(`${ORIGIN}/p1q2`))).toBe(true);
  });
});

describe("sitemap XML", () => {
  it("lê urlset e sitemapindex, com CDATA, entidades predefinidas e sem <image:loc>", () => {
    const set = parseSitemap(
      `<?xml version="1.0"?><!-- c --><urlset><url><loc> https://x/a?b=1&amp;c=2 </loc><image:image><image:loc>https://x/i.png</image:loc></image:image></url><url><loc><![CDATA[https://x/b]]></loc></url></urlset>`,
      100,
    );
    expect(set).toEqual({ kind: "urlset", locs: ["https://x/a?b=1&c=2", "https://x/b"], truncated: false });
    const idx = parseSitemap(`<sm:sitemapindex xmlns:sm="x"><sm:sitemap><sm:loc>https://x/1.xml</sm:loc></sm:sitemap></sm:sitemapindex>`, 10);
    expect(idx.kind).toBe("index");
    expect(idx.locs).toEqual(["https://x/1.xml"]);
    expect(parseSitemap("<html><body>oi</body></html>", 10).kind).toBe("unknown");
  });

  it("XML malicioso: DTD e entidades declaradas nunca são expandidas (sem XXE nem billion laughs)", () => {
    const evil = `<?xml version="1.0"?>
<!DOCTYPE urlset [
  <!ENTITY xxe SYSTEM "file:///etc/passwd">
  <!ENTITY u "https://x/evil">
  <!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">
]>
<urlset><url><loc>&xxe;</loc></url><url><loc>&u;</loc></url><url><loc>https://x/&lol2;</loc></url><url><loc>https://x/ok&#47;1</loc></url></urlset>`;
    const parsed = parseSitemap(evil, 100);
    expect(parsed.kind).toBe("urlset");
    expect(parsed.locs).toEqual(["https://x/ok/1"]);
  });

  it("respeita o teto de URLs lidas", () => {
    const body = `<urlset>${Array.from({ length: 50 }, (_, i) => `<url><loc>https://x/${i}</loc></url>`).join("")}</urlset>`;
    const parsed = parseSitemap(body, 10);
    expect(parsed.locs).toHaveLength(10);
    expect(parsed.truncated).toBe(true);
  });

  it("<loc> sem fechamento não trava a varredura", () => {
    const parsed = parseSitemap(`<urlset>${"<loc>".repeat(20_000)}`, 10);
    expect(parsed.locs).toEqual([]);
  });
});

describe("URLs do crawl", () => {
  it("normaliza, filtra extensões e calcula o prefixo padrão", () => {
    expect(normalizeCrawlUrl("../b#x", "https://x/docs/a/c")?.href).toBe("https://x/docs/b");
    expect(normalizeCrawlUrl("mailto:a@b.c")).toBeNull();
    expect(normalizeCrawlUrl("https://u:p@x/a")).toBeNull();
    expect(hasNonHtmlExtension("/img/logo.PNG")).toBe(true);
    expect(hasNonHtmlExtension("/dl/pacote.zip")).toBe(true);
    expect(hasNonHtmlExtension("/docs/v1.2/intro")).toBe(false);
    expect(hasNonHtmlExtension("/docs/page.html")).toBe(false);
    expect(defaultPathPrefix(new URL("https://x/docs/guide/intro"))).toBe("/docs/guide/");
    expect(defaultPathPrefix(new URL("https://x/docs/"))).toBe("/docs/");
    expect(defaultPathPrefix(new URL("https://x"))).toBe("/");
  });

  it("exclude: substring e glob de caminho", () => {
    const ex = compileExcludes(["changelog", "/docs/api/**", "/docs/*/old", "/v?/x"]);
    const t = (p: string) => ex(new URL(`https://x${p}`));
    expect(t("/docs/changelog/1")).toBe(true);
    expect(t("/docs/api/a/b")).toBe(true);
    expect(t("/docs/guia/old")).toBe(true);
    expect(t("/docs/a/b/old")).toBe(false);
    expect(t("/v2/x")).toBe(true);
    expect(t("/docs/guia")).toBe(false);
  });

  it("glob patológico não explode (programação dinâmica)", () => {
    const ex = compileExcludes(["*a*a*a*a*a*a*a*a*a*a*b"]);
    const start = Date.now();
    expect(ex(new URL(`https://x/${"a".repeat(2000)}`))).toBe(false);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("extrai links de Markdown nativo", () => {
    expect(markdownLinkTargets("[a](./b) [c](https://y/z \"t\") <https://x/auto> [m](mailto:a@b)", "https://x/docs/")).toEqual([
      "https://x/docs/b",
      "https://y/z",
      "https://x/auto",
    ]);
  });
});

describe("fetchTextResource", () => {
  it("aceita XML/text só nessa chamada; fetchPage continua recusando", async () => {
    const s = site({ "/s.xml": urlset(["/a"]), "/robots.txt": { type: "text/plain", body: "User-agent: *" }, "/p": html("P") });
    await expect(fetchPage(`${ORIGIN}/s.xml`, { fetchImpl: s.fetchImpl, env: {} })).rejects.toMatchObject({
      code: "UNSUPPORTED_CONTENT_TYPE",
    });
    await expect(fetchPage(`${ORIGIN}/robots.txt`, { fetchImpl: s.fetchImpl, env: {} })).rejects.toBeInstanceOf(Web2mdError);
    const x = await fetchTextResource(`${ORIGIN}/s.xml`, "xml", { fetchImpl: s.fetchImpl, env: {} });
    expect(x.text).toContain("<urlset");
    const r = await fetchTextResource(`${ORIGIN}/robots.txt`, "robots", { fetchImpl: s.fetchImpl, env: {} });
    expect(r.text).toBe("User-agent: *");
    // Cada tipo só na sua chamada: HTML nunca é aceito como recurso de texto.
    await expect(fetchTextResource(`${ORIGIN}/p`, "xml", { fetchImpl: s.fetchImpl, env: {} })).rejects.toMatchObject({
      code: "UNSUPPORTED_CONTENT_TYPE",
    });
    await expect(fetchTextResource(`${ORIGIN}/robots.txt`, "xml", { fetchImpl: s.fetchImpl, env: {} })).rejects.toMatchObject({
      code: "UNSUPPORTED_CONTENT_TYPE",
    });
  });
});

// ---------------------------------------------------------------------------- crawl

describe("web2md_crawl", () => {
  it("sitemap simples: converte, salva e devolve só o manifesto", async () => {
    const { structured, text, result } = await crawl(
      { url: `${ORIGIN}/docs/` },
      {
        "/sitemap.xml": urlset(["/docs/a", "/docs/b", "/docs/c"]),
        "/docs/a": html("Pagina A"),
        "/docs/b": html("Pagina B"),
        "/docs/c": html("Pagina C"),
      },
    );
    expect(result.isError).toBeUndefined();
    expect(structured.source_used).toBe("sitemap");
    expect(structured.path_prefix).toBe("/docs/");
    expect(structured.discovered).toBe(3);
    expect(structured.converted).toBe(3);
    expect(paths(structured)).toEqual(["/docs/a", "/docs/b", "/docs/c"]);
    expect(structured.files.map((f) => f.title)).toEqual(["Pagina A", "Pagina B", "Pagina C"]);
    for (const f of structured.files) {
      expect(existsSync(f.saved_path)).toBe(true);
      expect(readFileSync(f.saved_path, "utf8")).toContain(SECRET);
      expect(f.chars).toBeGreaterThan(0);
    }
    expect(structured.truncated).toBe(false);
    // Nunca o conteúdo das páginas na resposta.
    expect(text).not.toContain(SECRET);
    expect(JSON.stringify(structured)).not.toContain(SECRET);
    expect(text).toContain("Crawl concluído: 3 página(s)");
  });

  it("sitemap index: lê Sitemap: do robots.txt, um nível de aninhamento e no máximo 5 filhos da mesma origem", async () => {
    const children = Array.from({ length: 7 }, (_, i) => `${ORIGIN}/sm-${i}.xml`);
    const routes: Record<string, Route> = {
      "/robots.txt": { type: "text/plain", body: `User-agent: *\nAllow: /\nSitemap: ${ORIGIN}/index.xml\nSitemap: https://outro.test/s.xml` },
      "/index.xml": xml(
        `<sitemapindex><sitemap><loc>https://outro.test/x.xml</loc></sitemap>${children.map((c) => `<sitemap><loc>${c}</loc></sitemap>`).join("")}</sitemapindex>`,
      ),
    };
    children.forEach((c, i) => {
      routes[c] = urlset([`/docs/p${i}`]);
      routes[`/docs/p${i}`] = html(`P${i}`);
    });
    const { structured, requested } = await crawl({ url: `${ORIGIN}/docs/` }, routes);
    expect(structured.source_used).toBe("sitemap");
    expect(paths(structured)).toEqual(["/docs/p0", "/docs/p1", "/docs/p2", "/docs/p3", "/docs/p4"]);
    expect(requested).not.toContain(`${ORIGIN}/sm-5.xml`);
    expect(requested.some((u) => u.includes("outro.test"))).toBe(false);
  });

  it("robots.txt: Disallow impede a busca e aparece em skipped", async () => {
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/` },
      {
        "/robots.txt": { type: "text/plain; charset=utf-8", body: "User-agent: *\nDisallow: /docs/private\nAllow: /docs/private/ok" },
        "/sitemap.xml": urlset(["/docs/a", "/docs/private/x", "/docs/private/ok"]),
        "/docs/a": html("A"),
        "/docs/private/x": html("X"),
        "/docs/private/ok": html("OK"),
      },
    );
    expect(paths(structured)).toEqual(["/docs/a", "/docs/private/ok"]);
    expect(structured.skipped).toEqual([{ url: `${ORIGIN}/docs/private/x`, reason: "robots" }]);
    expect(requested).not.toContain(`${ORIGIN}/docs/private/x`);
  });

  it("robots.txt com erro do servidor interrompe o crawl (RFC 9309)", async () => {
    const { structured, result, requested } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links" },
      { "/robots.txt": { status: 500, type: "text/plain", body: "x" }, "/docs/": html("Raiz") },
      { },
    );
    expect(result.isError).toBe(true);
    expect(structured.converted).toBe(0);
    expect(structured.failed[0]!.url).toBe(`${ORIGIN}/robots.txt`);
    expect(structured.failed[0]!.error).toContain("RFC 9309");
    expect(requested).not.toContain(`${ORIGIN}/docs/`);
  }, 20_000);

  it("robots.txt servido como HTML (SPA) conta como ausente", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 0 },
      { "/robots.txt": html("SPA"), "/docs/": html("Raiz") },
    );
    expect(structured.converted).toBe(1);
  });

  it("links: BFS por profundidade, normalização e deduplicação", async () => {
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 2 },
      {
        "/docs/": html("Raiz", ["a", "/docs/b#sec", "mailto:x@y.z", "/docs/logo.png", "/docs/a#outro", "b"]),
        "/docs/a": html("A", ["c", "/docs/"]),
        "/docs/b": html("B", ["/docs/a"]),
        "/docs/c": html("C", ["d"]),
        "/docs/d": html("D"),
      },
    );
    expect(structured.source_used).toBe("links");
    expect(paths(structured)).toEqual(["/docs/", "/docs/a", "/docs/b", "/docs/c"]);
    expect(requested).not.toContain(`${ORIGIN}/docs/d`);
    expect(requested).not.toContain(`${ORIGIN}/docs/logo.png`);
    expect(requested.filter((u) => u === `${ORIGIN}/docs/a`)).toHaveLength(1);
    expect(structured.truncated).toBe(false);
  });

  it("auto cai para links quando não há sitemap", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/`, max_depth: 1 },
      { "/docs/": html("Raiz", ["a"]), "/docs/a": html("A") },
    );
    expect(structured.source_used).toBe("links");
    expect(structured.converted).toBe(2);
  });

  it("llms.txt: auto usa os links do llms.txt quando não há sitemap, na ordem do arquivo", async () => {
    const llms = [
      "# Docs do Site",
      "",
      "> Resumo.",
      "",
      "## Guias",
      "",
      "- [B](https://site.test/docs/b): segunda",
      "- [A](/docs/a)",
      "- [Fora](https://outro.test/docs/x)",
      "",
      "## Optional",
      "",
      "- [C](https://site.test/docs/c.md)",
    ].join("\n");
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/` },
      {
        "/docs/llms.txt": { type: "text/plain; charset=utf-8", body: llms },
        "/docs/a": html("A"),
        "/docs/b": html("B"),
        "/docs/c.md": { type: "text/markdown", body: "# C\n\nConteúdo nativo da página C.\n" },
      },
    );
    expect(structured.source_used).toBe("llms");
    expect(paths(structured)).toEqual(["/docs/b", "/docs/a", "/docs/c.md"]);
    expect(structured.skipped).toContainEqual({ url: "https://outro.test/docs/x", reason: "origin" });
    expect(requested).toContain(`${ORIGIN}/docs/llms.txt`);
  });

  it("llms.txt servido como HTML (soft 404) não conta; source=llms sem arquivo dá aviso claro", async () => {
    const { structured, result, text } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "llms" },
      { "/llms.txt": { type: "text/plain", body: "<!doctype html><html><body>404</body></html>" } },
    );
    expect(result.isError).toBe(true);
    expect(structured.source_used).toBe("llms");
    expect(text).toContain("Nenhum llms.txt encontrado");
  });

  it("sitemap tem precedência sobre llms.txt em auto", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/` },
      {
        "/sitemap.xml": urlset(["/docs/a"]),
        "/llms.txt": { type: "text/markdown", body: "# X\n\n- [B](/docs/b)\n" },
        "/docs/a": html("A"),
        "/docs/b": html("B"),
      },
    );
    expect(structured.source_used).toBe("sitemap");
    expect(paths(structured)).toEqual(["/docs/a"]);
  });

  it("source=sitemap sem sitemap: nenhum arquivo e aviso claro", async () => {
    const { structured, result, text } = await crawl({ url: `${ORIGIN}/docs/`, source: "sitemap" }, { "/docs/": html("Raiz") });
    expect(result.isError).toBe(true);
    expect(structured.source_used).toBe("sitemap");
    expect(text).toContain("Nenhum sitemap encontrado");
  });

  it("prefixo e origem: links para fora não entram", async () => {
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/guide/intro`, source: "links", max_depth: 1 },
      {
        "/docs/guide/intro": html("Intro", ["passo", "/docs/api/x", "https://outro.test/docs/guide/y", "http://site.test/docs/guide/z"]),
        "/docs/guide/passo": html("Passo"),
      },
    );
    expect(structured.path_prefix).toBe("/docs/guide/");
    expect(paths(structured)).toEqual(["/docs/guide/intro", "/docs/guide/passo"]);
    expect(structured.skipped).toEqual([
      { url: `${ORIGIN}/docs/api/x`, reason: "prefix" },
      { url: "https://outro.test/docs/guide/y", reason: "origin" },
      { url: "http://site.test/docs/guide/z", reason: "origin" },
    ]);
    expect(requested.some((u) => u.includes("outro.test") || u.startsWith("http://"))).toBe(false);
  });

  it("path_prefix explícito e exclude_patterns", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/`, source: "sitemap", path_prefix: "docs", exclude_patterns: ["/changelog", "/docs/api/**"] },
      {
        "/sitemap.xml": urlset(["/docs/a", "/docs/changelog", "/docs/api/v1/x", "/blog/p"]),
        "/docs/a": html("A"),
      },
    );
    expect(structured.path_prefix).toBe("/docs");
    expect(paths(structured)).toEqual(["/docs/a"]);
    expect(structured.skipped).toEqual([
      { url: `${ORIGIN}/docs/changelog`, reason: "pattern" },
      { url: `${ORIGIN}/docs/api/v1/x`, reason: "pattern" },
      { url: `${ORIGIN}/blog/p`, reason: "prefix" },
    ]);
  });

  it("max_pages corta na ordem e marca truncated", async () => {
    const all = ["/docs/1", "/docs/2", "/docs/3", "/docs/4", "/docs/5"];
    const routes: Record<string, Route> = { "/sitemap.xml": urlset(all) };
    for (const p of all) routes[p] = html(p);
    const { structured, text } = await crawl({ url: `${ORIGIN}/docs/`, max_pages: 2 }, routes);
    expect(paths(structured)).toEqual(["/docs/1", "/docs/2"]);
    expect(structured.truncated).toBe(true);
    expect(structured.discovered).toBe(5);
    expect(structured.skipped.map((s) => s.reason)).toEqual(["limit", "limit", "limit"]);
    expect(text).toContain("Limite de max_pages (2)");
  });

  it("max_pages no modo links", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_pages: 3 },
      { "/docs/": html("R", ["a", "b", "c", "d"]), "/docs/a": html("A"), "/docs/b": html("B"), "/docs/c": html("C") },
    );
    expect(paths(structured)).toEqual(["/docs/", "/docs/a", "/docs/b"]);
    expect(structured.truncated).toBe(true);
    expect(structured.skipped).toEqual([
      { url: `${ORIGIN}/docs/c`, reason: "limit" },
      { url: `${ORIGIN}/docs/d`, reason: "limit" },
    ]);
  });

  it("falha de uma página é isolada", async () => {
    const { structured, result } = await crawl(
      { url: `${ORIGIN}/docs/` },
      { "/sitemap.xml": urlset(["/docs/a", "/docs/quebrada", "/docs/c"]), "/docs/a": html("A"), "/docs/c": html("C") },
    );
    expect(result.isError).toBeUndefined();
    expect(paths(structured)).toEqual(["/docs/a", "/docs/c"]);
    expect(structured.failed).toHaveLength(1);
    expect(structured.failed[0]!.url).toBe(`${ORIGIN}/docs/quebrada`);
    expect(structured.failed[0]!.error).toContain("404");
  });

  it("redirect para fora da origem não entra no crawl", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 2 },
      {
        "/docs/": html("Raiz", ["movida", "ok"]),
        "/docs/movida": { status: 302, headers: { location: "https://outro.test/docs/z" } },
        "https://outro.test/docs/z": html("Fora", ["https://outro.test/docs/w"]),
        "/docs/ok": { status: 301, headers: { location: "/docs/ok/" } },
        "/docs/ok/": html("Ok"),
      },
    );
    expect(paths(structured)).toEqual(["/docs/", "/docs/ok/"]);
    expect(structured.skipped).toContainEqual({ url: "https://outro.test/docs/z", reason: "origin" });
    expect(structured.files.some((f) => f.url.includes("outro.test"))).toBe(false);
  });

  it("política de rede: host bloqueado não recebe nenhuma requisição", async () => {
    const { structured, result, requested } = await crawl(
      { url: `${ORIGIN}/docs/` },
      { "/docs/": html("Raiz") },
      { env: { WEB2MD_BLOCKED_HOSTS: "site.test" } },
    );
    expect(result.isError).toBe(true);
    expect(requested).toEqual([]);
    expect(structured.failed[0]!.error).toContain(BLOCKED_MESSAGE);
  });

  it("política de rede vale a cada redirect de página", async () => {
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 1 },
      {
        "/docs/": html("Raiz", ["fuga"]),
        "/docs/fuga": { status: 302, headers: { location: "https://interno.test/segredo" } },
        "https://interno.test/segredo": html("Segredo"),
      },
      { env: { WEB2MD_BLOCKED_HOSTS: "interno.test" } },
    );
    expect(paths(structured)).toEqual(["/docs/"]);
    expect(structured.failed).toEqual([{ url: `${ORIGIN}/docs/fuga`, error: BLOCKED_MESSAGE }]);
    expect(requested).not.toContain("https://interno.test/segredo");
  });

  it("Markdown nativo: segue os links do documento", async () => {
    const { structured } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 1 },
      {
        "/docs/": { type: "text/markdown", body: `# Raiz\n\n${SECRET}\n\n- [A](a)\n- [Fora](https://outro.test/)\n` },
        "/docs/a": html("A"),
      },
    );
    expect(paths(structured)).toEqual(["/docs/", "/docs/a"]);
  });

  it("títulos e URLs passam por sanitizeInline", async () => {
    const { structured, text } = await crawl(
      { url: `${ORIGIN}/docs/`, source: "links", max_depth: 0 },
      { "/docs/": html("Titulo\u202e malicioso\u200b com\tcontrole") },
    );
    expect(structured.files[0]!.title).toBe("Titulo malicioso com controle");
    expect(text).toContain('"Titulo malicioso com controle"');
  });

  it("pausa educada entre requisições ao host", async () => {
    const { times } = await crawl(
      { url: `${ORIGIN}/docs/` },
      { "/sitemap.xml": urlset(["/docs/a", "/docs/b"]), "/docs/a": html("A"), "/docs/b": html("B") },
      { delayMs: 120 },
    );
    // robots.txt, sitemap.xml, a, b: cada início ao menos ~120 ms depois do anterior.
    expect(times).toHaveLength(4);
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(100);
  });

  it("Retry-After longo segura o host e o prazo total devolve resultado parcial", async () => {
    const { structured, requested } = await crawl(
      { url: `${ORIGIN}/docs/` },
      {
        "/sitemap.xml": urlset(["/docs/a", "/docs/b", "/docs/c"]),
        "/docs/a": { status: 429, type: "text/html", body: "devagar", headers: { "retry-after": "3600" } },
        "/docs/b": html("B"),
        "/docs/c": html("C"),
      },
      { concurrency: 1, deadlineMs: 1500 },
    );
    expect(structured.deadline_exceeded).toBe(true);
    expect(structured.converted).toBe(0);
    // Depois do 429, nenhuma outra página foi pedida antes do prazo.
    expect(requested).not.toContain(`${ORIGIN}/docs/b`);
    expect(structured.failed.map((f) => new URL(f.url).pathname)).toEqual(["/docs/a", "/docs/b", "/docs/c"]);
    expect(structured.failed[1]!.error).toContain("Prazo do crawl");
  }, 10_000);
});

describe("schema de entrada", () => {
  it("aplica padrões e limites", () => {
    const parsed = CrawlInputSchema.parse({ url: "https://x/docs/" });
    expect(parsed).toMatchObject({ source: "auto", max_pages: 20, max_depth: 2, mode: "article", include_links: false, exclude_patterns: [] });
    expect(() => CrawlInputSchema.parse({ url: "https://x", max_pages: 101 })).toThrow();
    expect(() => CrawlInputSchema.parse({ url: "https://x", max_depth: 6 })).toThrow();
    expect(() => CrawlInputSchema.parse({ url: "https://x", exclude_patterns: Array(21).fill("a") })).toThrow();
    expect(() => CrawlInputSchema.parse({ url: "https://x", source: "rss" })).toThrow();
    expect(CrawlInputSchema.parse({ url: "https://x", source: "llms" }).source).toBe("llms");
    expect(() => CrawlInputSchema.parse({ url: "https://x", extra: 1 })).toThrow();
  });
});
