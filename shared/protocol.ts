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
 * The userscript keeps exactly one request open at a time: userscript managers may send a
 * script's requests one after another, so a result posted while a poll is held would wait for
 * the poll to end. Results therefore ride on the next poll.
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
}

export interface ResultMessage {
  id: string;
  ok: boolean;
  result?: ToolOutput;
  error?: string;
}

export interface ToolOutput {
  text: string;
}
