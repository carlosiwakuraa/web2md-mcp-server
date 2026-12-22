import dns from "node:dns";
import net from "node:net";
import { domainToASCII } from "node:url";
import { Agent, type Dispatcher } from "undici";
import { effectiveEnv } from "../env.js";
import { Web2mdError } from "../errors.js";

/**
 * Network policy (opt-in) against SSRF: blocking of private destinations, host allowlist and blocklist.
 * Everything is off by default so as not to break use on intranets.
 */

// ---------------------------------------------------------------- environment variables

export const BLOCK_PRIVATE_ENV = "WEB2MD_BLOCK_PRIVATE_NETWORKS";
export const ALLOWED_HOSTS_ENV = "WEB2MD_ALLOWED_HOSTS";
export const BLOCKED_HOSTS_ENV = "WEB2MD_BLOCKED_HOSTS";
export const ALLOW_DOWNGRADE_ENV = "WEB2MD_ALLOW_HTTPS_DOWNGRADE";

/** Single message for a block and for an unreachable destination with the policy active: does not reveal the reason. */
export const BLOCKED_MESSAGE = "Destination blocked by the server's network policy or unreachable";

/** Internal code of the blocking error (travels in fetch's `cause` chain). */
export const BLOCKED_CODE = "W2M_BLOCKED";

export function blockedError(): Web2mdError {
  return new Web2mdError("NETWORK_ERROR", BLOCKED_MESSAGE);
}

// ---------------------------------------------------------------- IP addresses

function parseIPv4(s: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  let out = 0;
  for (let i = 1; i <= 4; i++) {
    const part = m[i] as string;
    if (part.length > 1 && part.startsWith("0")) return null; // ambiguous (octal): refuse
    const n = Number(part);
    if (n > 255) return null;
    out = out * 256 + n;
  }
  return out >>> 0;
}

function parseIPv6(input: string): number[] | null {
  let s = input.split("%")[0] ?? "";
  if (!s.includes(":")) return null;
  const lastColon = s.lastIndexOf(":");
  const tail = s.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIPv4(tail);
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const groups = (p: string | undefined) => (p === undefined || p === "" ? [] : p.split(":"));
  const head = groups(halves[0]);
  const rest = halves.length === 2 ? groups(halves[1]) : [];
  let all: string[];
  if (halves.length === 1) {
    if (head.length !== 8) return null;
    all = head;
  } else {
    if (head.length + rest.length > 7) return null;
    all = [...head, ...Array<string>(8 - head.length - rest.length).fill("0"), ...rest];
  }
  const out: number[] = [];
  for (const g of all) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out.push(parseInt(g, 16));
  }
  return out;
}

/** [base, prefix length] of non-global IPv4 ranges (private, loopback, link-local, CGNAT, multicast, reserved). */
const V4_NON_PUBLIC: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

function isNonPublicV4(addr: number): boolean {
  for (const [base, bits] of V4_NON_PUBLIC) {
    const b = parseIPv4(base) as number;
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if (((addr & mask) >>> 0) === ((b & mask) >>> 0)) return true;
  }
  return false;
}

