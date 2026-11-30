// Accessibility-tree-style page outline with refs.

import { frameDoc, isA, winOf } from "./dom.js";
import { refFor } from "./refs.js";

export interface Entry {
  depth: number;
  /** Element entries have a role; text entries have role "text". */
  role: string;
  name: string;
  attrs: string[];
  el: Element;
  interactive: boolean;
}

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "META", "LINK", "HEAD", "BASE", "TITLE"]);

const INTERACTIVE_ROLES = new Set([
  "link", "button", "textbox", "searchbox", "checkbox", "radio", "combobox", "listbox", "option",
  "slider", "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "clickable",
]);

/** Roles whose children are summarized by the element's own name instead of being walked. */
const LEAF_ROLES = new Set([
  "link", "button", "heading", "textbox", "searchbox", "checkbox", "radio", "img", "option", "slider",
  "spinbutton", "switch", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "clickable", "combobox", "canvas",
]);

const NAME_FROM_CONTENT = new Set([
  "link", "button", "heading", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "treeitem",
  "clickable", "checkbox", "radio", "switch",
]);

const clean = (s: string | null | undefined, max = 100): string => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

export function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role");
  if (explicit && explicit !== "presentation" && explicit !== "none") return explicit.split(/\s+/)[0];
  const tag = el.tagName.toLowerCase();
  switch (tag) {
    case "a":
      return el.hasAttribute("href") ? "link" : null;
    case "button":
    case "summary":
      return "button";
    case "input": {
      const t = (el as HTMLInputElement).type;
      if (t === "hidden") return null;
      if (["button", "submit", "reset", "image", "file"].includes(t)) return "button";
      if (t === "checkbox") return el.getAttribute("role") === "switch" ? "switch" : "checkbox";
      if (t === "radio") return "radio";
      if (t === "range") return "slider";
      if (t === "number") return "spinbutton";
      if (t === "search") return "searchbox";
      return "textbox";
    }
    case "textarea":
      return "textbox";
    case "select": {
      const s = el as HTMLSelectElement;
      return s.multiple || s.size > 1 ? "listbox" : "combobox";
    }
    case "option":
      return "option";
    case "img":
      return el.getAttribute("alt") === "" ? null : "img";
    case "svg":
      return el.getAttribute("aria-label") || el.querySelector(":scope > title") ? "img" : null;
    case "h1": case "h2": case "h3": case "h4": case "h5": case "h6":
      return "heading";
    case "nav": return "navigation";
    case "main": return "main";
    case "header": return "banner";
    case "footer": return "contentinfo";
    case "aside": return "complementary";
    case "form": return "form";
    case "dialog": return "dialog";
    case "table": return "table";
    case "tr": return "row";
    case "th": return "columnheader";
    case "td": return "cell";
    case "ul": case "ol": return "list";
    case "li": return "listitem";
    case "iframe": return "iframe";
    case "video": return "video";
    case "canvas": return "canvas";
    case "audio": return "audio";
  }
  if ((el as HTMLElement).isContentEditable && el.hasAttribute("contenteditable")) return "textbox";
  return null;
}

function labelText(el: Element): string {
  const labels = (el as HTMLInputElement).labels;
  if (labels?.length) {
    return [...labels]
      .map((l) => {
        // Exclude the control's own text (e.g. a <select> nested inside its label).
        const clone = l.cloneNode(true) as Element;
        clone.querySelectorAll("input,select,textarea").forEach((c) => c.remove());
        return clone.textContent;
      })
      .join(" ");
  }
  return "";
}

export function nameOf(el: Element, role: string): string {
  const labelledBy = el.getAttribute("aria-labelledby");
  if (labelledBy) {
    const t = labelledBy
      .split(/\s+/)
      .map((id) => el.ownerDocument.getElementById(id)?.textContent ?? "")
      .join(" ");
    if (clean(t)) return clean(t);
  }
  const aria = el.getAttribute("aria-label");
  if (aria && clean(aria)) return clean(aria);

  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    const input = el as HTMLInputElement;
    if (["button", "submit", "reset"].includes(input.type)) return clean(input.value || input.type);
    const t = labelText(el) || input.placeholder || el.getAttribute("title") || "";
    if (clean(t)) return clean(t);
  }
  if (tag === "IMG") return clean(el.getAttribute("alt") || el.getAttribute("title"));
  if (tag === "svg") return clean(el.querySelector(":scope > title")?.textContent);

  if (NAME_FROM_CONTENT.has(role)) {
    const t = (el as HTMLElement).innerText ?? el.textContent;
    if (clean(t)) return clean(t);
    const img = el.querySelector("img[alt], svg[aria-label]");
    if (img) return clean(img.getAttribute("alt") || img.getAttribute("aria-label"));
  }
  return clean(el.getAttribute("title"));
}

