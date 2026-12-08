/**
 * Health check for a hosted MCP server.
 *
 * Its own module because it needs no portal internals and so can be tested
 * directly; `health.ts` reaches the launcher's settings and can't be imported
 * outside Next.
 *
 * The stdio check in `health.ts` starts a process and calls the capability
 * healthy if it is still alive after 500ms. For a hosted server that was worse
 * than no check: Linear reported `ok` throughout a session in which the
 * capability could not connect at all, because the thing being checked was a
 * local proxy process starting, not the authenticated handshake (MAT-169).
 *
 * So the probe is the handshake — a real JSON-RPC `initialize` with the run's
 * own credential, on a deadline.
 */

export interface HttpServerDef {
  transport: "http";
  url: string;
  headers?: Record<string, string>;
}

export interface HostedCheckResult {
  name: string;
  type: "mcp";
  status: "ok" | "error" | "skipped";
  message?: string;
}

export interface HostedCheckDeps {
  /** Resolve one `${VAR}` reference, or undefined if it isn't set. */
  resolveVar: (name: string) => string | undefined;
  /**
   * Variables the portal mints from its own settings, mapped to where. A
   * rejected token is fixed by reconnecting, not by editing `.env`, so the
   * message has to say so.
   */
  managedVarHints?: Record<string, string>;
  timeoutMs?: number;
}

const ENV_VAR_PATTERN = /\$\{([^}]+)\}/g;

/** How long a hosted server gets to answer an `initialize` before it's a fault. */
export const HTTP_PROBE_TIMEOUT_MS = 8000;

/** The `${VAR}` names a hosted server's url and headers reference. */
export function referencedVars(server: HttpServerDef): string[] {
  const names = new Set<string>();
  for (const value of [server.url, ...Object.values(server.headers ?? {})]) {
    for (const match of value.matchAll(ENV_VAR_PATTERN)) names.add(match[1]);
  }
  return [...names];
}

export async function checkHttpServer(
  name: string,
  server: HttpServerDef,
  deps: HostedCheckDeps
): Promise<HostedCheckResult> {
  const missing = new Set<string>();
  const substitute = (value: string): string =>
    value.replace(ENV_VAR_PATTERN, (_, varName) => {
      const resolved = deps.resolveVar(varName);
      if (resolved === undefined) missing.add(varName);
      return resolved ?? "";
    });

  const url = substitute(server.url);
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(server.headers ?? {})) {
    headers[key] = substitute(value);
  }

  // Mirror the launcher: a capability with unset variables isn't mounted, so
  // don't dial the endpoint with a blank bearer token either.
  if (missing.size > 0) {
    return { name, type: "mcp", status: "skipped", message: `Not configured — ${hint(missing, deps)}` };
  }

  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "caddie-health", version: "1" },
        },
      }),
      signal: AbortSignal.timeout(deps.timeoutMs ?? HTTP_PROBE_TIMEOUT_MS),
    });

    if (res.status === 401 || res.status === 403) {
      const where = referencedVars(server)
        .map((v) => deps.managedVarHints?.[v])
        .filter(Boolean)
        .join("; ");
      return {
        name,
        type: "mcp",
        status: "error",
        message: `Credential rejected (HTTP ${res.status})${where ? ` — ${where}` : ""}`,
      };
    }
    if (!res.ok) {
      return { name, type: "mcp", status: "error", message: `HTTP ${res.status} from ${url}` };
    }
    return { name, type: "mcp", status: "ok", message: `Handshake ok (${url})` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { name, type: "mcp", status: "error", message: `Handshake failed: ${message}` };
  }
}

function hint(missing: Set<string>, deps: HostedCheckDeps): string {
  const hints = new Set<string>();
  const envVars: string[] = [];
  for (const v of missing) {
    const managed = deps.managedVarHints?.[v];
    if (managed) hints.add(managed);
    else envVars.push(v);
  }
  if (envVars.length) hints.add(`unset: ${envVars.join(", ")}`);
  return [...hints].join("; ");
}
