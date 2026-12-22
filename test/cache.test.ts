import { mkdtempSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runPipeline } from "../src/pipeline.js";
import {
  cacheMaxBytes,
  cacheOptionsFromEnv,
  cacheTtlMs,
  isFresh,
  parseCacheControl,
  pruneCache,
  withCacheOptions,
} from "../src/stages/cache.js";
import { fetchPage } from "../src/stages/fetch.js";
import { BLOCKED_MESSAGE, type PolicyHooks } from "../src/stages/netpolicy.js";
import type { CacheOptions, ToolInput } from "../src/types.js";

const isWindows = process.platform === "win32";
const html = (text: string) => `<!doctype html><html><head><title>t</title></head><body><main><h1>T</h1><p>${text}</p></main></body></html>`;

interface Call {
  url: string;
  headers: Record<string, string>;
}

/** fetchImpl que devolve as respostas em sequência (repete a última) e registra URL e headers de cada chamada. */
function sequence(steps: Array<(call: Call) => Response>) {
  const calls: Call[] = [];
  const fetchImpl = (async (u: string | URL, init?: RequestInit) => {
    const call = { url: String(u), headers: { ...(init?.headers as Record<string, string>) } };
    calls.push(call);
    return steps[Math.min(calls.length - 1, steps.length - 1)]!(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const ok = (body: string, headers: Record<string, string> = {}) => () =>
  new Response(body, { headers: { "content-type": "text/html; charset=utf-8", ...headers } });
const notModified = (headers: Record<string, string> = {}) => () => new Response(null, { status: 304, headers });

let root: string;
let clock: number;
const TTL_MS = 600_000;

function cacheOpts(over: Partial<CacheOptions> = {}): CacheOptions {
  return { mode: "use", dir: path.join(root, ".cache"), ttlMs: TTL_MS, maxBytes: 50 * 1024 * 1024, ...over };
}

function get(
  url: string,
  fetchImpl: typeof fetch,
  over: Partial<CacheOptions> = {},
  extra: { env?: NodeJS.ProcessEnv; netHooks?: PolicyHooks } = {},
) {
  return fetchPage(url, {
    fetchImpl,
    cache: cacheOpts(over),
    env: extra.env ?? ({} as NodeJS.ProcessEnv),
    netHooks: extra.netHooks,
    now: () => clock,
    sleep: async () => undefined,
  });
}

function entries(): string[] {
  try {
    return readdirSync(path.join(root, ".cache")).filter((n) => n.endsWith(".entry"));
  } catch {
    return [];
  }
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "web2md-cache-"));
  clock = Date.parse("2026-12-01T12:00:00Z");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("cache de respostas: política", () => {
  it("dentro do TTL devolve do cache sem rede (hit), com a URL final preservada", async () => {
    const { calls, fetchImpl } = sequence([
      () => new Response(null, { status: 301, headers: { location: "https://exemplo.com/final" } }),
      ok(html("primeira")),
      ok(html("NÃO DEVIA BAIXAR")),
    ]);
    const first = await get("https://exemplo.com/p", fetchImpl);
    expect(first.cache).toBe("miss");
    expect(first.finalUrl).toBe("https://exemplo.com/final");
    expect(calls).toHaveLength(2);

    clock += TTL_MS - 1;
    const second = await get("https://exemplo.com/p", fetchImpl);
    expect(second.cache).toBe("hit");
    expect(second.finalUrl).toBe("https://exemplo.com/final");
    expect(second.kind === "html" && second.html).toContain("primeira");
    expect(second.fetchedAt).toBe(clock - (TTL_MS - 1));
    expect(calls).toHaveLength(2);
  });

  it("a chave ignora o fragmento", async () => {
    const { calls, fetchImpl } = sequence([ok(html("um"))]);
    await get("https://exemplo.com/p#a", fetchImpl);
    const r = await get("https://exemplo.com/p#b", fetchImpl);
    expect(r.cache).toBe("hit");
    expect(calls).toHaveLength(1);
  });

  it("Markdown nativo também é guardado e decodificado do cache", async () => {
    const { calls, fetchImpl } = sequence([
      () => new Response("# Olá\n\nação\n", { headers: { "content-type": "text/markdown; charset=utf-8" } }),
    ]);
    await get("https://exemplo.com/doc.md", fetchImpl);
    const r = await get("https://exemplo.com/doc.md", fetchImpl);
    expect(r).toMatchObject({ kind: "native-markdown", markdown: "# Olá\n\nação\n", cache: "hit" });
    expect(calls).toHaveLength(1);
  });

  it("depois do TTL faz requisição condicional; 304 reaproveita o corpo e renova o TTL", async () => {
    const { calls, fetchImpl } = sequence([
      ok(html("original"), { etag: '"v1"', "last-modified": "Tue, 01 Dec 2026 10:00:00 GMT" }),
      notModified(),
    ]);
    await get("https://exemplo.com/p", fetchImpl);
    expect(calls[0]!.headers["If-None-Match"]).toBeUndefined();

    clock += TTL_MS + 1;
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("revalidated");
    expect(r.kind === "html" && r.html).toContain("original");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers["If-None-Match"]).toBe('"v1"');
    expect(calls[1]!.headers["If-Modified-Since"]).toBe("Tue, 01 Dec 2026 10:00:00 GMT");

    // TTL renovado a partir da revalidação.
    clock += TTL_MS - 1;
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("hit");
    expect(calls).toHaveLength(2);
  });

  it("depois do TTL, 200 com corpo novo substitui a entrada", async () => {
    const { calls, fetchImpl } = sequence([ok(html("velho"), { etag: '"v1"' }), ok(html("novo"), { etag: '"v2"' })]);
    await get("https://exemplo.com/p", fetchImpl);
    clock += TTL_MS + 1;
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("miss");
    expect(r.kind === "html" && r.html).toContain("novo");
    const again = await get("https://exemplo.com/p", fetchImpl);
    expect(again.cache).toBe("hit");
    expect(again.kind === "html" && again.html).toContain("novo");
    expect(calls).toHaveLength(2);
  });

  it("sem validadores, depois do TTL baixa de novo sem headers condicionais", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a")), ok(html("b"))]);
    await get("https://exemplo.com/p", fetchImpl);
    clock += TTL_MS + 1;
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("miss");
    expect(calls[1]!.headers["If-None-Match"]).toBeUndefined();
    expect(calls[1]!.headers["If-Modified-Since"]).toBeUndefined();
  });

  it("Cache-Control: no-store não grava (e apaga a entrada antiga)", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"), { etag: '"v1"' }), ok(html("b"), { "cache-control": "private, no-store" })]);
    await get("https://exemplo.com/p", fetchImpl);
    expect(entries()).toHaveLength(1);
    clock += TTL_MS + 1;
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("miss");
    expect(entries()).toHaveLength(0);
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("miss");
    expect(calls).toHaveLength(3);
  });

  it("Cache-Control: no-cache e max-age=0 gravam, mas sempre revalidam", async () => {
    for (const cc of ["no-cache", "max-age=0"]) {
      const { calls, fetchImpl } = sequence([ok(html("a"), { etag: '"v1"', "cache-control": cc }), notModified()]);
      const url = `https://exemplo.com/${encodeURIComponent(cc)}`;
      await get(url, fetchImpl);
      const r = await get(url, fetchImpl);
      expect(r.cache).toBe("revalidated");
      expect(calls).toHaveLength(2);
      expect(calls[1]!.headers["If-None-Match"]).toBe('"v1"');
    }
  });

  it("max-age menor que o TTL encurta a validade", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"), { etag: '"v1"', "cache-control": "max-age=60" }), notModified()]);
    await get("https://exemplo.com/p", fetchImpl);
    clock += 30_000;
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("hit");
    clock += 31_000;
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("revalidated");
    expect(calls).toHaveLength(2);
  });

  it("respostas de erro não são gravadas", async () => {
    const { calls, fetchImpl } = sequence([() => new Response("x", { status: 404 }), ok(html("a"))]);
    await expect(get("https://exemplo.com/p", fetchImpl)).rejects.toThrow(/404/);
    expect(entries()).toHaveLength(0);
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("miss");
    expect(calls).toHaveLength(2);
  });

  it("304 sem requisição condicional continua sendo erro", async () => {
    const { fetchImpl } = sequence([notModified()]);
    await expect(get("https://exemplo.com/p", fetchImpl)).rejects.toThrow(/304/);
  });

  it('cache "refresh" revalida mesmo dentro do TTL; "bypass" nem lê nem grava', async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"), { etag: '"v1"' }), notModified(), ok(html("b"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const refreshed = await get("https://exemplo.com/p", fetchImpl, { mode: "refresh" });
    expect(refreshed.cache).toBe("revalidated");
    expect(calls[1]!.headers["If-None-Match"]).toBe('"v1"');

    const bypass = await get("https://exemplo.com/p", fetchImpl, { mode: "bypass" });
    expect(bypass.cache).toBe("bypass");
    expect(bypass.kind === "html" && bypass.html).toContain("b");
    expect(calls[2]!.headers["If-None-Match"]).toBeUndefined();
    // A entrada continua a antiga (bypass não grava).
    const hit = await get("https://exemplo.com/p", fetchImpl);
    expect(hit.cache).toBe("hit");
    expect(hit.kind === "html" && hit.html).toContain("a");

    const { fetchImpl: other } = sequence([ok(html("c"))]);
    await get("https://exemplo.com/nova", other, { mode: "bypass" });
    expect(entries()).toHaveLength(1);
  });

  it("TTL 0 desliga o cache (bypass, nada gravado)", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"))]);
    expect((await get("https://exemplo.com/p", fetchImpl, { ttlMs: 0 })).cache).toBe("bypass");
    expect((await get("https://exemplo.com/p", fetchImpl, { ttlMs: 0 })).cache).toBe("bypass");
    expect(calls).toHaveLength(2);
    expect(entries()).toHaveLength(0);
  });
});

