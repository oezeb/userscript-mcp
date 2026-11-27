import type { Command, TabInfo } from "../../shared/protocol.js";
import { onBeforeNavigate, runHandler } from "./handlers.js";
import { automation, installHooks } from "./hooks.js";
import { startTransport } from "./transport.js";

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

  const info = (): TabInfo => ({
    tabId,
    loadId,
    url: location.href,
    title: document.title,
    focused: document.hasFocus(),
    visible: document.visibilityState === "visible",
    build: __USERSCRIPT_BUILD__,
  });

  // Commands run one at a time, in arrival order.
  let chain: Promise<void> = Promise.resolve();
  const execute = async (cmd: Command) => {
    automation.lastCommandAt = Date.now();
    try {
      const text = await runHandler(cmd.tool, cmd.args);
      await transport.sendResult({ id: cmd.id, ok: true, result: { text } });
    } catch (e) {
      await transport.sendResult({ id: cmd.id, ok: false, error: e instanceof Error ? e.message : String(e) });
    } finally {
      automation.lastCommandAt = Date.now();
      transport.hello(); // URL/title may have changed
    }
  };

  const transport = startTransport({
    info,
    onCommand: (cmd) => {
      chain = chain.then(() => execute(cmd));
    },
    onSuperseded: () => {
      tabId = saveTabId(newTabId());
    },
  });

  onBeforeNavigate((url) => GM_setValue(PENDING_NAV_KEY, { tabId, url, ts: Date.now() }));

  window.addEventListener("focus", () => transport.hello());
  document.addEventListener("visibilitychange", () => transport.hello());

  GM_registerMenuCommand("Set MCP bridge token", () => {
    const token = window.prompt("userscript-mcp token (from ~/.userscript-mcp/config.json):", "");
    if (token != null) GM_setValue("token", token.trim());
  });
}

void main();
