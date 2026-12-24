import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import {
  POLL_HOLD_MS,
  PORT_PLACEHOLDER,
  TOKEN_HEADER,
  TOKEN_PLACEHOLDER,
  type Command,
  type PollRequest,
  type PollResponse,
  type ResultMessage,
  type TabInfo,
  type ToolOutput,
} from "../../shared/protocol.js";
import { hostAllowed, userscriptMatches, type Config } from "./config.js";
import { playgroundHtml } from "./playground.js";

/** A tab counts as connected if it polled within this window (polls can wait in the manager's queue). */
const ALIVE_MS = POLL_HOLD_MS + 15_000;
/** How long idle tabs wait before polling again while another tab is busy. */
const STEP_ASIDE_MS = 300;
/** Shortest hold when many tabs share the manager's request queue. */
const MIN_HOLD_MS = 2_000;
/** After a tab cuts its poll short, how long other tabs' polls step aside for its next one. */
const MAKE_WAY_MS = 1_500;
const MAX_BODY = 5 * 1024 * 1024;

export interface TabState extends TabInfo {
  lastSeen: number;
  lastFocusedAt: number;
  queue: Command[];
  waiter?: { res: http.ServerResponse; timer: NodeJS.Timeout };
}

/** What a forwarded command resolves to: the userscript's output, or a navigation notice. */
export type CommandResult = ToolOutput | { navigated: true; url: string; title: string };

interface Pending {
  tabId: string;
  /** Page load the command was delivered to; undefined while still queued. */
  loadId?: string;
  tool: string;
  /** Kept so it can be re-sent if the response that delivered it was lost. */
  command: Command;
  resolve: (v: CommandResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  sentAt: number;
}

const log = (...args: unknown[]) => console.error("[userscript-mcp]", ...args);
/** USERSCRIPT_MCP_DEBUG=1 logs command delivery and results to stderr. */
const debug =
  process.env.USERSCRIPT_MCP_DEBUG === "1"
    ? (...args: unknown[]) => log(new Date().toISOString().slice(11, 23), ...args)
    : () => {};
const short = (id: string) => id.slice(0, 8);

export class Bridge extends EventEmitter {
  readonly tabs = new Map<string, TabState>();
  private pending = new Map<string, Pending>();
  private server?: http.Server;
  /** Set when the HTTP server failed to start (e.g. port in use). */
  startError?: string;
  /** Serves /mcp in HTTP mode (after the host and bearer-token checks). */
  mcpHandler?: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;

  private readonly matches: string;

  constructor(
    private cfg: Config,
    private userscriptPath: string,
  ) {
    super();
    this.matches = userscriptMatches(cfg);
  }

  get installUrl(): string {
    return `http://127.0.0.1:${this.cfg.port}/userscript-mcp.user.js`;
  }

  private buildCache?: { mtimeMs: number; src: string; build?: string };

  private userscript() {
    const { mtimeMs } = fs.statSync(this.userscriptPath);
    if (this.buildCache?.mtimeMs === mtimeMs) return this.buildCache;

    const template = fs.readFileSync(this.userscriptPath, "utf8");
    const matchLine = /^\/\/ @match[ \t]+\*:\/\/\*\/\*$/m;
    if (!matchLine.test(template)) throw new Error("Missing userscript @match template; run `npm run build`");
    let src = template.replace(matchLine, this.matches);
    let build = src.match(/"(\d+\.\d+\.\d+\+[0-9a-f]{7})"/)?.[1];
    // Flag stale installs after a scope change, without hashing the user's token.
    if (build && src !== template) {
      const hash = createHash("sha256").update(src).digest("hex").slice(0, 7);
      const scopedBuild = `${build.split("+")[0]}+${hash}`;
      src = src.replaceAll(build, scopedBuild);
      build = scopedBuild;
    }
    return (this.buildCache = { mtimeMs, src, build });
  }