function attrsOf(el: Element, role: string): string[] {
  const a: string[] = [];
  const h = el as HTMLInputElement;
  if (role === "heading") a.push(`level=${el.tagName.match(/^H(\d)$/)?.[1] ?? el.getAttribute("aria-level") ?? "?"}`);
  if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "slider") {
    let v = h.isContentEditable && !("value" in h) ? (h as HTMLElement).innerText : h.value;
    if (h.type === "password" && v) v = "•".repeat(Math.min(v.length, 8));
    a.push(`value=${JSON.stringify(clean(v, 80))}`);
  }
  if (role === "combobox" && el.tagName === "SELECT") {
    const s = el as unknown as HTMLSelectElement;
    a.push(`value=${JSON.stringify(clean(s.selectedOptions[0]?.text, 60))}`);
    const opts = [...s.options].slice(0, 25).map((o) => clean(o.text, 40));
    a.push(`options=${JSON.stringify(opts)}${s.options.length > 25 ? `+${s.options.length - 25}` : ""}`);
  }
  if (role === "checkbox" || role === "radio" || role === "switch") {
    const checked = "checked" in h && el.tagName === "INPUT" ? h.checked : el.getAttribute("aria-checked") === "true";
    if (checked) a.push("checked");
  }
  if (role === "canvas") {
    // Drawn pixels (charts, maps, anti-scraping renderers): say so instead of leaving a silent gap.
    if (el.id) a.push(`id=${clean(el.id, 40)}`);
    const c = el as HTMLCanvasElement;
    a.push(`${c.width}x${c.height}`, "drawn, no text");
  }
  if (role === "link") {
    const href = el.getAttribute("href") ?? "";
    if (href && !href.startsWith("javascript:")) {
      try {
        const u = new URL(href, el.ownerDocument.baseURI);
        a.push(`href=${clean(u.origin === location.origin ? u.pathname + u.search + u.hash : u.href, 80)}`);
      } catch {
        /* ignore */
      }
    }
  }
  if (h.disabled || el.getAttribute("aria-disabled") === "true") a.push("disabled");
  if (h.required || el.getAttribute("aria-required") === "true") a.push("required");
  const expanded = el.getAttribute("aria-expanded");
  if (expanded) a.push(expanded === "true" ? "expanded" : "collapsed");
  if (el.getAttribute("aria-selected") === "true" || (el.tagName === "OPTION" && (el as HTMLOptionElement).selected)) {
    a.push("selected");
  }
  if (el.getAttribute("aria-current") && el.getAttribute("aria-current") !== "false") a.push("current");
  if (el === el.ownerDocument.activeElement && el !== el.ownerDocument.body) a.push("focused");
  return a;
}

function isHidden(el: Element, style: CSSStyleDeclaration): boolean {
  if (el.getAttribute("aria-hidden") === "true") return true;
  if (style.display === "none") return true;
  if (style.visibility === "hidden" || style.visibility === "collapse") return true;
  return false;
}

/** Children in rendered order: shadow roots, slots, and same-origin iframes included. */
function childrenOf(node: Node): Node[] {
  if (isA(node, "HTMLSlotElement")) {
    const assigned = node.assignedNodes({ flatten: true });
    return assigned.length ? assigned : [...node.childNodes];
  }
  if (node.nodeType === Node.ELEMENT_NODE && (node as Element).shadowRoot) return [...(node as Element).shadowRoot!.childNodes];
  if (node.nodeType === Node.ELEMENT_NODE && /^i?frame$/i.test((node as Element).tagName)) {
    const body = frameDoc(node as Element)?.body;
    return body ? [body] : [];
  }
  return [...node.childNodes];
}

/** Things that already get their own entry; a pointer-cursor wrapper around one isn't "clickable". */
const INTERACTIVE_SELECTOR =
  "a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=''], [contenteditable=true], " +
  "[role=button], [role=link], [role=tab], [role=menuitem], [role=checkbox], [role=radio], [role=switch], [role=option], [role=textbox], [role=combobox]";

const INLINE_TAGS = new Set([
  "SPAN", "A", "B", "I", "U", "S", "EM", "STRONG", "SMALL", "BIG", "FONT", "MARK", "CODE", "KBD", "SAMP", "VAR",
  "SUB", "SUP", "ABBR", "CITE", "Q", "TIME", "DATA", "BDI", "BDO", "DEL", "INS", "WBR", "BR",
]);
const MERGED_TEXT_MAX = 1000;

/** Nearest ancestor that isn't an inline tag (by tag, not style: PDF text layers use absolute spans). */
function blockOf(el: Element): Element {
  let b = el;
  while (INLINE_TAGS.has(b.tagName) && b.parentElement) b = b.parentElement;
  return b;
}

