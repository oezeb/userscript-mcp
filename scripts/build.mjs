import { build } from "esbuild";
import { readFileSync } from "node:fs";

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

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

await Promise.all([
  build({
    entryPoints: ["server/src/index.ts"],
    outfile: "dist/server.js",
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node20",
    packages: "external",
    banner: { js: "#!/usr/bin/env node" },
  }),
  build({
    entryPoints: ["userscript/src/main.ts"],
    outfile: "dist/userscript-mcp.user.js",
    bundle: true,
    platform: "browser",
    format: "iife",
    target: "es2022",
    banner: { js: userscriptHeader },
    legalComments: "none",
  }),
]);

console.log("Built dist/server.js and dist/userscript-mcp.user.js");
