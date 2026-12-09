/**
 * MCP mount preflight
 *
 * A capability has three states in a run, and the agent has to be able to
 * tell them apart (MAT-169):
 *
 * 1. **Not configured** — its credential is unset, so the resolver skips it
 *    and it is never mounted (`ResolvedCapabilities.skipped`). By design, and
 *    nothing to report: "Linear isn't set up here" is the true answer.
 * 2. **Configured and mounted** — the normal case.
 * 3. **Configured but failed** — the credential is there, the server is
 *    mounted, and it does not connect: a timeout, a rejected token, an
 *    endpoint that is down. Before this module the run simply had no tools
 *    for it, so an agent that searched for them and found nothing concluded
 *    the integration wasn't set up — which was wrong, and sent the person
 *    looking in the wrong place.
 *
 * This is where state 3 is detected for **hosted** servers, before the run
 * starts, so it can go in the run context. Why here and not from the engine:
 *
 * - The engine learns its connect status only after startup. The Claude Code
 *   CLI connects its servers once it has received the first message and
 *   reports them in its `init` event — by which point the prompt carrying the
 *   run context has already been sent. opencode's `run` reports no MCP status
 *   on its event stream at all.
 * - The engine reports a status word (`failed`), not a reason. A reason is
 *   what lets the agent say "Linear rejected the token" instead of "something
 *   went wrong".
 * - A hosted server's handshake is one HTTP request with the run's own
 *   credential, so probing it costs milliseconds and has no side effects.
 *
 * **Local (stdio) servers are not probed.** Probing one means spawning it a
 * second time, and some of ours are heavy or stateful — `local-rag` loads an
 * embedding model and opens its database, `browser` takes a persistent
 * profile. A stdio server that dies does so the same way every run, so it is
 * caught by the engine's own report instead (`AgentRuntimeOutput.mcpFailures`,
 * from the CLI's `init` event) and recorded on the run.
 *
 * A hosted server that fails its probe is **not mounted**. The agent is told
 * it failed, and the engine is spared a 30-second connect timeout on a server
 * that just refused the same handshake; what the agent is told and what it
 * has stay the same thing.
 */

import { isHttpServer, type MCPHttpServerConfig, type MCPServerConfig } from "../runtime/types.js";

/** A configured capability whose server did not connect for this run. */
export interface CapabilityMountFailure {
  /** The capability name, which is also the server's name in the mount. */
  name: string;
  /** Why, as specifically as it is known. Diagnostic text, never a credential. */
  reason: string;
  /**
   * Who noticed. `preflight` failures were caught before launch and the
   * server was not mounted; `runtime` ones were reported by the engine after
   * it tried, and the agent may already have been working without them.
   */
  detectedBy: "preflight" | "runtime";
}

/**
 * How long a hosted server gets to answer `initialize`. A healthy one answers
 * in well under a second (Linear's took 36ms in MAT-169's investigation);
 * this is generous enough not to fail a slow-but-working server and short
 * enough that a dead one doesn't hold the run for the engine's full 30s.
 */
export const PREFLIGHT_TIMEOUT_MS = 10_000;

export interface PreflightOptions {
  timeoutMs?: number;
  /** Injectable for tests. */
  fetch?: typeof fetch;
}

/**
 * Probe one hosted server with a real JSON-RPC `initialize` carrying the
 * run's own credential. Resolves to null when it answered, or the reason it
 * didn't. Never throws.
 *
 * Deliberately the same handshake as the portal's health check
 * (portal/lib/mcp-http-probe.ts) — that one reports to a person in Settings,
 * this one to the run — so the two can't disagree about what "healthy" means.
 */
export async function probeHttpServer(
  server: MCPHttpServerConfig,
  opts: PreflightOptions = {}
): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? PREFLIGHT_TIMEOUT_MS;
  const doFetch = opts.fetch ?? fetch;
  try {
    const res = await doFetch(server.url, {
      method: "POST",
      headers: {
        ...(server.headers ?? {}),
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
          clientInfo: { name: "caddie-preflight", version: "1" },
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    // Don't leave the body (possibly an open event stream) hanging.
    await res.body?.cancel().catch(() => {});
    if (res.status === 401 || res.status === 403) {
      return `credential rejected (HTTP ${res.status}) — reconnect it in the portal's Settings`;
    }
    if (!res.ok) return `HTTP ${res.status} from ${server.url}`;
    return null;
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") {
      return `connection timed out after ${Math.round(timeoutMs / 1000)}s (${server.url})`;
    }
    const cause = (err as { cause?: { code?: string; message?: string } })?.cause;
    const detail = cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : String(err));
    return `could not reach ${server.url}: ${detail}`;
  }
}

/**
 * Probe every hosted server in `servers`, in parallel. Returns the ones that
 * failed; local servers are left to the engine's own report (see above).
 */
export async function preflightHostedServers(
  servers: Record<string, MCPServerConfig>,
  opts: PreflightOptions = {}
): Promise<CapabilityMountFailure[]> {
  const hosted = Object.entries(servers).filter(
    (entry): entry is [string, MCPHttpServerConfig] => isHttpServer(entry[1])
  );
  const results = await Promise.all(
    hosted.map(async ([name, server]): Promise<CapabilityMountFailure | null> => {
      const reason = await probeHttpServer(server, opts);
      return reason ? { name, reason, detectedBy: "preflight" } : null;
    })
  );
  return results.filter((r): r is CapabilityMountFailure => r !== null);
}

/**
 * Engine-reported failures as capability failures, minus any the preflight
 * already accounted for (a server dropped at preflight was never handed to the
 * engine, so it can't be reported twice — but say so in code, not a comment).
 */
export function fromRuntimeReport(
  reported: { name: string; status: string }[] | undefined,
  already: CapabilityMountFailure[] = []
): CapabilityMountFailure[] {
  const known = new Set(already.map((f) => f.name));
  return (reported ?? [])
    .filter((f) => !known.has(f.name))
    .map((f) => ({
      name: f.name,
      reason: `the agent runtime reported it as "${f.status}" when it started`,
      detectedBy: "runtime" as const,
    }));
}

/**
 * The run-context lines for failed capabilities — one per capability, worded
 * so the agent tells the person the truth: the integration is set up, and it
 * didn't connect. Empty string when nothing failed.
 */
export function describeMountFailures(failures: CapabilityMountFailure[]): string {
  if (failures.length === 0) return "";
  const lines = failures.map(
    (f) => `- Capability \`${f.name}\` is configured but failed to connect: ${f.reason}`
  );
  return (
    `Capabilities that failed to connect this run (their tools are not available; ` +
    `this is a connection failure, not a missing integration — say so if the ` +
    `task needs one, and include the reason):\n${lines.join("\n")}`
  );
}
