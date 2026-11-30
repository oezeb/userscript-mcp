// A small status dot in the page corner: is this tab linked to the bridge, and what is it doing?
// Hover (or click) it for details. The userscript menu toggles it ("Toggle status badge").
//
// It lives in a closed shadow root on <html>, outside <body>, so snapshots, find and get_text don't
// see it, and the page's styles can't reach it. All later changes happen inside the shadow root,
// so the page's (and our own settle) MutationObservers don't fire on them. While a command runs the
// dot lets clicks through, so it never covers an element the model is acting on.
// No innerHTML anywhere: pages that enforce Trusted Types reject it.

import type { LinkState } from "./transport.js";

const ENABLED_KEY = "statusBadge";

export interface BadgeInfo {
  tabId: string;
  build: string;
  port: number;
}

export interface Badge {
  link(s: LinkState): void;
  /** A command started (tool name) or finished (null). */
  working(tool: string | null): void;
  toggle(): void;
}

const COLORS = {
  connected: "#2e9d4f",
  working: "#2f6fdb",
  connecting: "#c9a227",
  outdated: "#c9a227",
  unreachable: "#d64545",
  refused: "#d64545",
};

const CSS = `
  :host { all: initial; }
  .wrap { position: fixed; right: 10px; bottom: 10px; z-index: 2147483647; font: 12px/1.45 system-ui, sans-serif; color: #222; }
  .dot { width: 12px; height: 12px; border-radius: 50%; border: 2px solid #fff; box-shadow: 0 0 0 1px rgba(0,0,0,.25); opacity: .75; margin-left: auto; }
  .wrap:hover .dot, .wrap.open .dot { opacity: 1; }
  .dot.pulse { animation: pulse 1s ease-in-out infinite; }
  @keyframes pulse { 50% { opacity: .35; } }
  .panel { display: none; position: absolute; right: 0; bottom: 20px; width: max-content; max-width: 320px; padding: 8px 10px;
    background: #fff; border: 1px solid #ccc; border-radius: 6px; box-shadow: 0 2px 8px rgba(0,0,0,.15); white-space: pre-line; }
  .wrap:hover .panel, .wrap.open .panel { display: block; }
  .wrap.passthrough { pointer-events: none; }
  @media (prefers-color-scheme: dark) { .wrap { color: #eee; } .panel { background: #222; border-color: #555; } .dot { border-color: #222; } }
`;

export function createBadge(info: () => BadgeInfo): Badge {
  let enabled = GM_getValue<boolean>(ENABLED_KEY, true);
  let link: LinkState = { status: "connecting" };
  let tool: string | null = null;
  let lastTool: { name: string; at: number } | null = null;
  let host: HTMLElement | null = null;
  let wrap!: HTMLElement;
  let dot!: HTMLElement;
  let panel!: HTMLElement;
  let ticker: ReturnType<typeof setInterval> | undefined;

  function build() {
    host = document.createElement("userscript-mcp-status");
    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = CSS;
    wrap = document.createElement("div");
    wrap.className = "wrap";
    panel = document.createElement("div");
    panel.className = "panel";
    dot = document.createElement("div");
    dot.className = "dot";
    wrap.append(panel, dot);
    shadow.append(style, wrap);
    dot.addEventListener("click", () => {
      if (wrap.classList.toggle("open")) startTicker();
      else stopTicker();
    });
    wrap.addEventListener("mouseenter", startTicker);
    wrap.addEventListener("mouseleave", () => wrap.classList.contains("open") || stopTicker());
  }

  function mount() {
    if (!enabled || host?.isConnected || !document.documentElement) return;
    if (!host) build();
    document.documentElement.appendChild(host!);
    render();
  }

  function startTicker() {
    stopTicker();
    render();
    ticker = setInterval(render, 1000);
  }
  function stopTicker() {
    clearInterval(ticker);
    ticker = undefined;
  }

  const ago = (t?: number) => {
    if (!t) return "never";
    const s = Math.round((Date.now() - t) / 1000);
    return s < 2 ? "just now" : s < 120 ? `${s}s ago` : `${Math.round(s / 60)} min ago`;
  };

  function render() {
    if (!host) return;
    const i = info();
    const outdated = !!link.serverBuild && link.serverBuild !== i.build;
    const status = tool ? "working" : link.status;
    const where = `bridge 127.0.0.1:${i.port}`;

    const lines = [`userscript-mcp ${i.build}`];
    if (status === "working") lines.push(`Running ${tool}…`);
    else if (status === "connected") lines.push(`Connected to ${where}`);
    else if (status === "connecting") lines.push(`Connecting to ${where}…`);
    else {
      lines.push(`${status === "refused" ? "Refused by" : "Can't reach"} ${where}${link.detail ? ` (${link.detail})` : ""}`);
      if (link.retryAt) lines.push(`Retrying in ${Math.max(0, Math.round((link.retryAt - Date.now()) / 1000))}s`);
      if (status === "refused") lines.push("Set the token from the userscript menu, or reinstall the script from the bridge.");
    }
    lines.push(`Last contact: ${ago(link.lastOkAt)}`);
    lines.push(`Tab id: ${i.tabId}`);
    if (lastTool) lines.push(`Last command: ${lastTool.name}, ${ago(lastTool.at)}`);
    if (outdated) lines.push(`⚠ The server serves ${link.serverBuild}. Reinstall the script and reload this tab.`);
    panel.textContent = lines.join("\n");

    dot.style.background = COLORS[status === "connected" && outdated ? "outdated" : status];
    dot.classList.toggle("pulse", status === "working" || status === "connecting");
    wrap.classList.toggle("passthrough", !!tool);
  }

  // The page may rebuild <html>'s children (document.open, some SPAs); put the badge back.
  setInterval(mount, 2000);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount, { once: true });
  mount();

  return {
    link(s) {
      link = s;
      render();
    },
    working(t) {
      if (t) lastTool = { name: t, at: Date.now() };
      else if (lastTool) lastTool.at = Date.now();
      tool = t;
      render();
    },
    toggle() {
      enabled = !enabled;
      GM_setValue(ENABLED_KEY, enabled);
      if (enabled) mount();
      else {
        host?.remove();
        stopTicker();
      }
    },
  };
}
