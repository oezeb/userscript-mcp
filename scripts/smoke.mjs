// End-to-end smoke test. Spawns the MCP server in dev mode, waits for a browser tab
// to connect, then drives the /playground page through the MCP tools.
//
//   npm run build && npm run smoke
//   then open http://127.0.0.1:17345/playground in any browser (no userscript manager needed).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Set USERSCRIPT_MCP_PORT to run alongside a server already using the default port.
const BASE = `http://127.0.0.1:${process.env.USERSCRIPT_MCP_PORT ?? 17345}`;
const HOME = join(tmpdir(), "userscript-mcp-smoke");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/server.js"],
  // Stable home so the token survives between runs and an already-open playground tab reconnects.
  env: { ...process.env, USERSCRIPT_MCP_DEV: "1", USERSCRIPT_MCP_ALLOW_EVAL: "1", USERSCRIPT_MCP_ALLOW_CANVAS_CAPTURE: "1", USERSCRIPT_MCP_HOME: HOME },
  stderr: "inherit",
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);

let failures = 0;
let defaultTab;
async function call(name, args = {}, { expectError = false, show = true } = {}) {
  if (defaultTab && name !== "list_tabs" && !("tabId" in args)) args = { ...args, tabId: defaultTab };
  const res = await client.callTool({ name, arguments: args });
  const text = res.content.map((c) => c.text).join("\n");
  const bad = !!res.isError !== expectError;
  if (bad) failures++;
  if (show || bad) console.log(`\n=== ${name} ${JSON.stringify(args)}${bad ? "  <-- UNEXPECTED" : ""}\n${text}`);
  return text;
}
function refOf(text, pattern) {
  const line = text.split("\n").find((l) => pattern.test(l));
  const m = line?.match(/\[ref=(\w+)\]/);
  if (!m) throw new Error(`no ref for ${pattern} in:\n${text}`);
  return m[1];
}
function expect(cond, msg) {
  if (!cond) {
    failures++;
    console.log(`  FAIL: ${msg}`);
  } else console.log(`  ok: ${msg}`);
}

