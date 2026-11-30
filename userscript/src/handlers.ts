// Maps tool names to their in-page implementations. Each returns text for the model.

import type { ToolOutput } from "../../shared/protocol.js";
import { click, fill, fillForm, hover, pressKey, scroll, selectOption, typeText } from "./actions.js";
import { captureCanvas } from "./capture.js";
import { consoleLog, dialogLog, dialogPolicy, networkLog } from "./hooks.js";
import { allText, frameDoc, isA, queryAll } from "./dom.js";
import { describe, refFor, resolveRef } from "./refs.js";
import { formatEntry, header, snapshotText, walk } from "./snapshot.js";

type Args = Record<string, any>;
type Handler = (args: Args) => Promise<string | ToolOutput> | string | ToolOutput;

function ready(): Promise<void> {
  if (document.body) return Promise.resolve();
  return new Promise((r) => document.addEventListener("DOMContentLoaded", () => r(), { once: true }));
}

function snapshot(args: Args): string {
  const root = args.scope ? resolveRef(args.scope) : document.body;
  return snapshotText(root, { interactiveOnly: args.interactiveOnly, maxLength: args.maxLength });
}

function find(args: Args): string {
  const limit = args.limit ?? 20;
  const query = typeof args.query === "string" ? args.query.toLowerCase() : null;
  const role = typeof args.role === "string" ? args.role.toLowerCase() : null;
  if (!query && !role && !args.selector) throw new Error("Give at least one of query, role, selector.");

  let entries = walk(document.body, { maxEntries: 20_000 }).entries;
  if (args.selector) {
    const matched = new Set(queryAll(args.selector));
    entries = entries.filter((e) => matched.has(e.el) && e.role !== "text");
    if (!entries.length && matched.size) {
      // Matched elements have no role in the outline (generic divs): list them directly.
      return [...matched]
        .slice(0, limit)
        .map((el) => `- ${el.tagName.toLowerCase()} ${JSON.stringify(describe(el))} [ref=${refFor(el)}]`)
        .join("\n");
    }
  }
  if (role) entries = entries.filter((e) => e.role === role);
  if (query) entries = entries.filter((e) => e.name.toLowerCase().includes(query) || e.attrs.some((a) => a.toLowerCase().includes(query)));

  if (!entries.length) return "No matching elements.";
  const lines = entries.slice(0, limit).map((e) =>
    // Text matches point at their parent element so they can still be acted on.
    e.role === "text" ? `- text ${JSON.stringify(e.name)} in ${describe(e.el)} [ref=${refFor(e.el)}]` : formatEntry(e, true, 0),
  );
  if (entries.length > limit) lines.push(`(${entries.length - limit} more; raise limit or narrow the query)`);
  return lines.join("\n");
}

function getText(args: Args): string {
  const max = args.maxLength ?? 8000;
  let raw: string;
  if (!args.ref) raw = allText();
  else {
    const el = resolveRef(args.ref) as HTMLElement;
    if (isA(el, "HTMLTextAreaElement") || (isA(el, "HTMLInputElement") && el.type !== "password")) raw = el.value;
    else if (isA(el, "HTMLInputElement")) raw = "•".repeat(Math.min(el.value.length, 8)); // password
    else if (isA(el, "HTMLSelectElement")) raw = [...el.selectedOptions].map((o) => o.text).join(", ");
    else if (/^i?frame$/i.test(el.tagName)) raw = frameDoc(el)?.body?.innerText ?? "(cross-origin or empty frame)";
    else if (el.tagName === "CANVAS") raw = "";
    else raw = el.innerText ?? el.textContent ?? "";
    if (!raw.trim()) {
      // Say why there is nothing, rather than returning an empty string.
      const root = /^i?frame$/i.test(el.tagName) ? frameDoc(el) : el;
      const canvases = el.tagName === "CANVAS" ? 1 : (root?.querySelectorAll("canvas").length ?? 0);
      if (canvases) raw = `(no text: the content is drawn on ${canvases} canvas element${canvases > 1 ? "s" : ""}, which can't be read as text)`;
    }
  }
  let text = raw.replace(/\n{3,}/g, "\n\n").trim();
  if (text.length > max) text = text.slice(0, max) + `\n[truncated at ${max} of ${text.length} chars]`;
  return args.ref ? text : `${header()}\n\n${text}`;
}

