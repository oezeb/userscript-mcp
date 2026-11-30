// Wire protocol between the MCP server (bridge) and the userscript.
// Transport: the userscript long-polls the bridge over GM_xmlhttpRequest,
// which bypasses page CSP / CORS / Private Network Access restrictions.

export const DEFAULT_PORT = 17345;
/** How long the bridge holds a poll open before answering with no commands. */
export const POLL_HOLD_MS = 25_000;
export const TOKEN_HEADER = "x-userscript-mcp-token";

/** Placeholders the bridge substitutes when serving the userscript. */
export const TOKEN_PLACEHOLDER = "__USERSCRIPT_MCP_TOKEN__";
export const PORT_PLACEHOLDER = "__USERSCRIPT_MCP_PORT__";

export interface TabInfo {
  /** Stable across reloads/navigations of the same browser tab (best effort). */
  tabId: string;
  /** New on every page load; lets the bridge detect navigations. */
  loadId: string;
  url: string;
  title: string;
  focused: boolean;
  visible: boolean;
  /** Userscript build id ("0.2.0+1a2b3c4"); missing on scripts older than 0.2.0. */
  build?: string;
  /** When the page last had focus (ms epoch, 0 = never); scripts from 0.3.0 on. */
  focusedAt?: number;
}

/**
 * The userscript keeps exactly one request open at a time: Tampermonkey sends a script's
 * requests one after another, across all tabs, so a result posted while any poll is held would
 * wait for that poll to end. Results therefore ride on the next poll, and the bridge releases
 * other tabs' held polls whenever one tab has work in flight.
 */
export interface PollRequest extends TabInfo {
  results?: ResultMessage[];
}

export interface Command {
  id: string;
  tool: string;
  args: Record<string, unknown>;
}

export interface PollResponse {
  commands: Command[];
  /** Another page load claimed this tabId (e.g. a duplicated tab); pick a new one. */
  superseded?: boolean;
  /** Wait this long before polling again (another tab is busy and must not queue behind us). */
  retryAfterMs?: number;
  /** Userscript build the server serves (from 0.5.0), shown by the tab's status badge when it differs. */
  serverBuild?: string;
}

export interface ResultMessage {
  id: string;
  ok: boolean;
  result?: ToolOutput;
  error?: string;
}

export interface ToolOutput {
  text: string;
  /** Base64 image (capture_canvas); scripts from 0.4.0 on. */
  image?: { data: string; mimeType: string };
}