describe("cache de respostas: política de rede antes do hit", () => {
  it("host que passou a ser bloqueado não é servido do cache", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const env = { WEB2MD_BLOCKED_HOSTS: "exemplo.com" } as NodeJS.ProcessEnv;
    await expect(get("https://exemplo.com/p", fetchImpl, {}, { env })).rejects.toThrow(BLOCKED_MESSAGE);
    const allow = { WEB2MD_ALLOWED_HOSTS: "outro.com" } as NodeJS.ProcessEnv;
    await expect(get("https://exemplo.com/p", fetchImpl, {}, { env: allow })).rejects.toThrow(BLOCKED_MESSAGE);
    expect(calls).toHaveLength(1);
  });

  it("entrada que chegou a http:// a partir de https:// não é servida depois que o downgrade é desligado", async () => {
    const { calls, fetchImpl } = sequence([
      () => new Response(null, { status: 301, headers: { location: "http://exemplo.com/p" } }),
      ok(html("via http")),
    ]);
    const allow = { WEB2MD_ALLOW_HTTPS_DOWNGRADE: "1" } as NodeJS.ProcessEnv;
    const first = await get("https://exemplo.com/p", fetchImpl, {}, { env: allow });
    expect(first.finalUrl).toBe("http://exemplo.com/p");
    expect(calls).toHaveLength(2);
    // Com o downgrade ainda permitido, o hit vale.
    expect((await get("https://exemplo.com/p", fetchImpl, {}, { env: allow })).cache).toBe("hit");
    // Sem a variável, o cache não serve: vai à rede e o redirect é recusado.
    const redirectAgain = sequence([() => new Response(null, { status: 301, headers: { location: "http://exemplo.com/p" } })]);
    await expect(get("https://exemplo.com/p", redirectAgain.fetchImpl)).rejects.toThrow(/https:\/\/ para http:\/\//);
    expect(redirectAgain.calls).toHaveLength(1);
  });

  it("a URL final guardada também passa pela política", async () => {
    const { calls, fetchImpl } = sequence([
      () => new Response(null, { status: 302, headers: { location: "https://cdn.exemplo.net/x" } }),
      ok(html("a")),
    ]);
    await get("https://exemplo.com/p", fetchImpl);
    const env = { WEB2MD_BLOCKED_HOSTS: "cdn.exemplo.net" } as NodeJS.ProcessEnv;
    await expect(get("https://exemplo.com/p", fetchImpl, {}, { env })).rejects.toThrow(BLOCKED_MESSAGE);
    expect(calls).toHaveLength(2);
  });

  it("com bloqueio de rede privada, um nome que agora resolve para IP privado não é servido", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const env = { WEB2MD_BLOCK_PRIVATE_NETWORKS: "1" } as NodeJS.ProcessEnv;
    const privateHooks = { resolver: async () => [{ address: "10.0.0.5", family: 4 }] };
    await expect(get("https://exemplo.com/p", fetchImpl, {}, { env, netHooks: privateHooks })).rejects.toThrow(BLOCKED_MESSAGE);
    const failing = { resolver: async () => Promise.reject(new Error("offline")) };
    await expect(get("https://exemplo.com/p", fetchImpl, {}, { env, netHooks: failing })).rejects.toThrow(BLOCKED_MESSAGE);
    // Nome que resolve para IP público: o hit é servido.
    const publicHooks = { resolver: async () => [{ address: "93.184.216.34", family: 4 }] };
    expect((await get("https://exemplo.com/p", fetchImpl, {}, { env, netHooks: publicHooks })).cache).toBe("hit");
    expect(calls).toHaveLength(1);
  });

  it("localhost bloqueado por nome também não sai do cache", async () => {
    const { fetchImpl } = sequence([ok(html("a"))]);
    await get("http://localhost:8080/p", fetchImpl);
    const env = { WEB2MD_BLOCK_PRIVATE_NETWORKS: "1" } as NodeJS.ProcessEnv;
    await expect(get("http://localhost:8080/p", fetchImpl, {}, { env })).rejects.toThrow(BLOCKED_MESSAGE);
  });
});

