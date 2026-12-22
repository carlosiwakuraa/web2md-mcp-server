import type TurndownService from "turndown";
import { collapseLineBreaks } from "../text-util.js";
import type { RuleRegistrar } from "../types.js";
import { safeMediaUrl } from "../url-safety.js";

/**
 * "Embedded" elements:
 *  - details/summary, sup/sub/kbd/mark -> embedded HTML (no Markdown equivalent)
 *  - video/audio/iframe -> link `[Video: title](src)`
 */

export interface MediaInfo {
  label: "Video" | "Audio" | "Iframe";
  title: string;
  href: string;
}

const NO_TITLE = "untitled";

const VIDEO_HOSTS =
  /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|vimeo\.com|dailymotion\.com|twitch\.tv|wistia\.(com|net)|loom\.com|vidyard\.com|streamable\.com|brightcove\.net|jwplatform\.com|jwplayer\.com|bitchute\.com|rumble\.com|peertube\.[a-z]+|ted\.com|facebook\.com|fb\.watch)$/i;
const AUDIO_HOSTS = /(^|\.)(open\.spotify\.com|spotify\.com|soundcloud\.com|bandcamp\.com|anchor\.fm|podbean\.com|buzzsprout\.com|mixcloud\.com)$/i;

const FALLBACK_TEXT = /your browser|seu navegador|not support|n[aã]o suporta|enable javascript|download the|baixe/i;

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function firstAttr(el: Element, names: string[]): string {
  for (const n of names) {
    const v = el.getAttribute(n);
    if (v && v.trim()) return v.trim();
  }
  return "";
}

function isUsableUrl(raw: string): boolean {
  if (!raw) return false;
  const lower = raw.trim().toLowerCase();
  return !(lower === "about:blank" || lower.startsWith("javascript:") || lower.startsWith("data:") || lower.startsWith("blob:"));
}

function findSrc(el: Element): string {
  const direct = firstAttr(el, ["src", "data-src", "data-lazy-src", "data-original"]);
  if (isUsableUrl(direct)) return direct;
  if (el.nodeName.toLowerCase() !== "iframe") {
    const sources = el.querySelectorAll("source");
    for (let i = 0; i < sources.length; i++) {
      const s = firstAttr(sources[i]!, ["src", "data-src"]);
      if (isUsableUrl(s)) return s;
    }
  }
  return "";
}

function findTitle(el: Element): string {
  const attr = firstAttr(el, ["title", "aria-label", "data-title"]);
  if (attr) return collapse(attr);
  const track = el.querySelector("track[label]");
  if (track) {
    const l = collapse(track.getAttribute("label") ?? "");
    if (l) return l;
  }
  // Inner text is a fallback ("Your browser does not support video"): only useful if it looks like a title.
  const inner = collapse(el.textContent ?? "");
  if (inner && inner.length <= 80 && !FALLBACK_TEXT.test(inner)) return inner;
  return NO_TITLE;
}

function labelFor(el: Element, href: string): MediaInfo["label"] {
  const tag = el.nodeName.toLowerCase();
  if (tag === "video") return "Video";
  if (tag === "audio") return "Audio";
  try {
    const u = new URL(href);
    if (VIDEO_HOSTS.test(u.hostname) || /(^|\.)player\./i.test(u.hostname) || /\/player\b/i.test(u.pathname)) return "Video";
    if (AUDIO_HOSTS.test(u.hostname)) return "Audio";
  } catch {
    /* relative/invalid URL: Iframe */
  }
  return "Iframe";
}

/** Describes a video/audio/iframe, or null when there is no usable URL. */
export function mediaInfo(el: Element, resolveUrl: (raw: string) => string): MediaInfo | null {
  const raw = findSrc(el);
  if (!raw) return null;
  // Allowlist (http/https) on the resolved URL: `java\tscript:`, `data:`, `file:` etc. do not pass.
  const href = safeMediaUrl(resolveUrl(raw));
  if (!href) return null;
  return { label: labelFor(el, href), title: findTitle(el), href };
}

function escapeLinkText(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/([[\]])/g, "\\$1");
}

function encodeDestination(url: string): string {
  return url.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/</g, "%3C").replace(/>/g, "%3E");
}

export function formatMediaLink(info: MediaInfo): string {
  const label = info.title === NO_TITLE ? info.label : `${info.label}: ${escapeLinkText(info.title)}`;
  return `[${label}](${encodeDestination(info.href)})`;
}

/** Converts `summary` to a single line, without block Markdown. */
function oneLine(s: string): string {
  return collapseLineBreaks(s).trim();
}

function isInsideDetails(node: Node): boolean {
  const p = node.parentNode;
  return !!p && p.nodeName.toLowerCase() === "details";
}

export const registerEmbeddedRules: RuleRegistrar = (td: TurndownService, ctx) => {
  // sup, sub, kbd, mark: embedded HTML with the inner content already converted (inline Markdown).
  td.addRule("web2md-inline-html", {
    filter: ["sup", "sub", "kbd", "mark"],
    replacement: (content, node) => {
      if (!content.trim()) return "";
      const tag = node.nodeName.toLowerCase();
      return `<${tag}>${content}</${tag}>`;
    },
  });

  td.addRule("web2md-summary", {
    filter: (node) => node.nodeName.toLowerCase() === "summary" && isInsideDetails(node),
    replacement: (content) => {
      const text = oneLine(content);
      return text ? `\n\n<summary>${text}</summary>\n\n` : "";
    },
  });

  td.addRule("web2md-details", {
    filter: "details",
    replacement: (content, node) => {
      const open = (node as Element).hasAttribute("open") ? " open" : "";
      let body = content.trim();
      if (!body) return "";
      if (!body.startsWith("<summary>")) body = `<summary>Details</summary>\n\n${body}`;
      return `\n\n<details${open}>\n${body}\n\n</details>\n\n`;
    },
  });

  td.addRule("web2md-media", {
    filter: ["video", "audio", "iframe"],
    replacement: (content, node) => {
      const info = mediaInfo(node as Element, (raw) => ctx.resolveUrl(raw));
      if (info) return `\n\n${formatMediaLink(info)}\n\n`;
      // No src: discards the element, but preserves the inner fallback text.
      const text = content.trim();
      return text ? `\n\n${text}\n\n` : "";
    },
  });
};
