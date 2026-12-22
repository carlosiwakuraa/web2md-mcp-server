/**
 * robots.txt (RFC 9309), only what the crawl needs: groups by User-agent, Allow/Disallow rules with
 * `*` and `$` wildcards, Crawl-delay (common extension) and Sitemap lines. Pure, no I/O.
 *
 * Group selection: if any group names one of this server's tokens (ROBOTS_AGENT_TOKENS), the rules of all
 * those groups apply; otherwise, those of the `User-agent: *` groups; with neither, everything is allowed.
 * Rule decision: the longest pattern that matches path+query wins; a tie between Allow and Disallow
 * favors Allow. An empty `Disallow:` forbids nothing. /robots.txt is always allowed.
 */
import { ROBOTS_AGENT_TOKENS } from "./constants.js";

interface Rule {
  allow: boolean;
  /** Length of the original pattern (priority). */
  length: number;
  /** Literal parts between the `*` (normalized percent-encoding). */
  segments: string[];
  /** Pattern ending in `$`: the last part must match at the end. */
  anchored: boolean;
}

export interface RobotsRules {
  /** true if the URL may be fetched. */
  isAllowed(url: URL): boolean;
  /** URLs of the `Sitemap:` lines (all of them, in order; they may be from another origin). */
  sitemaps: string[];
  /** Crawl-delay of the chosen group, in seconds, or null. */
  crawlDelaySec: number | null;
}

/** Everything allowed (robots.txt missing, 4xx or in a non-text format). */
export const ALLOW_ALL: RobotsRules = { isAllowed: () => true, sitemaps: [], crawlDelaySec: null };
/** Everything forbidden (robots.txt unreachable due to a server error: RFC 9309 says to assume a full disallow). */
export const DISALLOW_ALL: RobotsRules = {
  isAllowed: (url) => url.pathname === "/robots.txt",
  sitemaps: [],
  crawlDelaySec: null,
};

/**
 * robots.txt pattern -> literal parts between the `*` (trailing `$` = end). Matching is done by
 * `matchRule`, in linear time: no RegExp, because the pattern comes from an untrusted site and repeated
 * `.*` has catastrophic backtracking (ReDoS) on the main thread.
 */
function compilePattern(pattern: string): { segments: string[]; anchored: boolean } {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  return { segments: body.split(/\*+/).map(normalizeEncoding), anchored };
}

/**
 * Does the target match the rule? The first part must be a prefix; the middle ones are searched from left to
 * right (the leftmost choice is always safe with `*`); with `$`, the last one must finish at the end.
 * Cost O(target x parts) with indexOf, no backtracking.
 */
export function matchRule(rule: { segments: string[]; anchored: boolean }, target: string): boolean {
  const { segments, anchored } = rule;
  const first = segments[0]!;
  if (!target.startsWith(first)) return false;
  if (segments.length === 1) return !anchored || target.length === first.length;
  let pos = first.length;
  const lastIndex = segments.length - 1;
  for (let i = 1; i < lastIndex; i++) {
    const at = target.indexOf(segments[i]!, pos);
    if (at === -1) return false;
    pos = at + segments[i]!.length;
  }
  const last = segments[lastIndex]!;
  if (!anchored) return target.indexOf(last, pos) !== -1;
  return target.length - last.length >= pos && target.endsWith(last);
}

/** Normalizes percent-encoding to compare pattern and URL the same way (uppercase hex). */
function normalizeEncoding(value: string): string {
  return value.replace(/%[0-9a-f]{2}/gi, (m) => m.toUpperCase());
}

interface Group {
  agents: string[];
  rules: Rule[];
  crawlDelaySec: number | null;
}

export function parseRobots(text: string, agentTokens: readonly string[] = ROBOTS_AGENT_TOKENS): RobotsRules {
  const groups: Group[] = [];
  const sitemaps: string[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (key === "user-agent") {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], crawlDelaySec: null };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (key === "sitemap") {
      if (value) sitemaps.push(value);
      continue;
    }
    if (!current) continue; // rule before any User-agent: ignored
    if (key === "allow" || key === "disallow") {
      if (!value) continue; // empty "Disallow:" = no restriction
      current.rules.push({ allow: key === "allow", length: value.length, ...compilePattern(value) });
    } else if (key === "crawl-delay") {
      const n = Number(value);
      if (Number.isFinite(n) && n >= 0) current.crawlDelaySec = n;
    }
  }

  const tokens = agentTokens.map((t) => t.toLowerCase());
  let chosen = groups.filter((g) => g.agents.some((a) => tokens.includes(a)));
  if (chosen.length === 0) chosen = groups.filter((g) => g.agents.includes("*"));
  const rules = chosen.flatMap((g) => g.rules);
  const delays = chosen.map((g) => g.crawlDelaySec).filter((d): d is number => d !== null);

  return {
    sitemaps,
    crawlDelaySec: delays.length > 0 ? Math.max(...delays) : null,
    isAllowed(url: URL): boolean {
      if (url.pathname === "/robots.txt") return true;
      const target = normalizeEncoding(url.pathname + url.search);
      let best: Rule | null = null;
      for (const rule of rules) {
        if (!matchRule(rule, target)) continue;
        if (!best || rule.length > best.length || (rule.length === best.length && rule.allow && !best.allow)) {
          best = rule;
        }
      }
      return best === null || best.allow;
    },
  };
}