// Two tabs: the shim runs requests one at a time across tabs, like Tampermonkey, so this catches
// a command's result queuing behind the other tab's held poll.
console.log(`Waiting for two tabs: open ${BASE}/playground in two browser tabs`);
const tabIds = (t) => [...t.matchAll(/^[* ] (\S+)  "/gm)].map((m) => m[1]);
for (let i = 0; ; i++) {
  const t = await call("list_tabs", {}, { show: false });
  if (tabIds(t).length >= 2) break;
  if (i > 120) throw new Error("two tabs did not connect");
  await new Promise((r) => setTimeout(r, 500));
}
const tabs = await call("list_tabs");
const [tabId, otherTab] = tabIds(tabs);
defaultTab = tabId;
expect(!tabs.includes("[outdated") && /serving userscript build \d+\.\d+\.\d+\+[0-9a-f]{7}/.test(tabs), "tabs run the served build");

// Let both tabs settle into held polls first, then make sure commands don't wait behind them.
await new Promise((r) => setTimeout(r, 1500));
for (const id of [tabId, otherTab, tabId]) {
  const t0 = Date.now();
  await call("console_logs", { tabId: id, limit: 1 }, { show: false });
  await call("console_logs", { tabId: id, limit: 1 }, { show: false });
  expect(Date.now() - t0 < 2000, `two trivial commands on ${id} answered quickly with two tabs open (${Date.now() - t0}ms)`);
}

// A focus change cuts the poll short. When that poll is still waiting in the manager's queue
// (here: the shim's lock is taken for 1.5s, as another tab's held poll would), the shim fires no
// callback for the abort; the tab must not stall. The result of this very call rides on that poll.
{
  const t0 = Date.now();
  await call("evaluate", {
    code:
      `navigator.locks.request("gm-xhr", () => new Promise((r) => setTimeout(r, 1500))); ` +
      `setTimeout(() => window.dispatchEvent(new Event("blur")), 500); "ok"`,
  }, { show: false });
  expect(Date.now() - t0 < 4000, `a focus change while the poll is queued doesn't stall the tab (${Date.now() - t0}ms)`);
}

const snap = await call("snapshot");
expect(snap.includes('heading "Playground page 1"'), "snapshot has heading");
expect(snap.includes('button "Shadow button"'), "snapshot walks shadow DOM");

// Status badge: mounted on <html>, invisible to snapshots, and lets clicks through while a command runs.
expect(!snap.includes("userscript-mcp") && !snap.includes("Tab id"), "status badge stays out of snapshots");
{
  const corner = `document.elementFromPoint(document.documentElement.clientWidth - 18, document.documentElement.clientHeight - 18)?.tagName`;
  let r = await call("evaluate", {
    code: `(() => { const b = document.querySelector("userscript-mcp-status"); ` +
      `setTimeout(() => { window.__idleHit = ${corner}; }, 300); ` +
      `return "parent=" + b?.parentNode?.nodeName + " during=" + ${corner}; })()`,
  }, { show: false });
  expect(r.includes("parent=HTML"), "status badge is mounted on <html>");
  expect(/during=(?!USERSCRIPT-MCP-STATUS)/.test(r), "status badge lets clicks through while a command runs");
  await new Promise((r) => setTimeout(r, 400));
  r = await call("evaluate", { code: "window.__idleHit" }, { show: false });
  expect(r.includes("USERSCRIPT-MCP-STATUS"), "status badge is hoverable when idle");
}
expect(/clickable "Clickable card/.test(snap), "cursor:pointer div is clickable");

const found = await call("find", { role: "textbox" });
const email = refOf(found, /textbox "Email"/);
const password = refOf(found, /textbox "Password"/);
const notes = refOf(found, /textbox "Notes"/);
const plan = refOf(snap, /combobox "Plan"/);
const terms = refOf(snap, /checkbox "I accept the terms"/);

let out = await call("fill_form", { fields: [{ ref: email, value: "a@b.co" }, { ref: password, value: "hunter2" }, { ref: terms, value: "true" }] });
expect(out.includes('value="a@b.co"') && out.includes("checked"), "fill_form diff shows values");
expect(!out.includes("hunter2"), "password is masked");
out = await call("select_option", { ref: plan, values: ["Pro"] });
await call("select_option", { ref: plan, values: ["Enterprise"] }, { expectError: true });

out = await call("click", { ref: refOf(snap, /button "Sign up"/) });
expect(out.includes("Submitted: a@b.co / pro / terms=true"), "form submitted with values");

out = await call("click", { ref: refOf(snap, /button "Add item"/) });
expect(out.includes("+ - listitem") || out.includes("Item 2"), "diff shows new item");

out = await call("click", { ref: refOf(snap, /button "Delete all"/) });
expect(out.includes("Dialog (confirm)"), "confirm dialog reported");

out = await call("click", { ref: refOf(snap, /button "Fetch echo"/) });
expect(out.includes("Echo: hello"), "fetch result visible after settle");

await call("click", { ref: refOf(snap, /button "Show later"/) });
out = await call("wait_for", { text: "Loaded late!", timeoutMs: 5000 });
expect(out.includes("Condition met"), "wait_for text");
await call("wait_for", { text: "never appears", timeoutMs: 500 }, { expectError: true });

out = await call("click", { ref: refOf(snap, /clickable "Clickable card/) });
expect(out.includes("Card clicked"), "clickable div works");
out = await call("click", { ref: refOf(snap, /button "Shadow button"/) });
expect(out.includes("shadow clicked"), "shadow DOM click");

expect(/link "Wrapped link" \[href=\/playground\?page=2\]/.test(snap), "pointer wrapper keeps the inner link");
out = await call("find", { query: "中文" });
expect(out.includes("中文测试"), "non-ASCII find query");
const frameSnap = await call("snapshot", { interactiveOnly: true }, { show: false });
out = await call("click", { ref: refOf(frameSnap, /button "Frame button"/) });
expect(out.includes("frame clicked"), "click inside same-origin iframe");
out = await call("fill", { ref: refOf(frameSnap, /textbox "Frame field"/), value: "你好" });
expect(out.includes('value="你好"'), "fill inside iframe with non-ASCII value");

expect(snap.includes("- text: 正在加载 splittext next line"), "text split across inline elements is merged");
out = await call("get_text", { ref: refOf(frameSnap, /textbox "Frame field"/) });
expect(out.includes("你好"), "get_text returns a field's value");
expect(/canvas \[id=chart\] \[120x40\] \[drawn, no text\]/.test(snap), "snapshot reports canvas elements");
out = await call("get_text", { ref: refOf(snap, /canvas \[id=chart\]/) });
expect(out.includes("no text: the content is drawn on 1 canvas element"), "get_text explains canvas content");
{
  // Images aren't text, so call the client directly.
  const res = await client.callTool({ name: "capture_canvas", arguments: { tabId, ref: refOf(snap, /canvas \[id=chart\]/) } });
  const img = res.content.find((c) => c.type === "image");
  const png = img && Buffer.from(img.data, "base64");
  expect(!res.isError && img?.mimeType === "image/png" && png?.subarray(1, 4).toString() === "PNG", "capture_canvas returns a PNG");
  expect(png?.readUInt32BE(16) === 120 && png?.readUInt32BE(20) === 40, "captured image has the canvas size");
  const small = await client.callTool({ name: "capture_canvas", arguments: { tabId, ref: refOf(snap, /canvas \[id=chart\]/), maxWidth: 60 } });
  const spng = Buffer.from(small.content.find((c) => c.type === "image")?.data ?? "", "base64");
  expect(spng.length > 24 && spng.readUInt32BE(16) === 60 && spng.readUInt32BE(20) === 20, "capture_canvas scales to maxWidth");
}
{
  const s = await call("snapshot", { interactiveOnly: true }, { show: false });
  const long = refOf(s, /iframe "Long frame"/);
  out = await call("scroll", { ref: long, direction: "down" });
  expect(/Scrolled down inside <iframe>; position [1-9]\d* of [1-9]\d*px/.test(out), "scroll inside a same-origin iframe");
  out = await call("scroll", { ref: long, direction: "down", pages: 10 });
  out = await call("scroll", { ref: long, direction: "down" });
  expect(out.includes("Nothing moved") && out.includes("already at the bottom"), "scroll reports the end of a frame");
  out = await call("scroll", { ref: refOf(s, /iframe "Tall frame"/), direction: "down" });
  expect(/Scrolled down inside <iframe>; position [1-9]\d* of 30\dpx/.test(out), "a frame that doesn't scroll itself scrolls its container");
  const wheelRef = refOf(await call("find", { query: "Wheel target" }, { show: false }), /Wheel target/);
  out = await call("scroll", { ref: wheelRef, direction: "down" });
  expect(out.includes("the page handled it itself") && out.includes("wheel down"), "wheel-handling widgets get a wheel event");
}
out = await call("get_text", { ref: refOf(frameSnap, /iframe "Inner frame"/) });
expect(out.includes("frame clicked"), "get_text reads an iframe's content");

out = await call("type", { ref: notes, text: "hello world" });
expect(out.includes('value="hello world"'), "type into contenteditable");
out = await call("press_key", { ref: email, key: "Control+a" });
out = await call("press_key", { key: "Backspace" });

out = await call("console_logs");
expect(out.includes("added item") && out.includes("deleted"), "console captured");
out = await call("network_log", { filter: "echo" });
expect(out.includes("/playground/echo?q=hello → 200"), "network captured");
out = await call("evaluate", { code: "document.querySelectorAll('li').length" });

await call("click", { ref: "zz1" }, { expectError: true });

out = await call("navigate", { url: `${BASE}/playground?page=2` });
expect(out.includes('heading "Playground page 2"'), "navigate returns new snapshot");
await call("click", { ref: email }, { expectError: true }); // stale ref from previous load
const tabs2 = await call("list_tabs");
expect(tabs2.includes(tabId), "tab id survives navigation");

out = await call("go_back");
expect(out.includes('heading "Playground page 1"'), "go_back");

const snap3 = await call("snapshot", { interactiveOnly: true });
out = await call("click", { ref: refOf(snap3, /link "Page 2"/) });
expect(out.includes("navigated"), "click that navigates resolves as navigation");

// Fake tabs below talk to the bridge API directly.
const { token } = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));

// A command whose response was lost (the tab cut its poll short) is re-sent with the next poll.
{
  const poll = (results) =>
    fetch(`${BASE}/api/poll`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-userscript-mcp-token": token },
      body: JSON.stringify({ tabId: "tfake", loadId: "f1", url: `${BASE}/fake`, title: "fake", focused: false, visible: false, results }),
    }).then((r) => r.json());
  const held = poll([]); // registers the tab; held until a command arrives
  await new Promise((r) => setTimeout(r, 200));
  const pendingCall = call("console_logs", { tabId: "tfake" }, { show: false });
  const first = await held; // delivered here, then "lost": never run
  const again = await poll([]); // no result for it, so the bridge sends it again
  const id = first.commands[0]?.id;
  expect(!!id && again.commands[0]?.id === id, "a command whose response was lost is re-sent");
  poll([{ id, ok: true, result: { text: "fake ran" } }]).catch(() => {}); // held afterwards; not awaited
  expect((await pendingCall).includes("fake ran"), "the re-sent command's result reaches the caller");
}

// A tab that cuts its poll short (to report focus) must not wait behind other tabs' held polls.
{
  const poll = (tabId, signal) =>
    fetch(`${BASE}/api/poll`, {
      method: "POST",
      signal,
      headers: { "content-type": "application/json", "x-userscript-mcp-token": token },
      body: JSON.stringify({ tabId, loadId: `${tabId}-1`, url: `${BASE}/fake`, title: tabId, focused: false, visible: false, results: [] }),
    }).then((r) => r.json());
  const ctrl = new AbortController();
  const a = poll("tfocus", ctrl.signal).catch(() => "aborted");
  const b = poll("tother");
  await new Promise((r) => setTimeout(r, 300));
  const t0 = Date.now();
  ctrl.abort();
  const released = await Promise.race([b, new Promise((r) => setTimeout(() => r("still held"), 2000))]);
  await a;
  expect(released?.retryAfterMs > 0 && Date.now() - t0 < 1000, `cancelling a poll releases other tabs' held polls (${Date.now() - t0}ms)`);
  // A poll that was already queued ahead of the cancelling tab's next one isn't held either...
  const queued = await Promise.race([poll("tother"), new Promise((r) => setTimeout(() => r("held"), 1000))]);
  expect(queued?.retryAfterMs > 0, "polls arriving right after a cancel step aside");
  // ...until the cancelling tab's poll gets through; then holding resumes.
  const back = poll("tfocus").catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  const held = await Promise.race([poll("tother").then(() => "answered"), new Promise((r) => setTimeout(() => r("held"), 1000))]);
  expect(held === "held", "holding resumes once the cancelling tab has polled");
  void back;
}

// A tab reporting an old build must be flagged.
await fetch(`${BASE}/api/hello`, {
  method: "POST",
  headers: { "content-type": "application/json", "x-userscript-mcp-token": token },
  body: JSON.stringify({ tabId: "tstale", loadId: "x", url: `${BASE}/playground`, title: "stale", focused: false, visible: false, build: "0.1.0+0000000" }),
});
out = await call("list_tabs");
expect(out.includes("tstale") && out.includes("[outdated userscript 0.1.0+0000000]") && out.includes("reinstall"), "stale build is flagged");

console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL PASSED"}`);
await client.close();
process.exit(failures ? 1 : 0);
