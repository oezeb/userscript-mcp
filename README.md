# userscript-mcp

An MCP server that lets an AI agent inspect and control web pages in **your real browser**, with your logins and extensions, through a userscript (Tampermonkey or Violentmonkey).

```
MCP client ⇄ stdio ⇄ server (Node) ⇄ HTTP long-poll on 127.0.0.1:17345 ⇄ userscript in each tab
```

The userscript talks to the bridge with `GM_xmlhttpRequest`. That way the page's CSP, CORS, and Chrome's Private Network Access checks don't apply.

## Setup

```sh
npm install
npm run build
```

Register the server with your MCP client. For example, with Claude Code:

```sh
claude mcp add userscript -- node /absolute/path/to/userscript-mcp/dist/server.js
```

While the server is running, open **http://127.0.0.1:17345/userscript-mcp.user.js** in a browser that has Tampermonkey or Violentmonkey. The bridge serves the script with your token already in it. Reload any open tabs, and they show up in `list_tabs`.

The token is generated on first run and stored in `~/.userscript-mcp/config.json`. If you install `dist/userscript-mcp.user.js` by hand instead, set the token from the userscript manager's menu ("Set MCP bridge token").

Each tab shows a small status dot in its bottom-right corner:

| Colour | Meaning |
|---|---|
| Green | Connected to the bridge |
| Blue, pulsing | Running a command |
| Yellow | Connecting, or connected with an outdated script (reinstall and reload) |
| Red | Bridge unreachable, or it refused the tab (token or host) |

Hover or click the dot for details: the build, bridge port, last contact, tab id and last command. Turn it off for all sites with "Toggle status badge" in the userscript menu. The dot sits outside the page's `<body>` in a closed shadow root, so snapshots don't include it. It lets clicks through while a command runs. Pages can still detect that it exists.

## Tools