  /** Build id of the userscript this server serves (re-read when dist/ is rebuilt). */
  expectedBuild(): string | undefined {
    try {
      return this.userscript().build;
    } catch {
      return undefined;
    }
  }

  /** A warning when the tab runs a different userscript build than the server serves. */
  outdatedNote(tab: TabState): string | null {
    const expected = this.expectedBuild();
    if (!expected || tab.build === expected) return null;
    return (
      `Warning: tab ${tab.tabId} runs userscript build ${tab.build ?? "older than 0.2.0"}, but the server serves ${expected}. ` +
      `Reinstall the userscript from ${this.installUrl} and reload the tab.`
    );
  }

  start(): Promise<void> {
    return new Promise((resolve) => {
      const server = http.createServer((req, res) => {
        this.handle(req, res).catch((err: unknown) => {
          log("request error", err);
          if (!res.headersSent) send(res, 500, { error: String(err) });
        });
      });
      server.on("error", (err: NodeJS.ErrnoException) => {
        this.startError =
          err.code === "EADDRINUSE"
            ? `Port ${this.cfg.port} is already in use (another userscript-mcp instance?). Set USERSCRIPT_MCP_PORT to use another port.`
            : `Bridge failed to start: ${err.message}`;
        log(this.startError);
        resolve();
      });
      server.listen(this.cfg.port, this.cfg.bindHost, () => {
        log(`bridge listening on http://${this.cfg.bindHost}:${this.cfg.port}`);
        log(`install the userscript from ${this.installUrl}`);
        resolve();
      });
      this.server = server;
    });
  }

  stop(): void {
    this.server?.close();
  }

  // ---------------------------------------------------------------- HTTP

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // DNS-rebinding guard: only accept requests addressed to the loopback host.
    const host = (req.headers.host ?? "").toLowerCase();
    if (host !== `127.0.0.1:${this.cfg.port}` && host !== `localhost:${this.cfg.port}`) {
      return send(res, 403, { error: "bad host" });
    }
    const url = new URL(req.url ?? "/", `http://${host}`);

    if (url.pathname === "/mcp") {
      if (!this.mcpHandler) return send(res, 404, { error: "MCP over HTTP is off; start with --http" });
      const auth = req.headers.authorization;
      const bearer = typeof auth === "string" && /^Bearer /i.test(auth) ? auth.slice(7).trim() : undefined;
      if (!safeEqual(bearer, this.cfg.mcpToken)) {
        res.setHeader("www-authenticate", "Bearer");
        return send(res, 401, { error: "missing or bad bearer token" });
      }
      return this.mcpHandler(req, res);
    }

    if (req.method === "GET") {
      if (url.pathname === "/userscript-mcp.user.js") return this.serveUserscript(res);
      if (this.cfg.dev && url.pathname === "/playground") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return void res.end(playgroundHtml(url.searchParams.get("page") ?? "1"));
      }
      if (this.cfg.dev && url.pathname === "/playground/echo") {
        return send(res, 200, { echo: url.searchParams.get("q"), at: Date.now() });
      }
      return send(res, 404, { error: "not found" });
    }

    if (req.method !== "POST" || !url.pathname.startsWith("/api/")) {
      return send(res, 404, { error: "not found" });
    }
    if (!this.checkToken(req.headers[TOKEN_HEADER])) return send(res, 401, { error: "bad token" });

