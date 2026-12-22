/**
 * robots.txt (RFC 9309), só o necessário para o crawl: grupos por User-agent, regras Allow/Disallow com
 * curingas `*` e `$`, Crawl-delay (extensão comum) e linhas Sitemap. Puro, sem I/O.
 *
 * Escolha do grupo: se algum grupo nomeia um dos tokens deste servidor (ROBOTS_AGENT_TOKENS), valem as
 * regras de todos esses grupos; senão, as dos grupos `User-agent: *`; sem nenhum dos dois, tudo é permitido.
 * Decisão por regra: vence o padrão mais longo que casa com caminho+query; empate entre Allow e Disallow
 * favorece Allow. `Disallow:` vazio não proíbe nada. /robots.txt é sempre permitido.
 */
import { ROBOTS_AGENT_TOKENS } from "./constants.js";

interface Rule {
  allow: boolean;
  /** Tamanho do padrão original (prioridade). */
  length: number;
  /** Partes literais entre os `*` (percent-encoding normalizado). */
  segments: string[];
  /** Padrão terminado em `$`: a última parte precisa casar no fim. */
  anchored: boolean;
}

export interface RobotsRules {
  /** true se a URL pode ser buscada. */
  isAllowed(url: URL): boolean;
  /** URLs das linhas `Sitemap:` (todas, na ordem; podem ser de outra origem). */
  sitemaps: string[];
  /** Crawl-delay do grupo escolhido, em segundos, ou null. */
  crawlDelaySec: number | null;
}

/** Tudo permitido (robots.txt ausente, 4xx ou num formato que não é texto). */
export const ALLOW_ALL: RobotsRules = { isAllowed: () => true, sitemaps: [], crawlDelaySec: null };
/** Tudo proibido (robots.txt inacessível por erro do servidor: o RFC 9309 manda supor proibição total). */
export const DISALLOW_ALL: RobotsRules = {
  isAllowed: (url) => url.pathname === "/robots.txt",
  sitemaps: [],
  crawlDelaySec: null,
};

/**
 * Padrão do robots.txt -> partes literais entre os `*` (`$` final = fim). O casamento é feito por
 * `matchRule`, em tempo linear: nada de RegExp, porque o padrão vem de um site não confiável e `.*`
 * repetido tem backtracking catastrófico (ReDoS) na thread principal.
 */
function compilePattern(pattern: string): { segments: string[]; anchored: boolean } {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  return { segments: body.split(/\*+/).map(normalizeEncoding), anchored };
}

/**
 * O alvo casa com a regra? A primeira parte precisa ser prefixo; as do meio são procuradas da esquerda para
 * a direita (a escolha mais à esquerda é sempre segura com `*`); com `$`, a última precisa terminar no fim.
 * Custo O(alvo x partes) com indexOf, sem retrocesso.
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

/** Normaliza percent-encoding para comparar padrão e URL do mesmo jeito (hex em maiúsculas). */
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
    if (!current) continue; // regra antes de qualquer User-agent: ignorada
    if (key === "allow" || key === "disallow") {
      if (!value) continue; // "Disallow:" vazio = sem restrição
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