| Tool | Purpose |
|---|---|
| `list_tabs` | Lists connected tabs. The first one is the default target. |
| `snapshot` | Accessibility-tree outline with refs (`[ref=qf12]`). Options: `scope`, `interactiveOnly`, `maxLength`. |
| `find` | Search by text/name, role, or CSS selector. Returns refs. |
| `get_text` | Visible text of an element or of the whole page. |
| `click`, `hover` | Full pointer/mouse event sequence. `click` supports right/middle button, double-click, and modifiers. |
| `fill`, `fill_form` | Sets values in a way React/Vue notice. Handles inputs, textareas, contenteditable, selects, checkboxes. |
| `select_option` | Native `<select>`, by value or label. |
| `type`, `press_key` | Key-by-key typing and chords (`Control+a`, `Enter`, `Tab`...), with the default actions emulated (submit on Enter, focus moves on Tab). |
| `scroll` | Scrolls an element into view, or scrolls the page (or the app's main scroll container) by pages. |
| `wait_for` | Waits for text to appear, text to disappear, or a selector to match. |
| `navigate`, `go_back`, `reload` | Wait for the load, then return a snapshot. |
| `console_logs`, `network_log` | Console messages, uncaught errors, and fetch/XHR requests captured from document-start. |
| `handle_dialogs` | Sets whether `alert`/`confirm`/`prompt` are accepted or dismissed (default: accept). |
| `capture_canvas` | Copies a `<canvas>`'s pixels and returns them as an image, for content a site draws instead of rendering as text. **Only registered when `allowCanvasCapture` is enabled.** Sites that draw to canvas to block scraping may watch for this. |
| `evaluate` | Arbitrary JS. **Only registered when `allowEval` is enabled.** |

Every action returns **what changed** afterwards. The result lists added (`+`), removed (`-`), and changed (`~`) snapshot lines, plus URL changes and any dialogs, so the agent rarely needs a follow-up snapshot. If an action triggers a full page load, it resolves as a navigation instead of timing out.

## Configuration

`~/.userscript-mcp/config.json`. Environment variables override the file:

| Key | Env var | Default |
|---|---|---|
| `port` | `USERSCRIPT_MCP_PORT` | `17345` |
| — | `USERSCRIPT_MCP_BIND_HOST` | `127.0.0.1` (listen address; the install URL always says `127.0.0.1`) |
| — | `USERSCRIPT_MCP_HTTP=1` or `--http` | off (stdio) |
| `mcpToken` | `USERSCRIPT_MCP_MCP_TOKEN` | generated on first run |
| `allowedHosts` (e.g. `["*.example.com"]`) | `USERSCRIPT_MCP_ALLOWED_HOSTS` (comma-separated) | any host |
| `allowEval` | `USERSCRIPT_MCP_ALLOW_EVAL=1` | `false` |
| `allowCanvasCapture` | `USERSCRIPT_MCP_ALLOW_CANVAS_CAPTURE=1` | `false` |
| — | `USERSCRIPT_MCP_DEV=1` | serves the `/playground` test page |
| — | `USERSCRIPT_MCP_HOME` | `~/.userscript-mcp` |

The bridge generates `@match` lines when you download the userscript from the install URL. For example, `USERSCRIPT_MCP_ALLOWED_HOSTS=example.com,*.example.com` covers the site and its subdomains. `*.example.com` alone excludes the bare domain. Use hostnames without schemes, ports or paths. Globs such as `app-*.example.com` use a regex `@include` because `@match` cannot express them.

With no allowlist or with `*`, the script runs on all HTTP(S) sites. The raw `dist/userscript-mcp.user.js` also matches all sites; use the install URL for a scoped script. After changing the allowlist or port, restart the server, reinstall the userscript and reload open tabs.

## HTTP mode (one shared server)

By default each MCP client starts its own server over stdio. Only one process can own the bridge port, so a second client fails with "Port 17345 is already in use". In HTTP mode you run one long-lived server instead, and any number of MCP clients share it:

```sh
node dist/server.js --http        # or USERSCRIPT_MCP_HTTP=1
```

- **Endpoint:** Streamable HTTP at `http://127.0.0.1:17345/mcp`, on the same port as the bridge. Each client gets its own MCP session, and all of them see the same tabs.
- **Auth:** send `Authorization: Bearer <mcpToken>`; anything else gets 401. `mcpToken` is in `config.json`, next to the userscript's `token`. The two are separate on purpose: every browser holds the userscript token, and the MCP token controls all tabs.
- **Host check:** `/mcp` applies the same Host-header check as the bridge, so connect through `127.0.0.1` or `localhost` on the bridge port.

An MCP client config looks like this:

```json
{ "url": "http://127.0.0.1:17345/mcp", "headers": { "Authorization": "Bearer <mcpToken>" } }
```

### Docker

```sh
docker compose up -d --build
docker compose exec userscript-mcp cat /data/config.json   # token and mcpToken
```

`docker-compose.yml` publishes the port on the host's loopback only (`127.0.0.1:17345:17345`). It keeps `config.json` in the `userscript-mcp-data` volume, so the tokens survive rebuilds. Its example `USERSCRIPT_MCP_ALLOWED_HOSTS` is `*.zhipin.com`. Inside the container the server binds `0.0.0.0`, which Docker needs for port publishing.

- **Port:** keep the host and container ports equal, because the Host check expects `127.0.0.1:<port>`.
- **Install:** install the userscript from `http://127.0.0.1:17345/userscript-mcp.user.js` as usual. Its token is the container's, so reinstall after recreating the volume.
- **Updates:** after `docker compose up -d --build`, reinstall the userscript if the build changed. The status badge and `list_tabs` tell you when it has.

## Security model

- The bridge listens on `127.0.0.1` only, unless you set `USERSCRIPT_MCP_BIND_HOST`. The Docker setup binds `0.0.0.0` inside the container but publishes the port to host loopback only. Don't bind `0.0.0.0` directly on a machine: a remote client can forge the `Host` header, so anyone on the network who learns a token could reach the bridge. It rejects requests whose `Host` header isn't loopback (a DNS-rebinding guard). Every API call needs the token.
- It sends no CORS headers, so ordinary web pages can't read the userscript (which contains the token) or call the API.
- Tool results are wrapped in `<page>` tags and marked as untrusted, because page text can contain prompt injection.
- Dialog hooks only auto-answer while automation is active (within 30s of a command). Otherwise your normal browsing gets the real dialogs.
- The bridge checks `allowedHosts` on tab registration and polling even if the installed userscript has broader permissions.

## Known limitations

- Synthetic events have `isTrusted: false`. A few sites ignore them, and browser-gated actions won't run (opening file pickers, fullscreen, clipboard, popups).
- File upload isn't supported yet.
- There are no screenshots.
- The userscript only runs in the top frame (`@noframes`). Same-origin iframes are included in snapshots; cross-origin iframes are not.
- Tab identity across cross-origin navigations relies on Tampermonkey's `GM_getTab`. Elsewhere it uses a hand-off record written by `navigate`. A link click that goes cross-origin in Violentmonkey may show up as a new tab id.
- On Firefox, hooking page globals goes through `exportFunction` and is best-effort.
- Only one server can own the port. A second MCP client starting the server gets a clear "port in use" error from the tools.

## Development

```sh
npm run typecheck
npm run build
npm run smoke   # then open http://127.0.0.1:17345/playground in any browser
```

The smoke test starts the server in dev mode and drives the playground page through every tool over a real MCP client. The playground shims the `GM_*` APIs, so no userscript manager is needed. Set `USERSCRIPT_MCP_PORT` to run it next to a server already on the default port.

`npm run smoke:http` covers HTTP mode. It starts `--http` on port 17348, checks `/mcp` auth and the Host check, then connects two MCP clients and has both snapshot the same playground tab (open `http://127.0.0.1:17348/playground`).

### Versioning

- `package.json` `version` is the single version for both the server and the userscript (`@version`). Bump it for every change that users should reinstall for.
- Every build also stamps the userscript with a content-hash build id, such as `0.2.0+e533622`. Tabs report their build id to the server.
- If a tab's build doesn't match the script the server serves, `list_tabs` and every tool result warn that the tab is outdated, with the reinstall URL. A forgotten version bump still shows up.
- `list_tabs` shows the server version and the build it serves.
- After rebuilding, restart the server (`npm start` or your MCP client), then reinstall the userscript and reload your tabs.

```
server/src/      MCP server: tools.ts (tool definitions), bridge.ts (HTTP long-poll bridge), config.ts
userscript/src/  snapshot.ts (outline and refs), actions.ts (events, fill, settle and diff), handlers.ts, hooks.ts, transport.ts
shared/          wire protocol types
```
