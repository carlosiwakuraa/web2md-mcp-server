import type net from "node:net";
import { Agent, Dispatcher, ProxyAgent } from "undici";
import { effectiveEnv } from "../env.js";
import { errors } from "../errors.js";
import { canonicalHost, lookupId, type GuardedLookup } from "./netpolicy.js";

// ---------------------------------------------------------------- configuration

export interface ProxyEnv {
  /** Value of HTTP_PROXY / http_proxy (already trimmed; empty becomes undefined). */
  httpProxy?: string;
  /** Value of HTTPS_PROXY / https_proxy. */
  httpsProxy?: string;
  /** Raw value of NO_PROXY / no_proxy. */
  noProxy?: string;
  /** Names of the variables each value came from (for invalid configuration messages). */
  httpProxyVar?: string;
  httpsProxyVar?: string;
}

function pick(env: NodeJS.ProcessEnv, lower: string, upper: string): { value?: string; name: string } {
  // The lowercase variable takes precedence (curl and Node convention).
  for (const name of [lower, upper]) {
    const value = effectiveEnv(env[name]);
    if (value) return { value, name };
  }
  return { name: upper };
}

/** Reads HTTPS_PROXY/https_proxy, HTTP_PROXY/http_proxy and NO_PROXY/no_proxy. Variables that are empty or hold an unresolved `${...}` placeholder count as missing. */
export function readProxyEnv(env: NodeJS.ProcessEnv = process.env): ProxyEnv {
  const http = pick(env, "http_proxy", "HTTP_PROXY");
  const https = pick(env, "https_proxy", "HTTPS_PROXY");
  const no = pick(env, "no_proxy", "NO_PROXY");
  return {
    httpProxy: http.value,
    httpsProxy: https.value,
    noProxy: no.value,
    httpProxyVar: http.name,
    httpsProxyVar: https.name,
  };
}

// -------------------------------------------------------------------- NO_PROXY

export interface NoProxyEntry {
  /** "*" = all. Otherwise, a lowercase host, without a leading "*." / "." and without IPv6 brackets. */
  host: string;
  port?: number;
  /** false for literal IPs (they match only by equality). */
  allowSubdomains: boolean;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Parses NO_PROXY: comma/space-separated items. Accepts `*`, `host`,
 * `.suffix`, `*.suffix` and `host:port` (including `[::1]:8080`). A domain
 * matches itself and its subdomains.
 */
export function parseNoProxy(raw: string | undefined): NoProxyEntry[] {
  if (!raw) return [];
  const entries: NoProxyEntry[] = [];
  for (const token of raw.split(/[\s,]+/)) {
    let item = token.trim().toLowerCase();
    if (!item) continue;
    if (item === "*") {
      entries.push({ host: "*", allowSubdomains: true });
      continue;
    }
    // Removes a scheme, if any (e.g. "https://example.com").
    item = item.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/\/.*$/, "");
    let host = item;
    let port: number | undefined;
    const bracket = /^\[([^\]]*)\](?::(\d+))?$/.exec(item);
    if (bracket) {
      host = bracket[1] ?? "";
      if (bracket[2]) port = Number(bracket[2]);
    } else if (item.split(":").length === 2) {
      const [h, p] = item.split(":") as [string, string];
      host = h;
      if (/^\d+$/.test(p)) port = Number(p);
      else if (p !== "") continue; // garbage after the colon
    }
    // IPv6 without brackets and without a port stays whole in `host`.
    host = canonicalHost(host.replace(/^\*?\./, "")) ?? "";
    if (!host) continue;
    const isIp = IPV4.test(host) || host.includes(":");
    entries.push({ host, port, allowSubdomains: !isIp });
  }
  return entries;
}

function defaultPort(url: URL): number {
  if (url.port) return Number(url.port);
  return url.protocol === "https:" ? 443 : 80;
}

/** true if the URL must go direct, without a proxy, according to the NO_PROXY entries. */
export function matchesNoProxy(url: URL, entries: NoProxyEntry[]): boolean {
  const host = canonicalHost(url.hostname);
  if (host === null) return false; // an invalid name never goes direct
  const port = defaultPort(url);
  for (const e of entries) {
    if (e.host === "*") return true;
    if (e.port !== undefined && e.port !== port) continue;
    if (host === e.host) return true;
    if (e.allowSubdomains && host.endsWith(`.${e.host}`)) return true;
  }
  return false;
}

// ----------------------------------------------------------- proxy selection

