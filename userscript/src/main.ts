import type { Command, ResultMessage, TabInfo } from "../../shared/protocol.js";
import { onBeforeNavigate, runHandler } from "./handlers.js";
import { automation, installHooks } from "./hooks.js";
import { createBadge, type Badge } from "./status.js";
import { getPort, startTransport } from "./transport.js";

// Runs at document-start so console/network/dialog hooks catch early activity.
installHooks();

const TAB_KEY = "userscript-mcp:tabId";
const PENDING_NAV_KEY = "pendingNav";
const loadId = Math.random().toString(36).slice(2, 10);
const newTabId = () => "t" + Math.random().toString(36).slice(2, 8);

/**
 * The tab id must survive navigations so the model can keep addressing "this tab".
 * Tampermonkey's GM_getTab is per-tab storage; elsewhere fall back to sessionStorage
 * (same-origin only) plus a hand-off record written right before `navigate`.
 */
async function resolveTabId(): Promise<string> {
  let id: string | undefined;
  if (typeof GM_getTab === "function") {
    id = await new Promise<string | undefined>((r) => GM_getTab((t) => r(t.mcpTabId as string | undefined)));
  }
  try {
    id ??= sessionStorage.getItem(TAB_KEY) ?? undefined;
  } catch {
    /* storage blocked */
  }
  if (!id) {
    const pending = GM_getValue<{ tabId: string; url: string; ts: number } | null>(PENDING_NAV_KEY, null);
    if (pending && Date.now() - pending.ts < 15_000 && (!pending.url || sameDestination(pending.url))) {
      id = pending.tabId;
      GM_setValue(PENDING_NAV_KEY, null);
    }
  }
  return saveTabId(id ?? newTabId());
}

function sameDestination(url: string): boolean {
  try {
    const a = new URL(url);
    return a.host === location.host; // redirects may change the path
  } catch {
    return false;
  }
}

function saveTabId(id: string): string {
  if (typeof GM_saveTab === "function" && typeof GM_getTab === "function") {
    GM_getTab((t) => GM_saveTab({ ...t, mcpTabId: id }));
  }
  try {
    sessionStorage.setItem(TAB_KEY, id);
  } catch {
    /* ignore */
  }
  return id;
}

async function main(): Promise<void> {
  let tabId = await resolveTabId();
  let focusedAt = document.hasFocus() ? Date.now() : 0;

  const info = (): TabInfo => ({
    tabId,
    loadId,
    url: location.href,
    title: document.title,
    focused: document.hasFocus(),
    visible: document.visibilityState === "visible",
    build: __USERSCRIPT_BUILD__,
    focusedAt,
  });

  // The badge is a convenience: if it fails on some page, the link to the bridge must still work.
  let badge: Badge = { link() {}, working() {}, toggle() {} };
  try {
    badge = createBadge(() => ({ tabId, build: __USERSCRIPT_BUILD__, port: getPort() }));
  } catch (e) {
    console.debug("[userscript-mcp] status badge unavailable:", e);
  }
  const safe = (f: () => void) => {
    try {
      f();
    } catch {
      /* badge only */
    }
  };

  // Commands run one at a time, in arrival order (the transport awaits each one).
  const execute = async (cmd: Command): Promise<ResultMessage> => {
    automation.lastCommandAt = Date.now();
    safe(() => badge.working(cmd.tool));
    try {
      const out = await runHandler(cmd.tool, cmd.args);
      return { id: cmd.id, ok: true, result: typeof out === "string" ? { text: out } : out };
    } catch (e) {
      return { id: cmd.id, ok: false, error: e instanceof Error ? e.message : String(e) };
    } finally {
      automation.lastCommandAt = Date.now();
      safe(() => badge.working(null));
    }
  };

  const transport = startTransport({
    info,
    execute,
    onSuperseded: () => {
      tabId = saveTabId(newTabId());
    },
    onState: (s) => safe(() => badge.link(s)),
  });

  onBeforeNavigate((url) => GM_setValue(PENDING_NAV_KEY, { tabId, url, ts: Date.now() }));

  // Focus and visibility ride on every poll, so the bridge can default to the tab the user used
  // last. A held poll would carry them only when it ends (up to 25s), so report changes at once.
  let reportTimer: ReturnType<typeof setTimeout> | undefined;
  const onFocusChange = () => {
    if (document.hasFocus()) focusedAt = Date.now();
    clearTimeout(reportTimer);
    reportTimer = setTimeout(() => transport.refresh(), 150); // switching tabs fires several events
  };
  window.addEventListener("focus", onFocusChange);
  window.addEventListener("blur", onFocusChange);
  document.addEventListener("visibilitychange", onFocusChange);

  GM_registerMenuCommand("Set MCP bridge token", () => {
    const token = window.prompt("userscript-mcp token (from ~/.userscript-mcp/config.json):", "");
    if (token != null) GM_setValue("token", token.trim());
  });
  GM_registerMenuCommand("Toggle status badge", () => safe(() => badge.toggle()));
}

void main();