export interface WalkOptions {
  /** Stop after this many entries (protects against huge pages). */
  maxEntries?: number;
}

export function walk(root: Element, opts: WalkOptions = {}): { entries: Entry[]; truncated: boolean } {
  const max = opts.maxEntries ?? 5000;
  const entries: Entry[] = [];
  let truncated = false;
  /** The last text entry, for merging fragments that share a block. */
  let lastText: { entry: Entry; block: Element; space: boolean } | null = null;

  const visit = (node: Node, depth: number, parentPointer: boolean) => {
    if (entries.length >= max) {
      truncated = true;
      return;
    }
    if (node.nodeType === Node.TEXT_NODE) {
      const text = clean(node.textContent, 200);
      // Label text is already the associated control's name.
      const label = node.parentElement?.closest("label");
      if (label?.control && label.control !== node.parentElement) return;
      const raw = node.textContent ?? "";
      if (!text && lastText && /\s/.test(raw)) lastText.space = true; // whitespace between inline elements
      if (text && node.parentElement) {
        const block = blockOf(node.parentElement);
        const prev = entries[entries.length - 1];
        // Text split across inline elements (per-character spans, PDF text layers) reads as one line.
        if (prev && prev === lastText?.entry && lastText.block === block && prev.depth === depth && prev.name.length < MERGED_TEXT_MAX) {
          const sep = lastText.space || /^\s/.test(raw) ? " " : "";
          prev.name = (prev.name + sep + text).slice(0, MERGED_TEXT_MAX);
        } else {
          entries.push({ depth, role: "text", name: text, attrs: [], el: node.parentElement, interactive: false });
        }
        lastText = { entry: entries[entries.length - 1], block, space: /\s$/.test(raw) };
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const elNode = node as Element;
    if (elNode.tagName === "BR" && lastText) lastText.space = true;
    if (SKIP_TAGS.has(elNode.tagName)) return;

    const style = winOf(elNode).getComputedStyle(elNode);
    if (isHidden(elNode, style)) return;

    let role = roleOf(elNode);
    const pointer = style.cursor === "pointer";
    // Generic elements with click handlers are usually only detectable by their cursor. Wrappers
    // around real links/buttons are skipped so those keep their own entries (and hrefs).
    if (
      !role && pointer && !parentPointer && elNode.tagName !== "LABEL" && elNode.tagName !== "svg" &&
      !elNode.querySelector(INTERACTIVE_SELECTOR)
    ) {
      role = "clickable";
    }

    if (!role) {
      for (const c of childrenOf(elNode)) visit(c, depth, pointer || parentPointer);
      return;
    }

    entries.push({
      depth,
      role,
      name: nameOf(elNode, role),
      attrs: attrsOf(elNode, role),
      el: elNode,
      interactive: INTERACTIVE_ROLES.has(role) || elNode.tagName === "IFRAME" || role === "canvas",
    });
    if (LEAF_ROLES.has(role) || elNode.tagName === "svg") return;
    for (const c of childrenOf(elNode)) visit(c, depth + 1, pointer);
  };

  visit(root, 0, false);
  return { entries, truncated };
}

export function formatEntry(e: Entry, withRef = true, depth = e.depth): string {
  const indent = "  ".repeat(depth);
  if (e.role === "text") return `${indent}- text: ${e.name}`;
  const name = e.name ? ` ${JSON.stringify(e.name)}` : "";
  const attrs = e.attrs.map((a) => ` [${a}]`).join("");
  return `${indent}- ${e.role}${name}${attrs}${withRef ? ` [ref=${refFor(e.el)}]` : ""}`;
}

export function snapshotLines(root: Element, interactiveOnly = false): { lines: string[]; truncated: boolean } {
  const { entries, truncated } = walk(root);
  const lines = interactiveOnly
    ? entries.filter((e) => e.interactive).map((e) => formatEntry(e, true, 0))
    : entries.map((e) => formatEntry(e));
  return { lines, truncated };
}

export function header(): string {
  return `Page: ${document.title}\nURL: ${location.href}`;
}

export function snapshotText(root: Element, opts: { interactiveOnly?: boolean; maxLength?: number }): string {
  const max = opts.maxLength ?? 20_000;
  const { lines, truncated } = snapshotLines(root, opts.interactiveOnly);
  let out = "";
  let cut = truncated;
  for (const line of lines) {
    if (out.length + line.length + 1 > max) {
      cut = true;
      break;
    }
    out += line + "\n";
  }
  if (!lines.length) out = "(no visible content)\n";
  if (cut) out += `[snapshot truncated; use scope=<ref>, interactiveOnly, or find to narrow it]\n`;
  return `${header()}\n\n${out}`;
}
