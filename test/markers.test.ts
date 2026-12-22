import { describe, expect, it } from "vitest";
import { planGroups, renderBatchText, truncateInline } from "../src/batch-plan.js";
import type { BatchItem, BatchStructured } from "../src/batch-types.js";
import * as markers from "../src/markers.js";
import { SiteIndexInputSchema } from "../src/schemas/site-index-input.js";
import { handleSiteIndex } from "../src/site-index.js";
import { outlineTruncationNotice, parseHeadings } from "../src/stages/outline.js";
import { truncationMarker } from "../src/stages/postprocess.js";
import { searchDocument } from "../src/stages/search.js";
import { neutralizeBody, untrustedNotice } from "../src/untrusted.js";

const ZWSP = "\u200b";

const ok = (n: number): BatchItem => ({
  url: `https://ex.com/p${n}`,
  final_url: null,
  slug: `ex.com_p${n}`,
  status: "ok",
  title: `Page ${n}`,
  source: "html",
  total_chars: 100 + n,
  saved_path: `/tmp/out/ex.com_p${n}.md`,
  error: null,
});
const err = (n: number): BatchItem => ({
  url: `https://bad.test/e${n}`,
  final_url: null,
  slug: `bad.test_e${n}`,
  status: "error",
  title: null,
  source: null,
  total_chars: null,
  saved_path: null,
  error: `HTTP ${500 + n}`,
});

function batch(over: Partial<BatchStructured>): BatchStructured {
  const items = over.items ?? [ok(1), ok(2), err(1)];
  return {
    dispatch: "saved",
    total: items.length,
    succeeded: items.filter((i) => i.status === "ok").length,
    failed: items.filter((i) => i.status === "error").length,
    output_dir: "/tmp/out",
    objective: null,
    items,
    groups: [],
    ...over,
  };
}

/** Removes every envelope (open delimiter to close delimiter, inclusive): what is left was written by the server. */
function outsideEnvelope(text: string): string[] {
  return text
    .replace(/<<<WEB2MD_UNTRUSTED_CONTENT id=[^\n]*\n[\s\S]*?<<<END_WEB2MD_UNTRUSTED_CONTENT id=[^\n]*>>>/g, "")
    .split("\n");
}

/**
 * Pure data lines: list entries and quotes that only carry quoted fields/paths, the user's objective or the
 * fallback "(no objective given ...)" quote. The prompt template quote is NOT exempt (it is a marker).
 */
function isDataLine(line: string): boolean {
  if (line.startsWith("- ")) return true;
  if (line === ">" || line.startsWith("> ")) return !line.startsWith(`> ${markers.SUBAGENT_PROMPT_START.text}`);
  return false;
}

/** Server lines deliberately not treated as markers, with the reason. Keep empty unless a line truly must be exempt. */
const EXEMPT: ReadonlyMap<string, string> = new Map();

async function serverOutput(): Promise<string[]> {
  const texts: string[] = [];
  // batch: saved
  texts.push(renderBatchText(batch({ dispatch: "saved" }), []));
  // batch: inline, with a truncated document and failures
  const long = "x".repeat(500);
  const cut = truncateInline(long, 100, "/tmp/out/ex.com_p1.md");
  expect(cut.marker).not.toBeNull();
  texts.push(
    renderBatchText(batch({ dispatch: "inline" }), [
      { slug: "ex.com_p1", url: "https://ex.com/p1", text: cut.text, marker: cut.marker },
      { slug: "ex.com_p2", url: "https://ex.com/p2", text: "short", marker: null },
    ]),
  );
  // batch: subagents, with objective (and without) and failures
  const items = [ok(1), ok(2), ok(3), err(1)];
  const groups = planGroups(items, 2);
  texts.push(renderBatchText(batch({ dispatch: "subagents", items, groups, objective: "compare\n\nthe prices" }), []));
  texts.push(renderBatchText(batch({ dispatch: "subagents", items, groups }), []));
  // fetch pagination marker
  texts.push(truncationMarker(0, 10, 100));
  // search notices: no results, first result cut, fewer results shown
  const md = "# Intro\n\nalpha beta gamma\n\n## Setup\n\n" + "alpha ".repeat(200) + "\n\n## Usage\n\nalpha usage\n";
  const headings = parseHeadings(md);
  const base = { maxResults: 5, base: 0, prefix: "" };
  const none = searchDocument(md, headings, { ...base, query: "zzzz", maxChars: 10_000 });
  const first = searchDocument(md, headings, { ...base, query: "alpha", maxChars: 200 });
  const fewer = searchDocument(md, headings, { ...base, query: "alpha", maxChars: 1300 });
  for (const outcome of [none, first, fewer]) {
    expect(outcome.notice).toBeDefined();
    texts.push(outcome.notice!);
  }
  expect(new Set([none.notice, first.notice, fewer.notice]).size).toBe(3);
  // search result headers (they go inside the envelope, but a page must not be able to imitate them)
  for (const line of fewer.text.split("\n")) if (line.startsWith("[")) texts.push(line);
  // outline notice
  texts.push(outlineTruncationNotice(3, 9));
  // site index: links truncated + paginated
  const llms = "# T\n\n## S\n\n" + Array.from({ length: 520 }, (_, i) => `- [p${i}](/p${i})`).join("\n") + "\n";
  const fetchImpl = (async () => new Response(llms, { status: 200, headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
  const site = await handleSiteIndex(SiteIndexInputSchema.parse({ url: "https://ex.com/", max_chars: 500 }), {
    fetchOpts: { fetchImpl },
    save: async () => "/tmp/out/ex.com_llms.txt.md",
  });
  texts.push((site.content[0] as { text: string }).text);
  // untrusted notice
  texts.push(untrustedNotice("0123abcd"));
  return texts;
}

describe("drift guard: every line the server writes outside the envelope is recognized as a marker", () => {
  it("neutralizeBody(line) === ZWSP + line for each non-data server line", async () => {
    const lines = (await serverOutput()).flatMap(outsideEnvelope);
    const checked = lines.filter((l) => l.trim() !== "" && l !== "---" && !isDataLine(l) && !EXEMPT.has(l));
    // the generated output covers every kind of server line (sanity check of the generator itself)
    for (const m of Object.values(markers)) {
      if (m === markers.SUBAGENT_PROMPT_START) continue; // written as a "> " quote, checked below
      expect(checked.some((l) => l.startsWith(m.text)), m.text).toBe(true);
    }
    expect(lines.some((l) => l.startsWith(`> ${markers.SUBAGENT_PROMPT_START.text}`))).toBe(true);
    for (const line of checked) expect(neutralizeBody(line), line).toBe(ZWSP + line);
  });

  it("every exported marker is a ServerMarker (untrusted.ts detects every export)", () => {
    for (const [name, m] of Object.entries(markers)) {
      expect(typeof m.text, name).toBe("string");
      expect(m.text.length, name).toBeGreaterThan(0);
    }
  });
});
