/**
 * Health Checks
 *
 * Pre-flight verification of MCP capabilities and other dependencies.
 * Verifies each MCP server command is resolvable and starts without crashing.
 */

import { spawn } from "child_process";
import { resolve } from "path";
import { readdir, readFile, access } from "fs/promises";
import { capabilityVars, workspace } from "./harness";
import { indexStatus } from "./workspace-index";
import { inboundHealth } from "./gmail/poller";
import { checkHttpServer, type HttpServerDef } from "./mcp-http-probe";

interface CapabilityDef {
  name: string;
  description?: string;
  server?: StdioServerDef | HttpServerDef;
}

interface StdioServerDef {
  transport?: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

function isHttpServerDef(server: StdioServerDef | HttpServerDef): server is HttpServerDef {
  return server.transport === "http";
}

export interface HealthCheckResult {
  name: string;
  type: "mcp" | "flag" | "index" | "inbound";
  status: "ok" | "error" | "skipped";
  message?: string;
}

const ENV_VAR_PATTERN = /\$\{([^}]+)\}/g;

/**
 * Per-agent values the launcher substitutes at run time. Health checks use the
 * default agent's, so a capability like local-rag starts against a real
 * workspace instead of an empty path.
 */
let runtimeVars: Record<string, string> = {};

function resolveEnvVars(value: string, missing?: Set<string>): string {
  return value.replace(ENV_VAR_PATTERN, (_, varName) => {
    const v = runtimeVars[varName] ?? process.env[varName];
    if (v === undefined) missing?.add(varName);
    return v ?? "";
  });
}

/**
 * Check an MCP server by verifying its command is resolvable and it starts
 * without immediately crashing. Does not do a full MCP handshake — that's
 * too slow/fragile for servers that open browsers or resolve dependencies.
 */
/**
 * Capability variables the portal fills from its own settings rather than the
 * environment, and where they're set. Naming the variable for these would send
 * someone to `.env.local` for a value that doesn't belong there.
 */
const PORTAL_MANAGED_VARS: Record<string, string> = {
  LINEAR_ACCESS_TOKEN: "connect Linear in Settings → Linear",
};

function notConfiguredHint(missing: Set<string>): string {
  const hints = new Set<string>();
  const envVars: string[] = [];
  for (const v of missing) {
    if (PORTAL_MANAGED_VARS[v]) hints.add(PORTAL_MANAGED_VARS[v]);
    else envVars.push(v);
  }
  if (envVars.length) hints.add(`unset: ${envVars.join(", ")}`);
  return [...hints].join("; ");
}

async function checkMcpServer(def: CapabilityDef): Promise<HealthCheckResult> {
  if (!def.server) {
    return { name: def.name, type: "flag", status: "ok", message: "Flag-only" };
  }

  if (isHttpServerDef(def.server)) {
    // A hosted server has no process to start; what can fail is the
    // authenticated handshake, so that is what gets checked.
    return checkHttpServer(def.name, def.server, {
      resolveVar: (name) => runtimeVars[name] ?? process.env[name],
      managedVarHints: PORTAL_MANAGED_VARS,
    });
  }
  const serverDef = def.server;

  // Mirror the launcher: a capability with unset variables isn't mounted, so
  // don't start it with blanks either (it may treat "" as a path).
  const missing = new Set<string>();
  for (const v of [serverDef.command, ...serverDef.args, ...Object.values(serverDef.env ?? {})]) {
    resolveEnvVars(v, missing);
  }
  if (missing.size > 0) {
    return { name: def.name, type: "mcp", status: "skipped", message: `Not configured — ${notConfiguredHint(missing)}` };
  }

  const command = resolveEnvVars(serverDef.command);

  // For absolute paths, verify the file exists
  if (command.startsWith("/")) {
    try {
      await access(command);
    } catch {
      return { name: def.name, type: "mcp", status: "error", message: `Command not found: ${command}` };
    }
  }

  // Spawn and give it a moment — if it crashes immediately, that's a problem.
  // If it's still alive after 500ms, it's healthy enough.
  const repoRoot = resolve(process.cwd(), "..");
  const capabilitiesDir = resolve(repoRoot, "harness", "capabilities");
  const args = serverDef.args.map((a) => {
    const resolved = resolveEnvVars(a);
    if (resolved.startsWith("./") || resolved.startsWith("../")) {
      return resolve(capabilitiesDir, resolved);
    }
    return resolved;
  });
  const env: Record<string, string> = { ...process.env as Record<string, string> };
  if (serverDef.env) {
    for (const [key, value] of Object.entries(serverDef.env)) {
      env[key] = resolveEnvVars(value);
    }
  }

  return new Promise<HealthCheckResult>((resolvePromise) => {
    let settled = false;
    const settle = (result: HealthCheckResult) => {
      if (!settled) {
        settled = true;
        resolvePromise(result);
      }
    };

    const proc = spawn(command, args, {
      env: env as NodeJS.ProcessEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stderr = "";
    proc.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });

    proc.on("error", (err) => {
      settle({ name: def.name, type: "mcp", status: "error", message: `Failed to spawn: ${err.message}` });
    });

    proc.on("exit", (code) => {
      if (!settled) {
        settle({
          name: def.name,
          type: "mcp",
          status: "error",
          message: `Exited with code ${code}${stderr ? ` (${stderr.trim().substring(0, 200)})` : ""}`,
        });
      }
    });

    // If still alive after 500ms, it's good — kill it and report ok
    setTimeout(() => {
      if (!settled) {
        proc.kill();
        settle({ name: def.name, type: "mcp", status: "ok" });
      }
    }, 500);
  });
}

