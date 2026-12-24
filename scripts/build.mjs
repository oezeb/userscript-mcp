import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Versioning: package.json "version" is the single source for the server and the userscript.
// Bump it for every change users should reinstall for. On top of that, each userscript build
// gets a content hash ("0.2.0+1a2b3c4"), so the bridge can spot a tab running a stale copy
// even if someone forgot to bump the version.
const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const BUILD_PLACEHOLDER = "__USERSCRIPT_MCP_BUILD__";

// Keep the all-sites @match for manual installs. The bridge replaces it with the configured scope.
const userscriptHeader = `// ==UserScript==
// @name         userscript-mcp
// @namespace    userscript-mcp
// @version      ${pkg.version}
// @description  Lets your local userscript-mcp server inspect and control this page.
// @match        *://*/*
// @run-at       document-start
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_getTab
// @grant        GM_saveTab
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==
`;

const define = { __PKG_VERSION__: JSON.stringify(pkg.version) };

const [, userscript] = await Promise.all([
  build({
    entryPoints: ["server/src/index.ts"],
    outfile: "dist/server.js",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    packages: "external",
    banner: { js: "#!/usr/bin/env node" },
    define,
  }),
  build({
    entryPoints: ["userscript/src/main.ts"],
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    banner: { js: userscriptHeader },
    legalComments: "none",
    define: { ...define, __USERSCRIPT_BUILD__: JSON.stringify(BUILD_PLACEHOLDER) },
    write: false,
  }),
]);

const text = userscript.outputFiles[0].text;
const hash = createHash("sha256").update(text).digest("hex").slice(0, 7);
const buildId = `${pkg.version}+${hash}`;
mkdirSync("dist", { recursive: true });
writeFileSync("dist/userscript-mcp.user.js", text.replaceAll(BUILD_PLACEHOLDER, buildId));

console.log(`Built dist/server.js (v${pkg.version}) and dist/userscript-mcp.user.js (build ${buildId})`);
