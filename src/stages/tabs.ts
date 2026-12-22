/**
 * Tab groups ("npm / pnpm / yarn", "Windows / macOS / Linux") on documentation sites.
 *
 * Without special handling, the HTML loses information: inactive tabs come with `hidden` (Docusaurus, Starlight) and
 * disappear in cleanDom, and the labels become a stray line or a list of links, detached from the blocks.
 * `normalizeTabs` runs BEFORE cleaning and rewrites each recognized group as a sequence of
 * panels, each preceded by a bold paragraph with the tab label:
 *
 *   **npm**
 *   ```sh ... ```
 *   **yarn**
 *   ```sh ... ```
 *
 * Recognized:
 *  - generic ARIA (`[role=tablist]` + `[role=tab]` + `[role=tabpanel]`): Docusaurus, Starlight etc.;
 *  - VitePress (`.vp-code-group`);
 *  - MkDocs Material (`.tabbed-set`).
 *
 * Conservative: if labels and panels do not match one to one, the group is left untouched. Nested groups are
 * handled from the innermost to the outermost.
 */

const MAX_SCOPE_DEPTH = 4;

function compactText(el: Element): string {
  return (el.textContent ?? "").replace(/\s+/g, " ").trim();
}

function labelOf(el: Element): string {
  return compactText(el) || (el.getAttribute("data-title") ?? el.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
}

/** Direct children of `el` that match `selector` (without `:scope`, which jsdom does not always resolve). */
function childrenMatching(el: Element, selector: string): Element[] {
  const out: Element[] = [];
  for (let n = el.firstElementChild; n; n = n.nextElementSibling) if (n.matches(selector)) out.push(n);
  return out;
}

/** Reveals the panel and inserts the tab label right before it. */
function labelPanel(panel: Element, label: string): void {
  panel.removeAttribute("hidden");
  if (panel.getAttribute("aria-hidden") === "true") panel.removeAttribute("aria-hidden");
  panel.removeAttribute("role"); // an outer group can no longer take this panel as its own
  if (!label || !panel.parentNode) return;
  const doc = panel.ownerDocument;
  const p = doc.createElement("p");
  const strong = doc.createElement("strong");
  strong.textContent = label;
  p.appendChild(strong);
  panel.parentNode.insertBefore(p, panel);
}

// ------------------------------------------------------------------- ARIA

/** Panel of each tab: by `aria-controls`, by `aria-labelledby` or, with equal counts, by position. */
function pairAria(tabs: Element[], panels: Element[]): Element[] | null {
  const used = new Set<Element>();
  const paired: Element[] = [];
  for (let i = 0; i < tabs.length; i++) {
    const tab = tabs[i]!;
    const controls = tab.getAttribute("aria-controls");
    const tabId = tab.getAttribute("id");
    let panel: Element | undefined = controls ? panels.find((p) => p.getAttribute("id") === controls) : undefined;
    if (!panel && tabId) panel = panels.find((p) => (p.getAttribute("aria-labelledby") ?? "").split(/\s+/).includes(tabId));
    if (!panel && panels.length === tabs.length) panel = panels[i];
    if (!panel || used.has(panel)) return null;
    used.add(panel);
    paired.push(panel);
  }
  return paired;
}

function normalizeAriaTabs(doc: Document): void {
  // Reverse order: the inner groups (which come later in the document) are resolved first.
  const lists = Array.from(doc.querySelectorAll('[role="tablist"]')).reverse();
  for (const list of lists) {
    if (!doc.contains(list)) continue;
    const tabs = Array.from(list.querySelectorAll('[role="tab"]'));
    if (tabs.length === 0) continue;

    let panels: Element[] = [];
    let scope: Element | null = list.parentElement;
    for (let depth = 0; scope && depth < MAX_SCOPE_DEPTH; depth++, scope = scope.parentElement) {
      panels = Array.from(scope.querySelectorAll('[role="tabpanel"]')).filter((p) => !list.contains(p));
      if (panels.length >= tabs.length) break;
    }
    if (panels.length < tabs.length) continue;

    const paired = pairAria(tabs, panels);
    if (!paired) continue;
    paired.forEach((panel, i) => labelPanel(panel, labelOf(tabs[i]!)));
    list.remove();
  }
}

// ----------------------------------------------------- groups by position

interface PositionalGroup {
  /** Container of the group. */
  group: string;
  /** Direct child of the group that contains the labels. */
  labels: string;
  /** Label of each tab, inside `labels`. */
  label: string;
  /** Direct child of the group that contains the panels. */
  panels: string;
  /** Panel of each tab, inside `panels`. */
  panel: string;
}

const POSITIONAL_GROUPS: PositionalGroup[] = [
  { group: ".vp-code-group", labels: ".tabs", label: "label", panels: ".blocks", panel: "*" },
  { group: ".tabbed-set", labels: ".tabbed-labels", label: "label", panels: ".tabbed-content", panel: ".tabbed-block" },
];

function normalizePositionalTabs(doc: Document, spec: PositionalGroup): void {
  const groups = Array.from(doc.querySelectorAll(spec.group)).reverse();
  for (const group of groups) {
    if (!doc.contains(group)) continue;
    const labelBox = childrenMatching(group, spec.labels)[0];
    const panelBox = childrenMatching(group, spec.panels)[0];
    if (!labelBox || !panelBox) continue;
    const labels = childrenMatching(labelBox, spec.label);
    const panels = childrenMatching(panelBox, spec.panel);
    if (labels.length === 0 || labels.length !== panels.length) continue;

    panels.forEach((panel, i) => labelPanel(panel, labelOf(labels[i]!)));
    labelBox.remove();
    for (const input of childrenMatching(group, 'input[type="radio" i]')) input.remove();
  }
}

/** Step 3 (before cleanDom removes `hidden`/`button`): rewrites tab groups as labelled panels. */
export function normalizeTabs(doc: Document): void {
  normalizeAriaTabs(doc);
  for (const spec of POSITIONAL_GROUPS) normalizePositionalTabs(doc, spec);
}
