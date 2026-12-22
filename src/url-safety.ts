/**
 * Allowlist of schemes for everything the conversion emits as href/src.
 *
 * The functions receive the ALREADY RESOLVED URL (output of `ctx.resolveUrl`, which uses
 * `new URL(value, base)`): the WHATWG URL parser removes tabs, line breaks and
 * leading C0 controls before extracting the scheme, so `java&#9;script:`,
 * `\x01javascript:` and `JaVaScRiPt:` already arrive here as `javascript:` and fall
 * outside the allowlist. A value that is not a valid absolute URL is discarded (the
 * only exception is `#x` fragments, which have no scheme).
 */

const LINK_SCHEMES = new Set(["http:", "https:", "mailto:", "tel:"]);
const MEDIA_SCHEMES = new Set(["http:", "https:"]);
const DATA_IMAGE_RE = /^data:image\/[a-z0-9.+-]+[;,]/i;

function parseAbsolute(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** Safe href (http, https, mailto, tel or fragment) or null if the link must be discarded. */
export function safeLinkHref(resolved: string): string | null {
  const v = resolved.trim();
  if (v === "") return null;
  if (v.startsWith("#")) return v;
  const u = parseAbsolute(v);
  return u && LINK_SCHEMES.has(u.protocol) ? v : null;
}

/** Safe URL for video/audio/iframe (http/https only) or null. */
export function safeMediaUrl(resolved: string): string | null {
  const v = resolved.trim();
  const u = v === "" ? null : parseAbsolute(v);
  return u && MEDIA_SCHEMES.has(u.protocol) ? v : null;
}

/** Safe src for images: http/https or `data:image/*`; anything else becomes null. */
export function safeImageSrc(resolved: string): string | null {
  const v = resolved.trim();
  if (v === "") return null;
  if (DATA_IMAGE_RE.test(v)) return v;
  const u = parseAbsolute(v);
  return u && MEDIA_SCHEMES.has(u.protocol) ? v : null;
}
