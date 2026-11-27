// Page instrumentation installed at document-start: console, errors, fetch/XHR, dialogs.

const W = unsafeWindow;

export interface ConsoleEntry {
  level: string;
  text: string;
  ts: number;
}
export interface NetworkEntry {
  type: "fetch" | "xhr";
  method: string;
  url: string;
  status: number | "error" | "pending";
  ms?: number;
  ts: number;
}
export interface DialogEntry {
  type: "alert" | "confirm" | "prompt";
  message: string;
  answer: string;
  ts: number;
}

const MAX_ENTRIES = 500;
export const consoleLog: ConsoleEntry[] = [];
export const networkLog: NetworkEntry[] = [];
export const dialogLog: DialogEntry[] = [];
export const network = { inflight: 0 };
export const dialogPolicy = { accept: true, promptText: null as string | null };

/** Updated whenever a command runs; dialogs are only auto-answered while automation is active. */
export const automation = { lastCommandAt: 0 };
const AUTOMATION_WINDOW_MS = 30_000;

function push<T>(arr: T[], item: T): void {
  arr.push(item);
  if (arr.length > MAX_ENTRIES) arr.splice(0, arr.length - MAX_ENTRIES);
}

/** Assigns a function onto a page object (handles Firefox xray wrappers). */
function expose(target: object, name: string, fn: Function): void {
  try {
    if (typeof exportFunction === "function") exportFunction(fn, target, { defineAs: name });
    else (target as Record<string, unknown>)[name] = fn;
  } catch (e) {
    console.debug("[userscript-mcp] could not hook", name, e);
  }
}

function fmt(v: unknown): string {
  if (typeof v === "string") return v;
  if (v instanceof Error) return `${v.name}: ${v.message}`;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function hookConsole(): void {
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    const orig = W.console[level];
    expose(W.console, level, function (this: unknown, ...args: unknown[]) {
      push(consoleLog, { level, text: args.map(fmt).join(" ").slice(0, 2000), ts: Date.now() });
      return orig.apply(this, args);
    });
  }
  W.addEventListener("error", (e) =>
    push(consoleLog, { level: "error", text: `Uncaught ${e.message} (${e.filename}:${e.lineno})`, ts: Date.now() }),
  );
  W.addEventListener("unhandledrejection", (e) =>
    push(consoleLog, { level: "error", text: `Unhandled rejection: ${fmt(e.reason)}`, ts: Date.now() }),
  );
}

function hookFetch(): void {
  const orig = W.fetch;
  expose(W, "fetch", function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
    const entry: NetworkEntry = { type: "fetch", method, url, status: "pending", ts: Date.now() };
    push(networkLog, entry);
    network.inflight++;
    const p = orig.call(W, input, init) as Promise<Response>;
    p.then(
      (r) => {
        entry.status = r.status;
      },
      () => {
        entry.status = "error";
      },
    ).finally(() => {
      entry.ms = Date.now() - entry.ts;
      network.inflight--;
    });
    return p;
  });
}

function hookXhr(): void {
  const proto = W.XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const origSend = proto.send;
  const meta = new WeakMap<XMLHttpRequest, NetworkEntry>();
  expose(proto, "open", function (this: XMLHttpRequest, method: string, url: string | URL, ...rest: unknown[]) {
    meta.set(this, { type: "xhr", method: method.toUpperCase(), url: String(url), status: "pending", ts: 0 });
    return (origOpen as Function).call(this, method, url, ...rest);
  });
  expose(proto, "send", function (this: XMLHttpRequest, body?: unknown) {
    const entry = meta.get(this);
    if (entry) {
      entry.ts = Date.now();
      push(networkLog, entry);
      network.inflight++;
      this.addEventListener("loadend", () => {
        entry.status = this.status || "error";
        entry.ms = Date.now() - entry.ts;
        network.inflight--;
      });
    }
    return origSend.call(this, body as XMLHttpRequestBodyInit);
  });
}

function hookDialogs(): void {
  const orig = { alert: W.alert, confirm: W.confirm, prompt: W.prompt };
  const active = () => Date.now() - automation.lastCommandAt < AUTOMATION_WINDOW_MS;

  expose(W, "alert", function (message?: unknown) {
    if (!active()) return orig.alert.call(W, message);
    push(dialogLog, { type: "alert", message: String(message ?? ""), answer: "ok", ts: Date.now() });
  });
  expose(W, "confirm", function (message?: string) {
    if (!active()) return orig.confirm.call(W, message);
    push(dialogLog, { type: "confirm", message: String(message ?? ""), answer: String(dialogPolicy.accept), ts: Date.now() });
    return dialogPolicy.accept;
  });
  expose(W, "prompt", function (message?: string, def?: string) {
    if (!active()) return orig.prompt.call(W, message, def);
    const answer = dialogPolicy.accept ? (dialogPolicy.promptText ?? def ?? "") : null;
    push(dialogLog, { type: "prompt", message: String(message ?? ""), answer: String(answer), ts: Date.now() });
    return answer;
  });
}

export function installHooks(): void {
  hookConsole();
  hookFetch();
  hookXhr();
  hookDialogs();
}