function isNonPublicV6(g: number[]): boolean {
  const [g0 = 0, g1 = 0, g2 = 0, g3 = 0, g4 = 0, g5 = 0, g6 = 0, g7 = 0] = g;
  const v4 = (hi: number, lo: number) => ((hi << 16) | lo) >>> 0;
  // ::/96 (includes :: and ::1) and IPv4-compatible: reserved.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // ::ffff:a.b.c.d (IPv4-mapped): the embedded IPv4's rule applies.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) return isNonPublicV4(v4(g6, g7));
  // ::ffff:0:a.b.c.d (IPv4-translated, SIIT, RFC 2765/6052): the embedded IPv4's rule applies.
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return isNonPublicV4(v4(g6, g7));
  // 64:ff9b::/96 (NAT64): embedded IPv4; 64:ff9b:1::/48 is for local use.
  if (g0 === 0x64 && g1 === 0xff9b) {
    if (g2 === 1) return true;
    if (g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return isNonPublicV4(v4(g6, g7));
  }
  // 2002::/16 (6to4): IPv4 in bits 16–47.
  if (g0 === 0x2002) return isNonPublicV4(v4(g1, g2));
  // 2001::/23 (IANA special-purpose blocks: Teredo, ORCHID, benchmarking etc.) and 2001:db8::/32 (documentation).
  if (g0 === 0x2001 && (g1 < 0x0200 || g1 === 0x0db8)) return true;
  // 3fff::/20 (documentation, RFC 9637) and 5f00::/16 (SRv6 SIDs, RFC 9602): not routable on the public internet.
  if (g0 === 0x3fff && g1 < 0x1000) return true;
  if (g0 === 0x5f00) return true;
  // 100::/64 (discard).
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  if ((g0 & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((g0 & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((g0 & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local, obsolete)
  if ((g0 & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  return false;
}

/** true if the IP (v4 or v6, as text) is not a routable public address. Text that is not an IP counts as private (fails closed). */
export function isPrivateAddress(ip: string): boolean {
  const text = ip.trim().replace(/^\[|\]$/g, "");
  const v4 = parseIPv4(text);
  if (v4 !== null) return isNonPublicV4(v4);
  const v6 = parseIPv6(text);
  if (v6) return isNonPublicV6(v6);
  return true;
}

// ---------------------------------------------------------------- policy

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface NetworkPolicy {
  /** Blocks private destinations (by name, by literal IP and by the IP resolved at connection time). */
  blockPrivate: boolean;
  /** If not empty, only these hosts (and subdomains) are allowed. */
  allowedHosts: string[];
  blockedHosts: string[];
  allowHttpsDowngrade: boolean;
  /** Some destination restriction is active: network failure messages become generic. */
  restricted: boolean;
  /** Resolves names at connection time (injectable in tests). */
  resolver: Resolver;
  /** Decides whether a RESOLVED IP is private (injectable in tests; literal IPs always use isPrivateAddress). */
  isPrivateResolved: (ip: string) => boolean;
}

export interface PolicyHooks {
  resolver?: Resolver;
  isPrivateResolved?: (ip: string) => boolean;
}

const defaultResolver: Resolver = async (hostname) => {
  const all = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return all.map((a) => ({ address: a.address, family: a.family }));
};

function truthy(value: string | undefined): boolean {
  const v = effectiveEnv(value)?.toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

/**
 * Canonical form of a host name for comparison with lists: lowercase, without brackets, without trailing dots
 * (all of them: "localhost.." equals "localhost") and with IDN in punycode, as the URL parser does ("bücher.de" becomes
 * "xn--bcher-kva.de"). Returns null for an invalid name or one with an empty label (e.g. "a..b"), which must be refused.
 */
export function canonicalHost(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (s === "" || s.includes("..") || s.startsWith(".")) return null;
  if (s.includes(":")) return s; // IPv6 literal
  const ascii = domainToASCII(s);
  return ascii === "" ? null : ascii;
}

/** Comma/space-separated list: accepts `example.com`, `.example.com`, `*.example.com`, `https://example.com/x` and `example.com:8080` (port ignored). */
export function parseHostList(raw: string | undefined): string[] {
  const value = effectiveEnv(raw);
  if (!value) return [];
  const out: string[] = [];
  for (const token of value.split(/[\s,]+/)) {
    let item = token.trim().toLowerCase();
    if (!item) continue;
    item = item.replace(/^[a-z][a-z0-9+.-]*:\/\//, "").replace(/[/?#].*$/, "");
    const bracket = /^\[([^\]]*)\](?::\d+)?$/.exec(item);
    if (bracket) item = bracket[1] ?? "";
    else if (item.split(":").length === 2) item = item.split(":")[0] ?? "";
    const host = canonicalHost(item.replace(/^\*?\./, ""));
    if (host) out.push(host);
  }
  return out;
}

export function readNetworkPolicy(env: NodeJS.ProcessEnv = process.env, hooks: PolicyHooks = {}): NetworkPolicy {
  const blockPrivate = truthy(env[BLOCK_PRIVATE_ENV]);
  const allowedHosts = parseHostList(env[ALLOWED_HOSTS_ENV]);
  const blockedHosts = parseHostList(env[BLOCKED_HOSTS_ENV]);
  return {
    blockPrivate,
    allowedHosts,
    blockedHosts,
    allowHttpsDowngrade: truthy(env[ALLOW_DOWNGRADE_ENV]),
    restricted: blockPrivate || allowedHosts.length > 0 || blockedHosts.length > 0,
    resolver: hooks.resolver ?? defaultResolver,
    isPrivateResolved: hooks.isPrivateResolved ?? isPrivateAddress,
  };
}


function matchesHostList(host: string, list: string[]): boolean {
  return list.some((entry) => host === entry || host.endsWith(`.${entry}`));
}

function isLocalName(host: string): boolean {
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "local" ||
    host.endsWith(".local") ||
    host === "internal" ||
    host.endsWith(".internal")
  );
}

/**
 * Validates the destination by what is in the URL itself (name and literal IP). Called on EVERY redirect hop.
 * DNS resolution is validated separately, at connection time (see getGuardedLookup).
 */
export function checkDestination(url: URL, policy: NetworkPolicy): void {
  if (!policy.restricted) return;
  const host = canonicalHost(url.hostname);
  // A name with an empty label ("localhost..", "a..b") has no canonical form: refused (prevents dodging the lists via a proxy).
  if (host === null) throw blockedError();
  if (policy.allowedHosts.length > 0 && !matchesHostList(host, policy.allowedHosts)) throw blockedError();
  if (policy.blockedHosts.length > 0 && matchesHostList(host, policy.blockedHosts)) throw blockedError();
  if (policy.blockPrivate) {
    if (isLocalName(host)) throw blockedError();
    if (net.isIP(host) !== 0 && isPrivateAddress(host)) throw blockedError();
  }
}

// ---------------------------------------------------------------- guarded lookup (DNS rebinding)

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | dns.LookupAddress[], family?: number) => void;
export type GuardedLookup = (hostname: string, options: dns.LookupOptions, callback: LookupCallback) => void;

const lookupCache = new WeakMap<Resolver, WeakMap<(ip: string) => boolean, GuardedLookup>>();
const lookupIds = new WeakMap<GuardedLookup, number>();
let nextLookupId = 1;

/** Stable identifier of a lookup (for cache keys). */
export function lookupId(lookup: GuardedLookup): number {
  let id = lookupIds.get(lookup);
  if (id === undefined) {
    id = nextLookupId++;
    lookupIds.set(lookup, id);
  }
  return id;
}

/**
 * Lookup for undici's `connect`: resolves the name, refuses the connection if ANY returned address is
 * private and returns only the already validated addresses, which are the ones the connection uses (no second resolution).
 */
export function getGuardedLookup(policy: NetworkPolicy): GuardedLookup {
  const { resolver, isPrivateResolved } = policy;
  let byPrivate = lookupCache.get(resolver);
  if (!byPrivate) {
    byPrivate = new WeakMap();
    lookupCache.set(resolver, byPrivate);
  }
  const cached = byPrivate.get(isPrivateResolved);
  if (cached) return cached;

  const lookup: GuardedLookup = (hostname, options, callback) => {
    resolver(hostname).then(
      (addresses) => {
        if (addresses.length === 0) {
          callback(Object.assign(new Error("no addresses"), { code: "ENOTFOUND" }) as NodeJS.ErrnoException);
          return;
        }
        if (addresses.some((a) => isPrivateResolved(a.address))) {
          callback(Object.assign(new Error("destination blocked"), { code: BLOCKED_CODE }) as NodeJS.ErrnoException);
          return;
        }
        const wanted = options?.family === 4 || options?.family === 6 ? options.family : 0;
        const usable = wanted ? addresses.filter((a) => a.family === wanted) : addresses;
        if (usable.length === 0) {
          callback(Object.assign(new Error("no addresses"), { code: "ENOTFOUND" }) as NodeJS.ErrnoException);
          return;
        }
        if (options?.all) callback(null, usable.map((a) => ({ address: a.address, family: a.family })));
        else callback(null, usable[0]!.address, usable[0]!.family);
      },
      (err: unknown) => callback(err as NodeJS.ErrnoException),
    );
  };
  byPrivate.set(isPrivateResolved, lookup);
  return lookup;
}

const guardedAgents = new Map<GuardedLookup, Agent>();

/** Direct Agent (no proxy) whose connect uses the guarded lookup. */
export function getGuardedAgent(lookup: GuardedLookup): Dispatcher {
  let agent = guardedAgents.get(lookup);
  if (!agent) {
    agent = new Agent({ connect: { lookup: lookup as unknown as net.LookupFunction } });
    guardedAgents.set(lookup, agent);
  }
  return agent;
}

/** Closes the cached guarded agents (used in tests). */
export async function closeGuardedAgents(): Promise<void> {
  const all = [...guardedAgents.values()];
  guardedAgents.clear();
  await Promise.all(all.map((a) => a.destroy()));
}