    const body = await readJson(req);
    switch (url.pathname) {
      case "/api/poll": {
        const { results, ...info } = body as PollRequest;
        for (const r of results ?? []) this.onResult(r);
        return this.onPoll(info, res, Array.isArray(results));
      }
      case "/api/hello": {
        const info = body as TabInfo;
        if (!hostAllowed(this.cfg, info.url)) return send(res, 403, { error: "host not allowed" });
        this.upsertTab(info);
        return send(res, 200, {});
      }
      case "/api/result":
        this.onResult(body as ResultMessage);
        return send(res, 200, {});
      default:
        return send(res, 404, { error: "not found" });
    }
  }

  private serveUserscript(res: http.ServerResponse): void {
    if (!fs.existsSync(this.userscriptPath)) {
      return send(res, 500, { error: "userscript not built; run `npm run build`" });
    }
    const src = this.userscript().src
      .replaceAll(TOKEN_PLACEHOLDER, this.cfg.token)
      .replaceAll(PORT_PLACEHOLDER, String(this.cfg.port));
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(src);
  }

  private checkToken(header: string | string[] | undefined): boolean {
    return safeEqual(header, this.cfg.token);
  }

  private onPoll(info: TabInfo, res: http.ServerResponse, carriesResults = false): void {
    if (!hostAllowed(this.cfg, info.url)) return send(res, 403, { error: "host not allowed" });
    const tab = this.upsertTab(info);
    debug(`poll ← ${tab.tabId}/${tab.loadId} queued=${tab.queue.length} replacing=${!!tab.waiter}`);
    if (carriesResults) this.redeliverLost(tab);
    if (this.makeWayFor?.tabId === tab.tabId) this.makeWayFor = undefined; // it got through

    // Replace any poll still held for this tab.
    if (tab.waiter) this.answerWaiter(tab, { commands: [] });

    if (tab.queue.length) return send(res, 200, this.withBuild(this.drain(tab)));
    // Tampermonkey runs the script's requests one at a time across all tabs. While any tab has
    // work in flight, holding this poll would park that tab's next request (its result, or a
    // new page's first poll) behind it, so answer at once and have this tab back off briefly.
    if (this.busy() || this.makingWay()) {
      debug(`poll → ${tab.tabId} step aside (${this.busy() ? "busy" : `making way for ${this.makeWayFor?.tabId}`})`);
      return send(res, 200, this.withBuild({ commands: [], retryAfterMs: STEP_ASIDE_MS }));
    }

    const timer = setTimeout(() => {
      if (tab.waiter?.res === res) this.answerWaiter(tab, this.drain(tab));
    }, this.holdMs());
    tab.waiter = { res, timer };
    // The response's "close" fires when the client goes away (or after we answer). The request's
    // "close" is useless here: it fires as soon as the body has been read.
    res.on("close", () => {
      if (tab.waiter?.res === res) {
        debug(`poll ✕ ${tab.tabId} client disconnected`);
        clearTimeout(timer);
        tab.waiter = undefined;
        tab.lastSeen = Date.now();
        // Usually the tab cut its poll short to report a focus change, and its next poll is now
        // queued in the manager behind other tabs' polls: release the held ones, and don't hold
        // those already queued ahead of it either, until it arrives (or MAKE_WAY_MS passes).
        this.makeWayFor = { tabId: tab.tabId, until: Date.now() + MAKE_WAY_MS };
        this.releaseOthers(tab);
      }
    });
  }

  /**
   * The userscript runs every command it receives before polling again, and sends the results
   * with that poll (already applied by now). A command delivered to this page load that is still
   * pending therefore never arrived: the response carrying it was lost, e.g. because the tab cut
   * the poll short to report a focus change. Queue it again.
   */
  private redeliverLost(tab: TabState): void {
    const lost = [...this.pending.values()].filter((p) => p.tabId === tab.tabId && p.loadId === tab.loadId);
    for (const p of lost) {
      debug(`redeliver ${p.tool} ${short(p.command.id)} → ${tab.tabId}/${tab.loadId}`);
      p.loadId = undefined;
    }
    tab.queue.unshift(...lost.map((p) => p.command));
  }

  private onResult(msg: ResultMessage): void {
    const p = this.pending.get(msg.id);
    if (!p) {
      debug(`late result ${short(msg.id)} ok=${msg.ok} (already timed out or navigated)`);
      return;
    }
    debug(`result ${p.tool} ${short(msg.id)} ok=${msg.ok} after ${Date.now() - p.sentAt}ms`);
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result ?? { text: "" });
    else p.reject(new Error(msg.error ?? "command failed"));
  }

  private upsertTab(info: TabInfo): TabState {
    const now = Date.now();
    let tab = this.tabs.get(info.tabId);
    if (!tab) {
      tab = { ...info, lastSeen: now, lastFocusedAt: 0, queue: [] };
      this.tabs.set(info.tabId, tab);
    } else if (tab.loadId !== info.loadId) {
      // New page load in this tab. An old page that is somehow still polling
      // (duplicated tab) gets told to pick a new id.
      if (tab.waiter) this.answerWaiter(tab, { commands: [], superseded: true });
      const oldLoad = tab.loadId;
      Object.assign(tab, info);
      this.resolveNavigated(tab, oldLoad);
    } else {
      Object.assign(tab, info);
    }
    tab.lastSeen = now;
    if (info.focused) tab.lastFocusedAt = now;
    // Polls are up to POLL_HOLD_MS apart; the page's own focus timestamp is fresher.
    if (info.focusedAt) tab.lastFocusedAt = Math.max(tab.lastFocusedAt, Math.min(info.focusedAt, now));
    this.emit("tab", tab);
    return tab;
  }

  /** Commands in flight on a page that navigated away will never answer; treat the navigation as their result. */
  private resolveNavigated(tab: TabState, oldLoadId: string): void {
    for (const [id, p] of this.pending) {
      if (p.tabId === tab.tabId && p.loadId === oldLoadId) {
        this.pending.delete(id);
        clearTimeout(p.timer);
        p.resolve({ navigated: true, url: tab.url, title: tab.title });
      }
    }
  }

  private drain(tab: TabState): PollResponse {
    const commands = tab.queue.splice(0);
    for (const c of commands) {
      const p = this.pending.get(c.id);
      if (p) p.loadId = tab.loadId; // delivered to this page load
      debug(`deliver ${c.tool} ${short(c.id)} → ${tab.tabId}/${tab.loadId}`);
    }
    return { commands };
  }

  /** Work is in flight: a command is pending, or a navigation is waiting for its new page. */
  private busy(): boolean {
    return this.pending.size > 0 || this.loadWaits > 0;
  }
  private loadWaits = 0;

  /** A tab whose next poll is on its way through the manager's queue (see onPoll's "close"). */
  private makeWayFor?: { tabId: string; until: number };
  private makingWay(): boolean {
    if (this.makeWayFor && Date.now() > this.makeWayFor.until) this.makeWayFor = undefined;
    return !!this.makeWayFor;
  }

  /** Releases every held poll except `except`'s, so the manager's shared queue moves on. */
  private releaseOthers(except?: TabState): void {
    for (const t of this.tabs.values()) {
      if (t !== except && t.waiter) this.answerWaiter(t, { commands: [], retryAfterMs: STEP_ASIDE_MS });
    }
  }

  /** Polls take turns in the manager's queue, so split the hold among tabs to keep each one seen. */
  private holdMs(): number {
    const n = [...this.tabs.values()].filter((t) => this.isAlive(t)).length;
    return Math.max(MIN_HOLD_MS, Math.floor(POLL_HOLD_MS / Math.max(1, n)));
  }

  private answerWaiter(tab: TabState, body: PollResponse): void {
    const w = tab.waiter;
    if (!w) return;
    tab.waiter = undefined;
    clearTimeout(w.timer);
    debug(`poll → ${tab.tabId} commands=${body.commands.length}${body.superseded ? " superseded" : ""}`);
    send(w.res, 200, this.withBuild(body));
  }

  /** Poll replies name the build this server serves, so a tab can show that it is outdated. */
  private withBuild(body: PollResponse): PollResponse {
    const serverBuild = this.expectedBuild();
    return serverBuild ? { ...body, serverBuild } : body;
  }

  // ---------------------------------------------------------------- API for tools

  isAlive(tab: TabState): boolean {
    return !!tab.waiter || Date.now() - tab.lastSeen < ALIVE_MS || this.isBusy(tab);
  }

  /** The tab is running commands it received (it has no poll open while it does). */
  private isBusy(tab: TabState): boolean {
    for (const p of this.pending.values()) {
      if (p.tabId === tab.tabId && p.loadId === tab.loadId) return true;
    }
    return false;
  }

  liveTabs(): TabState[] {
    return [...this.tabs.values()]
      .filter((t) => this.isAlive(t))
      .sort(
        (a, b) =>
          b.lastFocusedAt - a.lastFocusedAt || Number(b.visible) - Number(a.visible) || b.lastSeen - a.lastSeen,
      );
  }

  resolveTab(tabId?: string): TabState {
    if (this.startError) throw new Error(this.startError);
    if (tabId) {
      const tab = this.tabs.get(tabId);
      if (!tab || !this.isAlive(tab)) {
        throw new Error(`Tab ${tabId} is not connected. Call list_tabs to see connected tabs.`);
      }
      return tab;
    }
    const [tab] = this.liveTabs();
    if (!tab) {
      throw new Error(
        `No browser tabs are connected. Open a page in a browser with the userscript installed ` +
          `(install it from ${this.installUrl} using Tampermonkey or Violentmonkey).`,
      );
    }
    return tab;
  }

  send(tabId: string, tool: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<CommandResult> {
    const tab = this.resolveTab(tabId);
    const id = randomUUID();
    return new Promise<CommandResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        const delivered = this.pending.get(id)?.loadId !== undefined;
        this.pending.delete(id);
        const idx = tab.queue.findIndex((c) => c.id === id);
        if (idx >= 0) tab.queue.splice(idx, 1);
        debug(`timeout ${tool} ${short(id)} delivered=${delivered}`);
        reject(
          new Error(
            `Timed out after ${timeoutMs}ms waiting for tab ${tabId} to finish ${tool}. ` +
              (delivered
                ? "The tab received the command but did not answer; an earlier command may still be running there (reloading the tab clears it)."
                : "The tab never picked the command up; it may have stopped polling."),
          ),
        );
      }, timeoutMs);
      this.pending.set(id, { tabId, tool, command: { id, tool, args }, resolve, reject, timer, sentAt: Date.now() });
      tab.queue.push({ id, tool, args });
      if (tab.waiter) this.answerWaiter(tab, this.drain(tab));
      // The target's poll may be queued in the manager behind another tab's held poll.
      this.releaseOthers(tab);
    });
  }

  /** Resolves once `tabId` reports a page load other than `prevLoadId`. */
  waitForLoad(tabId: string, prevLoadId: string, timeoutMs: number): Promise<TabState> {
    const current = this.tabs.get(tabId);
    if (current && current.loadId !== prevLoadId) return Promise.resolve(current);
    // Let the new page's first poll through the manager's queue.
    this.loadWaits++;
    this.releaseOthers();
    return new Promise((resolve, reject) => {
      const onTab = (tab: TabState) => {
        if (tab.tabId === tabId && tab.loadId !== prevLoadId) {
          cleanup();
          resolve(tab);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`Tab ${tabId} did not finish loading within ${timeoutMs}ms.`));
      }, timeoutMs);
      const cleanup = () => {
        this.loadWaits--;
        clearTimeout(timer);
        this.off("tab", onTab);
      };
      this.on("tab", onTab);
    });
  }
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  // ASCII-only body: userscript managers may decode responses as Latin-1 regardless of the
  // charset, which garbled non-ASCII command args (e.g. a Chinese `find` query) before 0.3.1.
  res.end(JSON.stringify(body).replace(/[\u007f-￿]/g, (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")));
}

function safeEqual(given: unknown, expected: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function readJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}
