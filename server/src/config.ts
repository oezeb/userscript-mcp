import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT } from "../../shared/protocol.js";

export interface Config {
  port: number;
  /** Address the HTTP server listens on. The install URL always says 127.0.0.1. */
  bindHost: string;
  /** Authenticates the userscript (baked into the served script). */
  token: string;
  /** Authenticates MCP clients in HTTP mode (Authorization: Bearer). Separate from `token`, which every browser holds. */
  mcpToken: string;
  /** Serve MCP over Streamable HTTP at /mcp instead of stdio. */
  http: boolean;
  /** Hostname globs ("*.example.com") the bridge accepts tabs from; null = any. */
  allowedHosts: string[] | null;
  /** Registers the `evaluate` tool (arbitrary JS in the page). Off by default. */
  allowEval: boolean;
  /** Registers `capture_canvas` (copies canvas pixels as an image). Off by default. */
  allowCanvasCapture: boolean;
  /** Serves the /playground test page. */
  dev: boolean;
  configFile: string;
}

interface StoredConfig {
  token?: string;
  mcpToken?: string;
  port?: number;
  allowedHosts?: string[];
  allowEval?: boolean;
  allowCanvasCapture?: boolean;
}

/**
 * Reads ~/.userscript-mcp/config.json (creating it with a random token on first run).
 * Environment variables override the file.
 */
export function loadConfig(): Config {
  const dir = process.env.USERSCRIPT_MCP_HOME ?? join(homedir(), ".userscript-mcp");
  fs.mkdirSync(dir, { recursive: true });
  const configFile = join(dir, "config.json");

  let stored: StoredConfig = {};
  if (fs.existsSync(configFile)) {
    stored = JSON.parse(fs.readFileSync(configFile, "utf8")) as StoredConfig;
  }
  if (!stored.token || !stored.mcpToken) {
    stored.token ||= randomBytes(24).toString("hex");
    stored.mcpToken ||= randomBytes(24).toString("hex");
    fs.writeFileSync(configFile, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
  }

  const env = process.env;
  const hostsEnv = env.USERSCRIPT_MCP_ALLOWED_HOSTS?.split(",").map((s) => s.trim()).filter(Boolean);

  return {
    port: Number(env.USERSCRIPT_MCP_PORT ?? stored.port ?? DEFAULT_PORT),
    bindHost: env.USERSCRIPT_MCP_BIND_HOST || "127.0.0.1",
    token: stored.token,
    mcpToken: env.USERSCRIPT_MCP_MCP_TOKEN || stored.mcpToken,
    http: env.USERSCRIPT_MCP_HTTP === "1" || process.argv.includes("--http"),
    allowedHosts: hostsEnv?.length ? hostsEnv : stored.allowedHosts?.length ? stored.allowedHosts : null,
    allowEval: env.USERSCRIPT_MCP_ALLOW_EVAL ? env.USERSCRIPT_MCP_ALLOW_EVAL === "1" : !!stored.allowEval,
    allowCanvasCapture: env.USERSCRIPT_MCP_ALLOW_CANVAS_CAPTURE
      ? env.USERSCRIPT_MCP_ALLOW_CANVAS_CAPTURE === "1"
      : !!stored.allowCanvasCapture,
    dev: env.USERSCRIPT_MCP_DEV === "1",
    configFile,
  };
}

export function hostAllowed(cfg: Config, url: string): boolean {
  if (!cfg.allowedHosts) return true;
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  return cfg.allowedHosts.some((pattern) => {
    const re = new RegExp("^" + pattern.split("*").map(escapeRegExp).join(".*") + "$", "i");
    return re.test(host);
  });
}

/** Userscript metadata for the same hostname globs the bridge checks on hello and poll. */
export function userscriptMatches(cfg: Config): string {
  if (!cfg.allowedHosts || cfg.allowedHosts.includes("*")) return "// @match        *://*/*";

  const rules = new Set<string>();
  for (const pattern of cfg.allowedHosts) {
    const host = pattern.toLowerCase();
    // Never interpolate URLs, whitespace or extra metadata lines into the install header.
    if (!/^[a-z0-9_*-]+(?:\.[a-z0-9_*-]+)*\.?$/.test(host) && !/^\[[a-f0-9:.]+\]$/.test(host)) {
      throw new Error(`Invalid allowedHosts hostname: ${JSON.stringify(pattern)}`);
    }
    const subdomains = host.startsWith("*.");
    const base = subdomains ? host.slice(2) : host;
    if (base.includes("*") || base.startsWith("[")) {
      // @match cannot express partial wildcards like app-*.example.com. Match only the hostname.
      const source = host.split("*").map(escapeRegExp).join("[a-z0-9_.-]*");
      rules.add(String.raw`// @include      /^https?:\/\/${source}(?::\d+)?\//`);
      continue;
    }
    rules.add(`// @match        *://${host}/*`);
    // A manager's *.example.com also matches example.com; the bridge's glob does not.
    if (subdomains && !hostAllowed(cfg, `https://${base}/`)) {
      rules.add(String.raw`// @exclude      /^https?:\/\/${escapeRegExp(base)}(?::\d+)?\//`);
    }
  }
  return [...rules].join("\n");
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
