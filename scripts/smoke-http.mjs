// Smoke test for HTTP mode: one long-running server, several MCP clients sharing its bridge.
//
//   npm run build && npm run smoke:http
//   then open http://127.0.0.1:17348/playground in a browser (no userscript manager needed).

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = Number(process.env.USERSCRIPT_MCP_PORT ?? 17348);
const BASE = `http://127.0.0.1:${PORT}`;
const HOME = join(tmpdir(), "userscript-mcp-smoke-http");

const proc = spawn(process.execPath, ["dist/server.js", "--http"], {
  env: {
    ...process.env, USERSCRIPT_MCP_DEV: "1", USERSCRIPT_MCP_PORT: String(PORT), USERSCRIPT_MCP_HOME: HOME,
    USERSCRIPT_MCP_ALLOWED_HOSTS: "127.0.0.1, *.example.com, example.org, *.example.org",
  },
  stdio: ["ignore", "inherit", "pipe"],
});
let stderr = "";
proc.stderr.on("data", (d) => {
  stderr += d;
  process.stderr.write(d);
});
const exited = new Promise((r) => proc.on("exit", r));
const cleanup = () => proc.kill();
process.on("exit", cleanup);

let failures = 0;
function expect(cond, msg) {
  if (!cond) {
    failures++;
    console.log(`  FAIL: ${msg}`);
  } else console.log(`  ok: ${msg}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let i = 0; !stderr.includes("MCP endpoint"); i++) {
  if (i > 100 || proc.exitCode != null) throw new Error("server did not start:\n" + stderr);
  await sleep(100);
}
const { mcpToken, token } = JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
expect(mcpToken && mcpToken !== token, "a separate MCP token is generated");

const script = await (await fetch(`${BASE}/userscript-mcp.user.js`)).text();
const matches = [...script.matchAll(/^\/\/ @match\s+(\S+)/gm)].map((m) => m[1]);
expect(matches.join(",") === "*://127.0.0.1/*,*://*.example.com/*,*://example.org/*,*://*.example.org/*", "install header matches only configured hosts");
const exclusions = [...script.matchAll(/^\/\/ @exclude\s+\/(.+)\/$/gm)].map((m) => new RegExp(m[1]));
expect(exclusions.length === 1 && exclusions[0].test("https://example.com:443/") && !exclusions[0].test("https://www.example.com/"), "only the unlisted bare domain is excluded");

/** Raw request, so the Host header can be set. */
function raw(path, { method = "POST", headers = {}, body = "" } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${BASE}${path}`, { method, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } });
expect(
  (await raw("/api/hello", { headers: { "x-userscript-mcp-token": token }, body: JSON.stringify({ url: "https://example.com/" }) })) === 403,
  "the bridge still rejects the unlisted bare domain",
);
expect((await raw("/mcp", { body: init })) === 401, "/mcp without a token is refused (401)");
expect((await raw("/mcp", { body: init, headers: { authorization: `Bearer ${token}` } })) === 401, "/mcp refuses the userscript's token (401)");
expect((await raw("/mcp", { body: init, headers: { authorization: `Bearer ${mcpToken}`, host: `evil.example:${PORT}` } })) === 403, "/mcp checks the Host header (403)");
expect(
  (await raw("/mcp", { body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }), headers: { authorization: `Bearer ${mcpToken}` } })) === 400,
  "/mcp without a session or initialize is rejected (400)",
);

async function connect(name) {
  const client = new Client({ name, version: "0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { authorization: `Bearer ${mcpToken}` } },
  });
  await client.connect(transport);
  const call = async (tool, args = {}) => {
    const res = await client.callTool({ name: tool, arguments: args });
    return res.content.map((c) => c.text).join("\n");
  };
  return { client, transport, call };
}

const a = await connect("smoke-a");
const b = await connect("smoke-b");
expect(a.transport.sessionId && b.transport.sessionId && a.transport.sessionId !== b.transport.sessionId, "two MCP clients get separate sessions");

console.log(`Waiting for a tab: open ${BASE}/playground`);
let tabId;
for (let i = 0; !tabId; i++) {
  if (i > 120) throw new Error("no tab connected");
  tabId = (await a.call("list_tabs")).match(/^[* ] (\S+)  "Playground/m)?.[1];
  if (!tabId) await sleep(500);
}

const [la, lb] = await Promise.all([a.call("list_tabs"), b.call("list_tabs")]);
expect(la.includes(tabId) && lb.includes(tabId), "both clients see the same tab");
expect(!la.includes("[outdated"), "the served script and bridge agree on the scoped build");
const [sa, sb] = await Promise.all([a.call("snapshot", { tabId }), b.call("snapshot", { tabId })]);
expect(sa.includes('heading "Playground page 1"') && sb.includes('heading "Playground page 1"'), "both clients snapshot the tab concurrently");

await a.transport.terminateSession();
await a.client.close();
await sleep(200);
expect(/session \w+ closed \(1 active\)/.test(stderr), "a closed session is cleaned up");
expect((await b.call("snapshot", { tabId, interactiveOnly: true })).includes("Sign up"), "the other client keeps working");

await b.client.close();
proc.kill();
await exited;
console.log(`\n${failures ? `${failures} FAILURE(S)` : "ALL PASSED"}`);
process.exit(failures ? 1 : 0);
