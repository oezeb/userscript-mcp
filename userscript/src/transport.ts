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
export function getPort(): number {
  return GM_getValue<number>("port", 0) || (BAKED_PORT.startsWith("__") ? DEFAULT_PORT : Number(BAKED_PORT));
}

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

class AbortedError extends Error {}

/** Sends a request; `onStart` receives a function that aborts it. */
function post<T>(path: string, body: unknown, timeoutMs: number, onStart?: (abort: () => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = GM_xmlhttpRequest({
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
      onabort: () => reject(new AbortedError("aborted")),
    });
    // Settle on abort ourselves: a request still waiting in the manager's queue may never get
    // an onabort (or any) callback, which would stall the loop. If a response arrives anyway, the
    // bridge re-sends any commands it carried (see Bridge.redeliverLost).
    onStart?.(() => {
      req.abort();
      reject(new AbortedError("aborted"));
    });
  });
}


export interface TransportOptions {
  info: () => TabInfo;
  /** Runs one command; never throws (errors are reported in the result). */
  execute: (cmd: Command) => Promise<ResultMessage>;
  /** Called when another page load claimed our tabId. */
  onSuperseded: () => void;
  /** Called whenever the link to the bridge changes state (for the status badge). */
  onState?: (s: LinkState) => void;
}

export type LinkStatus = "connecting" | "connected" | "unreachable" | "refused";

export interface LinkState {
  status: LinkStatus;
  /** Why the last request failed (unreachable/refused). */
  detail?: string;
  /** When a reply from the bridge last arrived. */
  lastOkAt?: number;
  /** When the next attempt is due, while backing off after a failure. */
  retryAt?: number;
  /** Build the server serves, from its last reply. */
  serverBuild?: string;
}

export interface Transport {
  /**
   * Re-sends this tab's info now (e.g. focus changed) by cutting short a held poll or a back-off
   * wait. Does nothing while commands run; their results carry fresh info anyway.
   */
  refresh(): void;
}

export function startTransport(opts: TransportOptions): Transport {
  let interrupt: (() => void) | null = null;
  /** A sleep that refresh() can cut short. */
  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const t = setTimeout(done, ms);
      function done() {
        clearTimeout(t);
        interrupt = null;
        resolve();
      }
      interrupt = done;
    });

  const state: LinkState = { status: "connecting" };
  const report = (patch: Partial<LinkState>) => {
    Object.assign(state, patch);
    opts.onState?.({ ...state });
  };

  void (async () => {
    let results: ResultMessage[] = [];
    let backoff = 1000;
    let warned = false;
    for (;;) {
      try {
        const body: PollRequest = { ...opts.info(), results };
        // Generous timeout: the request may first wait in the manager's queue behind other tabs' polls.
        const res = await post<PollResponse>("/api/poll", body, 2 * POLL_HOLD_MS + 10_000, (abort) => {
          interrupt = abort;
        });
        interrupt = null;
        report({ status: "connected", detail: undefined, retryAt: undefined, lastOkAt: Date.now(), serverBuild: res.serverBuild });
        results = []; // delivered
        backoff = 1000;
        warned = false;
        if (res.superseded) opts.onSuperseded();
        for (const cmd of res.commands) results.push(await opts.execute(cmd));
        // The bridge asks idle tabs to step aside while another tab is working.
        if (!res.commands.length && res.retryAfterMs) await wait(Math.min(res.retryAfterMs, 5000));
      } catch (e) {
        interrupt = null;
        // Aborted by refresh(): poll again at once. Results that rode on the aborted poll are
        // resent; the bridge ignores ones it already has.
        if (e instanceof AbortedError) continue;
        // Unsent results are kept and retried with the next poll.
        const status = e instanceof HttpError ? e.status : 0;
        if ((status === 401 || status === 403) && !warned) {
          warned = true;
          console.info(
            `[userscript-mcp] bridge refused this tab (${status === 401 ? "bad or missing token" : "host not allowed"}). ` +
              `Use the userscript menu to set the token, or reinstall the script from the bridge.`,
          );
        }
        const refused = status === 401 || status === 403;
        const delay = refused ? 30_000 : backoff;
        report({
          status: refused ? "refused" : "unreachable",
          detail: refused ? (status === 401 ? "bad or missing token" : "host not allowed") : e instanceof Error ? e.message : String(e),
          retryAt: Date.now() + delay,
        });
        await wait(delay);
        backoff = Math.min(backoff * 2, 30_000);
      }
    }
  })();

  return { refresh: () => interrupt?.() };
}