/** Normalizes the variable's value to a URL ("proxy:3128" becomes "http://proxy:3128"); throws an error in English if invalid. */
function toProxyUrl(value: string, varName: string): URL {
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `http://${value}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    throw errors.proxyConfig(varName);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
    throw errors.proxyConfig(varName);
  }
  return url;
}

export interface ProxyChoice {
  /** Full proxy URL, possibly with credentials. NEVER log it. */
  url: string;
  /** "host:port" without credentials, safe for messages. */
  label: string;
}

/** Proxy to use for the destination URL, or null (direct connection). */
export function selectProxy(target: URL, proxyEnv: ProxyEnv): ProxyChoice | null {
  const isHttps = target.protocol === "https:";
  const value = isHttps ? proxyEnv.httpsProxy : proxyEnv.httpProxy;
  if (!value) return null;
  if (matchesNoProxy(target, parseNoProxy(proxyEnv.noProxy))) return null;
  const varName = (isHttps ? proxyEnv.httpsProxyVar : proxyEnv.httpProxyVar) ?? "HTTPS_PROXY";
  const url = toProxyUrl(value, varName);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return { url: url.href, label: `${url.hostname}:${port}` };
}

export function hasProxyConfigured(proxyEnv: ProxyEnv): boolean {
  return Boolean(proxyEnv.httpProxy || proxyEnv.httpsProxy);
}

// -------------------------------------------------------------------- redaction

/** Removes credentials (user:pass@) from any URL inside the text, and the known secret values. */
export function redactSecrets(text: string, proxyEnv?: ProxyEnv): string {
  let out = text.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1***@");
  for (const value of [proxyEnv?.httpProxy, proxyEnv?.httpsProxy]) {
    if (!value) continue;
    let url: URL;
    try {
      url = toProxyUrl(value, "");
    } catch {
      continue;
    }
    const secrets = new Set<string>();
    const decode = (s: string) => {
      try {
        return decodeURIComponent(s);
      } catch {
        return s;
      }
    };
    for (const s of [url.username, url.password, decode(url.username), decode(url.password)]) {
      if (s) secrets.add(s);
    }
    if (url.username || url.password) {
      const pair = `${decode(url.username)}:${decode(url.password)}`;
      secrets.add(Buffer.from(pair).toString("base64"));
    }
    for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
      out = out.split(secret).join("***");
    }
  }
  return out;
}

// -------------------------------------------------------------------- dispatcher

/**
 * Dispatcher that chooses, by the origin of each request (including on
 * redirects), between a direct connection and a ProxyAgent. This way redirects
 * that change scheme or fall under NO_PROXY use the correct path.
 */
class ProxyRouter extends Dispatcher {
  private readonly direct: Agent;
  private readonly proxies = new Map<string, ProxyAgent>();

  /** `guardedLookup`: network policy active; the direct connection only accepts destinations whose resolved IP passes it. */
  constructor(
    private readonly proxyEnv: ProxyEnv,
    guardedLookup?: GuardedLookup,
  ) {
    super();
    this.direct = guardedLookup
      ? new Agent({ connect: { lookup: guardedLookup as unknown as net.LookupFunction } })
      : new Agent();
  }

  private agentFor(origin: URL): Dispatcher {
    const choice = selectProxy(origin, this.proxyEnv);
    if (!choice) return this.direct;
    let agent = this.proxies.get(choice.url);
    if (!agent) {
      // proxyTunnel:false => http:// targets go through a forward proxy (no CONNECT); https:// always uses a tunnel.
      agent = new ProxyAgent({ uri: choice.url, proxyTunnel: false });
      this.proxies.set(choice.url, agent);
    }
    return agent;
  }

  dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    try {
      return this.agentFor(new URL(String(options.origin))).dispatch(options, handler);
    } catch (err) {
      handler.onError?.(err as Error);
      return false;
    }
  }

  close(): Promise<void>;
  close(callback: () => void): void;
  close(callback?: () => void): Promise<void> | void {
    const p = Promise.all([this.direct, ...this.proxies.values()].map((a) => a.close())).then(() => undefined);
    if (callback) {
      void p.then(callback, callback);
      return;
    }
    return p;
  }

  destroy(): Promise<void>;
  destroy(err: Error | null): Promise<void>;
  destroy(callback: () => void): void;
  destroy(err: Error | null, callback: () => void): void;
  destroy(a?: Error | null | (() => void), b?: () => void): Promise<void> | void {
    const err = typeof a === "function" ? null : (a ?? null);
    const callback = typeof a === "function" ? a : b;
    const p = Promise.all([this.direct, ...this.proxies.values()].map((x) => x.destroy(err))).then(() => undefined);
    if (callback) {
      void p.then(callback, callback);
      return;
    }
    return p;
  }
}

const routers = new Map<string, ProxyRouter>();

/**
 * Dispatcher (cached per configuration) for the proxy environment; undefined if no proxy is configured.
 * With `guardedLookup`, direct connections (NO_PROXY) validate the resolved IP; those made through a proxy cannot
 * be validated locally, since it is the proxy that resolves the name.
 */
export function getProxyDispatcher(proxyEnv: ProxyEnv, guardedLookup?: GuardedLookup): Dispatcher | undefined {
  if (!hasProxyConfigured(proxyEnv)) return undefined;
  const key = JSON.stringify([
    proxyEnv.httpProxy,
    proxyEnv.httpsProxy,
    proxyEnv.noProxy,
    guardedLookup ? lookupId(guardedLookup) : null,
  ]);
  let router = routers.get(key);
  if (!router) {
    router = new ProxyRouter(proxyEnv, guardedLookup);
    routers.set(key, router);
  }
  return router;
}

/** Closes the cached dispatchers (used in tests). */
export async function closeProxyDispatchers(): Promise<void> {
  const all = [...routers.values()];
  routers.clear();
  await Promise.all(all.map((r) => r.destroy()));
}
