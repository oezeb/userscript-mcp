import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DEFAULT_PORT } from "../../shared/protocol.js";

export interface Config {
  port: number;
  token: string;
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
  if (!stored.token) {
    stored.token = randomBytes(24).toString("hex");
    fs.writeFileSync(configFile, JSON.stringify(stored, null, 2) + "\n", { mode: 0o600 });
  }

  const env = process.env;
  const hostsEnv = env.USERSCRIPT_MCP_ALLOWED_HOSTS?.split(",").map((s) => s.trim()).filter(Boolean);

  return {
    port: Number(env.USERSCRIPT_MCP_PORT ?? stored.port ?? DEFAULT_PORT),
    token: stored.token,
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

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