function waitFor(args: Args): Promise<string> {
  const timeout = args.timeoutMs ?? 10_000;
  const { text, textGone, selector } = args;
  if (!text && !textGone && !selector) throw new Error("Give text, textGone, or selector.");
  const check = (): boolean => {
    const body = allText();
    if (text && !body.includes(text)) return false;
    if (textGone && body.includes(textGone)) return false;
    if (selector && !queryAll(selector).length) return false;
    return true;
  };
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = () => {
      if (check()) return resolve(`Condition met after ${Date.now() - start}ms.`);
      if (Date.now() - start > timeout) {
        return reject(new Error(`Timed out after ${timeout}ms waiting for ${JSON.stringify({ text, textGone, selector })}.`));
      }
      setTimeout(tick, 200);
    };
    tick();
  });
}

const ago = (ts: number) => `${((Date.now() - ts) / 1000).toFixed(1)}s ago`;

function consoleLogs(args: Args): string {
  let list = consoleLog;
  if (args.level) list = list.filter((e) => e.level === args.level);
  const out = list.slice(-(args.limit ?? 100)).map((e) => `[${e.level}] ${ago(e.ts)}: ${e.text}`);
  if (args.clear) consoleLog.length = 0;
  return out.length ? out.join("\n") : "No console messages.";
}

function networkLogs(args: Args): string {
  let list = networkLog;
  if (args.filter) list = list.filter((e) => e.url.includes(args.filter));
  const out = list
    .slice(-(args.limit ?? 50))
    .map((e) => `${e.method} ${e.url} → ${e.status}${e.ms != null ? ` (${e.ms}ms)` : ""} [${e.type}, ${ago(e.ts)}]`);
  if (args.clear) networkLog.length = 0;
  return out.length ? out.join("\n") : "No requests recorded.";
}

function handleDialogs(args: Args): string {
  dialogPolicy.accept = !!args.accept;
  dialogPolicy.promptText = typeof args.promptText === "string" ? args.promptText : null;
  const recent = dialogLog.slice(-10).map((d) => `${d.type} ${JSON.stringify(d.message)} → ${d.answer} (${ago(d.ts)})`);
  return `Dialogs will be ${dialogPolicy.accept ? "accepted" : "dismissed"}.` + (recent.length ? `\nRecent:\n${recent.join("\n")}` : "");
}

async function evaluate(args: Args): Promise<string> {
  const code = String(args.code ?? "");
  let fn: Function;
  try {
    fn = new Function("window", "document", `return (async () => (${code}))();`);
  } catch {
    fn = new Function("window", "document", `return (async () => { ${code} })();`);
  }
  const value = await fn(unsafeWindow, unsafeWindow.document);
  if (value instanceof Element) return `${describe(value)} [ref=${refFor(value)}]`;
  let json: string;
  try {
    json = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    json = String(value);
  }
  return json.length > 20_000 ? json.slice(0, 20_000) + "\n[truncated]" : json;
}

export type NavigateHook = (url: string) => void;
let beforeNavigate: NavigateHook = () => {};
export function onBeforeNavigate(fn: NavigateHook): void {
  beforeNavigate = fn;
}

/** Navigation runs after the result is sent; the bridge then waits for the new page to register. */
function later(fn: () => void): void {
  setTimeout(fn, 50);
}

function navigate(args: Args): string {
  const url = new URL(String(args.url), location.href);
  if (!/^https?:$/.test(url.protocol)) throw new Error("Only http(s) URLs are allowed.");
  beforeNavigate(url.href);
  later(() => location.assign(url.href));
  return `Navigating to ${url.href}`;
}

export const handlers: Record<string, Handler> = {
  snapshot,
  find,
  get_text: getText,
  click,
  fill,
  fill_form: fillForm,
  select_option: selectOption,
  type: typeText,
  press_key: pressKey,
  hover: (a) => hover(a.ref),
  scroll,
  wait_for: waitFor,
  console_logs: consoleLogs,
  network_log: networkLogs,
  handle_dialogs: handleDialogs,
  evaluate,
  capture_canvas: captureCanvas,
  navigate,
  go_back: () => {
    beforeNavigate("");
    later(() => history.back());
    return "Going back";
  },
  reload: () => {
    beforeNavigate(location.href);
    later(() => location.reload());
    return "Reloading";
  },
};

export async function runHandler(tool: string, args: Args): Promise<string | ToolOutput> {
  const h = handlers[tool];
  if (!h) throw new Error(`Unknown tool ${tool} (userscript may be outdated; reinstall it).`);
  await ready();
  return h(args);
}