describe("cache de respostas: armazenamento", () => {
  it.skipIf(isWindows)("pasta 0700 e entradas 0600, sem cabeçalhos de requisição nem credenciais", async () => {
    const { fetchImpl } = sequence([ok(html("a"), { etag: '"v1"' })]);
    await get("https://exemplo.com/p", fetchImpl, {}, { env: { HTTPS_PROXY: "http://usuario:segredo@proxy:8080" } as NodeJS.ProcessEnv });
    const dir = path.join(root, ".cache");
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    const [name] = entries();
    expect(statSync(path.join(dir, name!)).mode & 0o777).toBe(0o600);
    const raw = (await import("node:fs")).readFileSync(path.join(dir, name!), "utf8");
    expect(raw).not.toContain("segredo");
    expect(raw).not.toContain("User-Agent");
  });

  it.skipIf(isWindows)("entrada que é link simbólico não é seguida (vira miss)", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a")), ok(html("b"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const dir = path.join(root, ".cache");
    const [name] = entries();
    const decoy = path.join(root, "isca");
    writeFileSync(decoy, "{}\nlixo");
    rmSync(path.join(dir, name!));
    symlinkSync(decoy, path.join(dir, name!));
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("miss");
    expect(calls).toHaveLength(2);
  });

  it.skipIf(isWindows)("pasta do cache que é link simbólico é recusada (nada gravado, conversão segue)", async () => {
    const elsewhere = mkdtempSync(path.join(tmpdir(), "web2md-cache-alvo-"));
    try {
      symlinkSync(elsewhere, path.join(root, ".cache"));
      const { fetchImpl } = sequence([ok(html("a"))]);
      const r = await get("https://exemplo.com/p", fetchImpl);
      expect(r.cache).toBe("miss");
      expect(readdirSync(elsewhere)).toHaveLength(0);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it.skipIf(isWindows)("entradas válidas atrás de uma pasta do cache trocada por link não são lidas", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a")), ok(html("b"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const moved = path.join(root, "movida");
    renameSync(path.join(root, ".cache"), moved);
    symlinkSync(moved, path.join(root, ".cache"));
    const r = await get("https://exemplo.com/p", fetchImpl);
    expect(r.cache).toBe("miss");
    expect(calls).toHaveLength(2);
  });

  it("entrada corrompida é ignorada", async () => {
    const { calls, fetchImpl } = sequence([ok(html("a")), ok(html("b"))]);
    await get("https://exemplo.com/p", fetchImpl);
    const [name] = entries();
    writeFileSync(path.join(root, ".cache", name!), '{"v":1,"final_url":"x","stored_at":1,"body_bytes":999}\nabc');
    expect((await get("https://exemplo.com/p", fetchImpl)).cache).toBe("miss");
    expect(calls).toHaveLength(2);
  });

  it("entrada maior que o teto total não é gravada", async () => {
    const { fetchImpl } = sequence([ok(html("x".repeat(5000)))]);
    await get("https://exemplo.com/p", fetchImpl, { maxBytes: 1000 });
    expect(entries()).toHaveLength(0);
  });

  it("pruneCache apaga as entradas mais antigas até caber no teto e as velhas demais", async () => {
    const dir = path.join(root, "c");
    (await import("node:fs")).mkdirSync(dir);
    const { utimesSync } = await import("node:fs");
    const now = Date.now();
    const mk = (i: number, ageMs: number, size: number) => {
      const file = path.join(dir, `${String(i).repeat(64).slice(0, 64)}.entry`);
      writeFileSync(file, "x".repeat(size));
      utimesSync(file, new Date(now - ageMs), new Date(now - ageMs));
      return file;
    };
    mk(1, 3000, 400);
    mk(2, 2000, 400);
    mk(3, 1000, 400);
    mk(4, 10 * 24 * 3600 * 1000, 10); // velha demais
    writeFileSync(path.join(dir, "outro.txt"), "não é nosso");
    const removed = await pruneCache(dir, 900, 7 * 24 * 3600 * 1000, now);
    expect(removed).toBe(2);
    expect(readdirSync(dir).sort()).toEqual([`${"2".repeat(64)}.entry`, `${"3".repeat(64)}.entry`, "outro.txt"].sort());
  });
});

describe("cache de respostas: configuração", () => {
  it("WEB2MD_CACHE_TTL_SECONDS: padrão 600, 0 desliga, placeholder e inválido caem no padrão", () => {
    expect(cacheTtlMs({})).toBe(600_000);
    expect(cacheTtlMs({ WEB2MD_CACHE_TTL_SECONDS: "0" })).toBe(0);
    expect(cacheTtlMs({ WEB2MD_CACHE_TTL_SECONDS: "30" })).toBe(30_000);
    expect(cacheTtlMs({ WEB2MD_CACHE_TTL_SECONDS: "${user_config.cache_ttl_seconds}" })).toBe(600_000);
    expect(cacheTtlMs({ WEB2MD_CACHE_TTL_SECONDS: "abc" })).toBe(600_000);
    expect(cacheTtlMs({ WEB2MD_CACHE_TTL_SECONDS: "-5" })).toBe(600_000);
  });

  it("WEB2MD_CACHE_MAX_MB: padrão 100, ajustado ao máximo", () => {
    expect(cacheMaxBytes({})).toBe(100 * 1024 * 1024);
    expect(cacheMaxBytes({ WEB2MD_CACHE_MAX_MB: "5" })).toBe(5 * 1024 * 1024);
    expect(cacheMaxBytes({ WEB2MD_CACHE_MAX_MB: "${user_config.cache_max_mb}" })).toBe(100 * 1024 * 1024);
    expect(cacheMaxBytes({ WEB2MD_CACHE_MAX_MB: "999999" })).toBe(10_240 * 1024 * 1024);
  });

  it("a pasta do cache fica em <pasta de saída>/.cache", () => {
    expect(cacheOptionsFromEnv("refresh", { WEB2MD_OUTPUT_DIR: root })).toMatchObject({
      mode: "refresh",
      dir: path.join(root, ".cache"),
    });
  });

  it("withCacheOptions: fetchImpl injetado sem cache explícito não usa cache; modo da chamada prevalece", () => {
    const fetchImpl = (async () => new Response("")) as typeof fetch;
    expect(withCacheOptions({ fetchImpl }, "use").cache).toBeUndefined();
    expect(withCacheOptions({ fetchImpl, cache: cacheOpts() }, "bypass").cache?.mode).toBe("bypass");
    expect(withCacheOptions(undefined, undefined).cache?.mode).toBe("use");
  });

  it("parseCacheControl e isFresh", () => {
    expect(parseCacheControl('public, max-age="120", no-cache')).toEqual({ noStore: false, noCache: true, maxAge: 120 });
    expect(parseCacheControl("NO-STORE")).toMatchObject({ noStore: true });
    const meta = { v: 1, final_url: "x", content_type: null, etag: null, last_modified: null, cache_control: null, stored_at: 1000, body_bytes: 0 };
    expect(isFresh(meta, 500, 1499)).toBe(true);
    expect(isFresh(meta, 500, 1500)).toBe(false);
    expect(isFresh(meta, 500, 999)).toBe(false); // relógio voltou: revalida
  });
});

describe("cache de respostas: pipeline", () => {
  const input = (over: Partial<ToolInput> = {}): ToolInput => ({
    url: "https://exemplo.com/p",
    mode: "article",
    max_chars: 50_000,
    start_index: 0,
    include_links: false,
    return_content: true,
    ...over,
  });

  it("paginar e pedir outline em sequência não baixa de novo; opções de conversão continuam valendo", async () => {
    const { calls, fetchImpl } = sequence([ok(html("conteúdo <a href='/x'>link</a>"))]);
    const cache = cacheOpts();
    const first = await runPipeline(input(), { fetchImpl, cache });
    expect(first.cache).toBe("miss");
    const outline = await runPipeline(input({ mode: "outline" }), { fetchImpl, cache });
    expect(outline.cache).toBe("hit");
    expect(outline.headings?.length).toBeGreaterThan(0);
    const links = await runPipeline(input({ include_links: true }), { fetchImpl, cache });
    expect(links.cache).toBe("hit");
    expect(links.document).toContain("Links da página");
    const bypass = await runPipeline(input({ cache: "bypass" }), { fetchImpl, cache });
    expect(bypass.cache).toBe("bypass");
    expect(calls).toHaveLength(2);
  });

  it("sem cache (fetchImpl injetado), cache é bypass", async () => {
    const { fetchImpl } = sequence([ok(html("a"))]);
    expect((await runPipeline(input(), { fetchImpl })).cache).toBe("bypass");
  });
});

describe("cache com prefer_markdown e buscas só-texto", () => {
  const md = "# Página\n\nConteúdo nativo.\n";

  it("hit da variante .md em text/plain volta como Markdown e mantém requested_url", async () => {
    const { calls, fetchImpl } = sequence([() => new Response(md, { headers: { "content-type": "text/plain; charset=utf-8" } })]);
    const opts = (cache: CacheOptions) => ({
      fetchImpl,
      cache,
      preferMarkdown: true,
      env: {} as NodeJS.ProcessEnv,
      now: () => clock,
      sleep: async () => undefined,
    });
    const first = await fetchPage("https://ex.com/docs/a", opts(cacheOpts()));
    expect(first.cache).toBe("miss");
    expect(first.kind).toBe("native-markdown");
    expect(first.requestedUrl).toBe("https://ex.com/docs/a");
    const second = await fetchPage("https://ex.com/docs/a", opts(cacheOpts()));
    expect(calls).toHaveLength(1);
    expect(second.cache).toBe("hit");
    expect(second.kind).toBe("native-markdown");
    expect(second.finalUrl).toBe("https://ex.com/docs/a.md");
    expect(second.requestedUrl).toBe("https://ex.com/docs/a");
  });

  it("entrada de prefer_markdown não é servida para a busca normal da mesma URL", async () => {
    const { calls, fetchImpl } = sequence([
      () => new Response(md, { headers: { "content-type": "text/markdown" } }),
      ok(html("versão HTML")),
    ]);
    await fetchPage("https://ex.com/docs/a", {
      fetchImpl,
      cache: cacheOpts(),
      preferMarkdown: true,
      env: {} as NodeJS.ProcessEnv,
      now: () => clock,
    });
    const normal = await get("https://ex.com/docs/a", fetchImpl);
    expect(calls).toHaveLength(2);
    expect(normal.kind).toBe("html");
    expect(normal.cache).toBe("miss");
  });
});
