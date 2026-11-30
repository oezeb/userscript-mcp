// Long-poll transport to the local bridge via GM_xmlhttpRequest
// (not subject to the page's CSP, CORS, or Private Network Access rules).
//
// Exactly one request is open at a time. Tampermonkey sends a script's requests one after
// another, across all tabs, so a request sent while any poll is held waits for that poll to end.
// The loop therefore polls, runs the commands it got, and sends their results in the next poll;
// the bridge keeps the shared queue moving (see Bridge.onPoll).

import {
  DEFAULT_PORT,
  POLL_HOLD_MS,
  TOKEN_HEADER,
  type Command,
  type PollRequest,
  type PollResponse,
  type ResultMessage,
  type TabInfo,
} from "../../shared/protocol.js";

// Substituted by the bridge when it serves the script. Kept as plain string literals.
const BAKED_TOKEN = "__USERSCRIPT_MCP_TOKEN__";
const BAKED_PORT = "__USERSCRIPT_MCP_PORT__";

export function getToken(): string {
  return GM_getValue<string>("token", "") || (BAKED_TOKEN.startsWith("__") ? "" : BAKED_TOKEN);
}
function getPort(): number {
  return GM_getValue<number>("port", 0) || (BAKED_PORT.startsWith("__") ? DEFAULT_PORT : Number(BAKED_PORT));
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function post<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    GM_xmlhttpRequest({
      method: "POST",
      url: `http://127.0.0.1:${getPort()}${path}`,
      headers: { "content-type": "application/json", [TOKEN_HEADER]: getToken() },
      data: JSON.stringify(body),
      timeout: timeoutMs,
      onload: (r) => {
        if (r.status === 200) {
          try {
            resolve(JSON.parse(r.responseText) as T);
          } catch (e) {
            reject(e);
          }
        } else reject(new HttpError(r.status, `HTTP ${r.status}: ${r.responseText}`));
      },
      onerror: () => reject(new HttpError(0, "bridge unreachable")),
      ontimeout: () => reject(new HttpError(0, "timeout")),
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface TransportOptions {
  info: () => TabInfo;
  /** Runs one command; never throws (errors are reported in the result). */
  execute: (cmd: Command) => Promise<ResultMessage>;
  /** Called when another page load claimed our tabId. */
  onSuperseded: () => void;
}

export function startTransport(opts: TransportOptions): void {
  void (async () => {
    let results: ResultMessage[] = [];
    let backoff = 1000;
    let warned = false;
    for (;;) {
      try {
        const body: PollRequest = { ...opts.info(), results };
        // Generous timeout: the request may first wait in the manager's queue behind other tabs' polls.
        const res = await post<PollResponse>("/api/poll", body, 2 * POLL_HOLD_MS + 10_000);
        results = []; // delivered
        backoff = 1000;
        warned = false;
        if (res.superseded) opts.onSuperseded();
        for (const cmd of res.commands) results.push(await opts.execute(cmd));
        // The bridge asks idle tabs to step aside while another tab is working.
        if (!res.commands.length && res.retryAfterMs) await sleep(Math.min(res.retryAfterMs, 5000));
      } catch (e) {
        // Unsent results are kept and retried with the next poll.
        const status = e instanceof HttpError ? e.status : 0;
        if ((status === 401 || status === 403) && !warned) {
          warned = true;
          console.info(
            `[userscript-mcp] bridge refused this tab (${status === 401 ? "bad or missing token" : "host not allowed"}). ` +
              `Use the userscript menu to set the token, or reinstall the script from the bridge.`,
          );
        }
        await sleep(status === 401 || status === 403 ? 30_000 : backoff);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  })();
}