/**
 * Run health checks on all capabilities.
 */
export async function checkAllCapabilities(): Promise<HealthCheckResult[]> {
  const repoRoot = resolve(process.cwd(), "..");
  const harnessRoot = resolve(repoRoot, "harness");
  const capabilitiesDir = resolve(harnessRoot, "capabilities");

  // Ensure HARNESS_ROOT is available for env var interpolation in capability server args
  process.env.HARNESS_ROOT = harnessRoot;
  const results: HealthCheckResult[] = [];

  runtimeVars = {
    ...(await capabilityVars().catch(() => ({}))),
    CADDIE_WORKSPACE: workspace,
  };

  try {
    const entries = await readdir(capabilitiesDir);
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      try {
        const content = await readFile(resolve(capabilitiesDir, entry), "utf-8");
        const def = JSON.parse(content) as CapabilityDef;
        const result = await checkMcpServer(def);
        results.push(result);
        console.log(
          `[Health] ${result.name}: ${result.status}${result.message ? ` — ${result.message}` : ""}`
        );
      } catch (err) {
        results.push({
          name: entry.replace(".json", ""),
          type: "mcp",
          status: "error",
          message: `Failed to load: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
  } catch {
    console.warn("[Health] Could not read capabilities directory");
  }

  results.push(indexHealth());
  results.push(inboundEmailHealth());

  return results;
}

/**
 * Inbound email polling: whether mail is actually reaching the agent.
 *
 * Here because a stalled poller is indistinguishable from a quiet mailbox from
 * the outside — which is how inbound email stayed dead for five days once. The
 * poller alerts on its own too (see ./gmail/poll-health); this is the pull-based
 * half, so the portal's health list can be asked at any time.
 */
function inboundEmailHealth(): HealthCheckResult {
  const h = inboundHealth();
  return { name: "inbound-email", type: "inbound", status: h.status, message: h.message };
}

/** The workspace search index: whether it's on, current, and healthy. */
function indexHealth(): HealthCheckResult {
  const s = indexStatus();
  const name = "workspace-index";
  if (!s.enabled) {
    return { name, type: "index", status: "skipped", message: "LOCAL_RAG_ENTRY not set — see make rag-setup" };
  }
  if (s.rebuildRequired) {
    return { name, type: "index", status: "error", message: `Rebuild required (make rag-rebuild): ${s.rebuildRequired}` };
  }
  if (s.lastError) return { name, type: "index", status: "error", message: s.lastError };
  const synced = s.lastSync ? `last sync ${s.lastSync}` : s.syncing ? "first sync in progress" : "not synced yet";
  const failing = s.failures ? `, ${s.failures} file(s) failing` : "";
  return { name, type: "index", status: "ok", message: `${s.indexedFiles} files indexed, ${synced}${failing}` };
}
