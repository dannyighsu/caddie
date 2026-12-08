/**
 * MCP Proxy
 *
 * How a cloud run gets the orchestrator's MCP servers — Linear, Notion, the
 * calendar — without their credentials ever leaving the machine.
 *
 * The container mounts **one stub MCP server** (`harness/tools/mcp-proxy-mcp.mjs`,
 * the `mcp-proxy` capability). It implements nothing: `tools/list` and
 * `tools/call` are forwarded over the channel the control broker already owns —
 * the dispatcher's long poll — and the orchestrator executes each one against
 * its *own* mounted servers, returning the result verbatim.
 *
 *   container                                   orchestrator
 *   ─────────                                   ────────────
 *   agent calls mcp__mcp-proxy__linear__…
 *     └─► POST 127.0.0.1/control   ──┐
 *           { action: mcp_call_tool, │  queued in the runner
 *             tool, arguments }      │
 *                                    │  GET /run/{id}?awaitControl=1 ◄── long poll
 *                                    │
 *                                    │  resolved against the capability
 *                                    │  declarations HERE, with the install's
 *                                    │  own credentials, and executed
 *                                    │
 *                                    └─ POST /run/{id}/control-results
 *     ◄── the tool's call returns
 *
 * ## The gate is the whole security argument
 *
 * A *generic* proxy would be the blanket widening MAT-161 refused: it would put
 * `purge`, `schedule`, Gmail and the calendar within reach of a container
 * running a repository nobody has read. So **which servers are proxied is a
 * per-profile declaration (`AgentProfile.proxyCapabilities`), defaulting to
 * none.** The mechanism is generic; the grant is explicit and reviewable in
 * `agent.json` beside the profile's other choices.
 *
 * **Default deny is the load-bearing property.** It holds in four independent
 * places, because one of them being wrong should not be enough:
 *
 * 1. `resolveProxyCapabilities` answers `[]` for a profile that says nothing —
 *    and for a run with no profile at all.
 * 2. The launcher mounts the stub capability only when that list is non-empty,
 *    so a run that proxies nothing is handed no proxy tool.
 * 3. `checkPlacement` refuses a declaration it cannot honour, with a reason
 *    (see ./placement.ts) rather than leaving the capability silently absent.
 * 4. `executeProxyCall` refuses every call when the orchestrator has granted
 *    nothing for the run, independently of whether the stub was mounted.
 *
 * ## What may never be proxied, declaration or not
 *
 * The capabilities that post to the control API — `reply`, `email-team`,
 * `egress`, `purge`, `introspect` — are refused at placement even if a profile
 * names them. They already have a channel with its own allowlist
 * (`BROKERED_ACTIONS` in ./control-broker.ts), and letting a second, broader
 * channel reach them would make that allowlist decorative. See
 * `unproxyableReason` in ./placement.ts.
 *
 * See MAT-170 and docs/EXECUTORS.md § Proxied MCP servers.
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import type { AgentConfig, AgentInput, AgentProfile } from "../agent/types.js";
import {
  isHttpServer,
  type MCPHttpServerConfig,
  type MCPServerConfig,
  type MCPStdioServerConfig,
} from "../runtime/types.js";
import { resolveCapabilities } from "../capability/mcp-resolver.js";
import { refusal } from "./control-broker.js";
import type { ControlCall, ControlResult } from "./protocol.js";

/**
 * The capability that mounts the stub server in the container. Added by the
 * launcher exactly when the profile declares something to proxy — never by
 * hand in `addCapabilities`, so "what is proxied" has one source of truth.
 */
export const MCP_PROXY_CAPABILITY = "mcp-proxy";

/**
 * The two actions the stub forwards. Deliberately *not* on
 * `BROKERED_ACTIONS`: they are not control-API actions and never reach
 * `/api/control`. They ride the same queue because the queue is a generic
 * `callId`/args/result RPC, which is the shape MCP's own JSON-RPC needs.
 */
export const MCP_PROXY_ACTIONS = ["mcp_list_tools", "mcp_call_tool"] as const;

export type McpProxyAction = (typeof MCP_PROXY_ACTIONS)[number];

export function isMcpProxyAction(action: string): action is McpProxyAction {
  return (MCP_PROXY_ACTIONS as readonly string[]).includes(action);
}

/**
 * What separates the capability from the tool in a proxied tool name:
 * `linear__create_issue`. One stub server fronts every proxied capability, so
 * the names have to say which one a call is for — and the agent sees which
 * capability it is reaching, which a bare tool name would hide.
 *
 * Unambiguous because capability names are kebab-case and never contain `__`;
 * `isProxyableName` is what keeps that true.
 */
export const PROXY_NAME_SEPARATOR = "__";

/** The tool name the container sees for one tool of one proxied capability. */
export function proxiedToolName(capability: string, tool: string): string {
  return `${capability}${PROXY_NAME_SEPARATOR}${tool}`;
}

/** Whether a capability name can be half of a proxied tool name. */
export function isProxyableName(capability: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(capability);
}

/** Split a proxied tool name back into its capability and tool, or null. */
export function splitProxiedToolName(
  name: string
): { capability: string; tool: string } | null {
  const at = name.indexOf(PROXY_NAME_SEPARATOR);
  if (at <= 0) return null;
  const capability = name.slice(0, at);
  const tool = name.slice(at + PROXY_NAME_SEPARATOR.length);
  if (!tool) return null;
  return { capability, tool };
}

/**
 * The synthetic tool a capability gets when its server could not be reached.
 *
 * The alternative is silence, and silence is the bug: a capability whose server
 * failed to start is otherwise indistinguishable from one the profile never
 * declared. `tools/list` is the only channel the agent reads before its first
 * turn, so the failure goes *in* it — one tool, named for the capability, whose
 * description is the error. See `McpProxySession.listTools`.
 */
export const UNAVAILABLE_TOOL = "unavailable";

/** One tool of one proxied capability, as the container will see it. */
export interface ProxiedTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * The orchestrator's client for one proxied MCP server. Narrow on purpose: the
 * two calls the stub forwards, and a close. Lets the tests drive the whole
 * proxy without spawning anything.
 */
export interface ProxyClient {
  listTools(): Promise<{ tools: ProxiedTool[] }>;
  callTool(request: { name: string; arguments: Record<string, unknown> }): Promise<unknown>;
  close(): Promise<void>;
}

export type ProxyClientFactory = (
  capability: string,
  server: MCPServerConfig,
  timeoutMs: number
) => Promise<ProxyClient>;

/** One run's live view of the servers it may proxy. */
export interface McpProxySession {
  /** Every granted capability's tools, prefixed, with failures named. */
  listTools(): Promise<ProxiedTool[]>;
  /** Execute one proxied tool. Throws with a readable reason. */
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Shut down every server this session started. */
  close(): Promise<void>;
}

/** The orchestrator side, built once per install. */
export interface McpProxyHost {
  /**
   * Which capabilities this run may proxy — the profile's declaration, or
   * nothing. Fail-closed: an unreadable `agent.json` grants none.
   */
  grantedFor(input: Pick<AgentInput, "profile">): Promise<string[]>;
  /** Open a session over a granted set. Never call with an empty one. */
  open(granted: string[]): McpProxySession;
}

export interface McpProxyHostConfig {
  /** The agent definition directory, for reading `agent.json`. */
  agentDir: string;
  /** Directory holding `<capability>.json` declarations. */
  capabilitiesDir: string;
  /**
   * Substitutions for the `${VAR}` references in those declarations, as the
   * launcher supplies them — `HARNESS_ROOT`, `CADDIE_WORKSPACE`, and the
   * values an install keeps in its own settings rather than the environment
   * (the Linear app token is one). Without these the proxied capability
   * resolves with a blank credential and is skipped, which is the failure this
   * whole feature exists to avoid.
   */
  provided?: () => Promise<Record<string, string>>;
  /**
   * How long a server gets to start and answer `initialize`.
   *
   * It inherits whatever it proxies: `linear` is a hosted server dialed over
   * HTTP, so a cloud run can lose Linear exactly the way the orchestrator can.
   * The timeout is what turns that into a named failure instead of a turn that
   * hangs.
   */
  connectTimeoutMs?: number;
  /** How long one `tools/call` gets. */
  callTimeoutMs?: number;
  /** Injectable for tests. Defaults to a real stdio MCP client. */
  clientFactory?: ProxyClientFactory;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;

/**
 * The capabilities a profile may proxy. **The default is none.**
 *
 * Profile-level only, with no agent-level fallback: a base-set grant would be
 * inherited by every profile that forgot to drop it, which is the failure mode
 * `removeCapabilities` already has and the one worth not repeating for a
 * channel this wide.
 */
export function resolveProxyCapabilities(
  profile?: Pick<AgentProfile, "proxyCapabilities">
): string[] {
  return [...new Set(profile?.proxyCapabilities ?? [])];
}

/**
 * The run's capability list with the stub added when there is something to
 * proxy — and untouched when there isn't, which is default deny expressed as
 * code rather than as a comment.
 */
export function withProxyStub(capabilities: string[], proxied: string[]): string[] {
  if (proxied.length === 0) return capabilities;
  return capabilities.includes(MCP_PROXY_CAPABILITY)
    ? capabilities
    : [...capabilities, MCP_PROXY_CAPABILITY];
}

/** Reject with a named reason rather than hanging on a server that won't answer. */
async function withTimeout<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)}s`)),
          ms
        );
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A real MCP client, built lazily so nothing imports the SDK's client half on
 * an install that proxies nothing.
 *
 * Either transport, because a proxied capability is just one of the
 * orchestrator's own mounted servers and since MAT-171 those come in two kinds
 * (../runtime/types.ts). The container never learns which: the stub forwards
 * `tools/list` and `tools/call` and this side decides how to reach the server,
 * so a capability can move between transports without touching the container.
 */
const sdkClientFactory: ProxyClientFactory = async (capability, server, timeoutMs) => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const client = new Client({ name: `caddie-mcp-proxy/${capability}`, version: "0.1.0" });
  const transport = isHttpServer(server)
    ? await httpTransport(server)
    : await stdioTransport(server);
  await client.connect(transport, { timeout: timeoutMs });
  return {
    listTools: () => client.listTools(undefined, { timeout: timeoutMs }),
    callTool: (request) =>
      client.callTool(request, undefined, { timeout: timeoutMs }) as Promise<unknown>,
    close: () => client.close(),
  };
};

async function stdioTransport(server: MCPStdioServerConfig) {
  const { StdioClientTransport, getDefaultEnvironment } = await import(
    "@modelcontextprotocol/sdk/client/stdio.js"
  );
  return new StdioClientTransport({
    command: server.command,
    args: server.args,
    // The default inherited set (PATH, HOME, …) plus the declaration's own
    // values. Not the whole of `process.env`: a proxied server has no business
    // seeing credentials its declaration didn't ask for.
    env: { ...getDefaultEnvironment(), ...(server.env ?? {}) },
  });
}

/**
 * A hosted server, dialed directly. `headers` already carries the resolved
 * credential — `resolveCapabilities` substituted it on this machine, which is
 * the whole point: it is in this process's memory and in the outbound request,
 * and never in the container.
 */
async function httpTransport(server: MCPHttpServerConfig) {
  const { StreamableHTTPClientTransport } = await import(
    "@modelcontextprotocol/sdk/client/streamableHttp.js"
  );
  return new StreamableHTTPClientTransport(new URL(server.url), {
    requestInit: server.headers ? { headers: server.headers } : undefined,
  });
}

export function createMcpProxyHost(config: McpProxyHostConfig): McpProxyHost {
  const {
    agentDir,
    capabilitiesDir,
    provided,
    connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    clientFactory = sdkClientFactory,
  } = config;

  async function grantedFor(input: Pick<AgentInput, "profile">): Promise<string[]> {
    if (!input.profile) return [];
    try {
      const agent = JSON.parse(
        await readFile(resolve(agentDir, "agent.json"), "utf-8")
      ) as AgentConfig;
      return resolveProxyCapabilities(agent.profiles?.[input.profile]);
    } catch (err) {
      // Fail closed, and loudly. A run that silently proxies nothing is better
      // than one that silently proxies everything, but neither is a thing to
      // discover from the absence of a tool.
      console.warn(
        `[McpProxy] Couldn't read agent.json to resolve proxied capabilities ` +
          `(${messageOf(err)}) — proxying nothing for this run.`
      );
      return [];
    }
  }

  function open(granted: string[]): McpProxySession {
    const names = [...new Set(granted)];
    /** Resolved declarations, once per session. */
    let resolution: Promise<{
      servers: Record<string, MCPServerConfig>;
      disallowed: Map<string, Set<string>>;
      unavailable: Map<string, string>;
    }> | null = null;
    /** Live clients, by capability. A failed connect is not cached as a client. */
    const clients = new Map<string, Promise<ProxyClient>>();

    function resolveServers() {
      resolution ??= (async () => {
        const vars = provided ? await provided().catch(() => ({})) : {};
        const resolved = await resolveCapabilities(names, capabilitiesDir, vars);
        const unavailable = new Map<string, string>();
        for (const { name, missingVars } of resolved.skipped) {
          unavailable.set(
            name,
            `"${name}" is not configured on the orchestrator: ${missingVars.join(", ")} ` +
              `${missingVars.length > 1 ? "are" : "is"} unset, so its server was not started.`
          );
        }
        for (const name of names) {
          if (resolved.servers[name] || unavailable.has(name)) continue;
          unavailable.set(
            name,
            `"${name}" could not be resolved to an MCP server on the orchestrator. ` +
              `Check harness/capabilities/${name}.json.`
          );
        }
        // `disallowedTools` arrives fully qualified (`mcp__<cap>__<tool>`).
        // Enforced here rather than in the container: the proxy is the only
        // place that knows the real tool names, and a tool the orchestrator
        // never lists cannot be called by a container that guesses it.
        const disallowed = new Map<string, Set<string>>();
        for (const name of names) {
          const prefix = `mcp__${name}__`;
          const tools = resolved.disallowedTools
            .filter((t) => t.startsWith(prefix))
            .map((t) => t.slice(prefix.length));
          if (tools.length > 0) disallowed.set(name, new Set(tools));
        }
        for (const warning of resolved.warnings) console.warn(`[McpProxy] ${warning}`);
        return { servers: resolved.servers, disallowed, unavailable };
      })();
      return resolution;
    }

    async function clientFor(capability: string): Promise<ProxyClient> {
      const { servers, unavailable } = await resolveServers();
      const reason = unavailable.get(capability);
      if (reason) throw new Error(reason);
      const server = servers[capability];
      if (!server) throw new Error(`"${capability}" has no MCP server on the orchestrator.`);
      let pending = clients.get(capability);
      if (!pending) {
        pending = withTimeout(
          clientFactory(capability, server, connectTimeoutMs),
          connectTimeoutMs,
          `the "${capability}" MCP server`
        );
        clients.set(capability, pending);
        // A connect that failed must not be remembered as a client, or the one
        // 30-second timeout becomes the answer for the rest of the run.
        pending.catch(() => clients.delete(capability));
      }
      return pending;
    }

    return {
      async listTools() {
        const { disallowed } = await resolveServers();
        const listings = await Promise.all(
          names.map(async (capability): Promise<ProxiedTool[]> => {
            if (!isProxyableName(capability)) {
              // Placement refuses this, so reaching it means placement was
              // bypassed. Say so rather than emitting an ambiguous name.
              return [
                {
                  name: proxiedToolName(capability, UNAVAILABLE_TOOL),
                  description: `"${capability}" cannot be proxied: its name is not usable in a tool name.`,
                  inputSchema: { type: "object", properties: {} },
                },
              ];
            }
            try {
              const client = await clientFor(capability);
              const { tools } = await withTimeout(
                client.listTools(),
                connectTimeoutMs,
                `the "${capability}" MCP server's tools/list`
              );
              const denied = disallowed.get(capability);
              return tools
                .filter((tool) => !denied?.has(tool.name))
                .map((tool) => ({ ...tool, name: proxiedToolName(capability, tool.name) }));
            } catch (err) {
              const reason = messageOf(err);
              console.warn(`[McpProxy] "${capability}" is unavailable this run: ${reason}`);
              return [
                {
                  name: proxiedToolName(capability, UNAVAILABLE_TOOL),
                  description:
                    `UNAVAILABLE — this profile proxies "${capability}", but its server ` +
                    `on the orchestrator could not be reached: ${reason} Report this ` +
                    `rather than working around it; the tools it would have offered ` +
                    `are missing from this run.`,
                  inputSchema: { type: "object", properties: {} },
                },
              ];
            }
          })
        );
        return listings.flat();
      },

      async callTool(name, args) {
        const split = splitProxiedToolName(name);
        if (!split) {
          throw new Error(
            `"${name}" is not a proxied tool name. They look like ` +
              `<capability>${PROXY_NAME_SEPARATOR}<tool>.`
          );
        }
        const { capability, tool } = split;
        // The independent check. Placement and the launcher should both have
        // prevented a call for an ungranted capability from existing; the cost
        // of either being wrong once is a container reaching a server nobody
        // granted it, so this does not trust them.
        if (!names.includes(capability)) {
          throw new Error(
            `"${capability}" is not proxied to this run. Proxied: ` +
              `${names.join(", ") || "(none)"}.`
          );
        }
        const { disallowed } = await resolveServers();
        if (disallowed.get(capability)?.has(tool)) {
          throw new Error(
            `"${tool}" is on "${capability}"'s disallowedTools and is removed from every run.`
          );
        }
        // Also the path the synthetic `<capability>__unavailable` tool takes:
        // `clientFor` re-reports the failure, so calling it says why the
        // capability is missing rather than looking like an unknown tool.
        const client = await clientFor(capability);
        return withTimeout(
          client.callTool({ name: tool, arguments: args }),
          callTimeoutMs,
          `"${name}"`
        );
      },

      async close() {
        const open = [...clients.values()];
        clients.clear();
        await Promise.all(
          open.map((pending) =>
            pending.then(
              (client) => client.close().catch(() => {}),
              () => {}
            )
          )
        );
      },
    };
  }

  return { grantedFor, open };
}

/**
 * Execute one proxied MCP call, or refuse it.
 *
 * The refusal path is the one that matters. A run whose profile declared
 * nothing has no session, and every call it makes is refused here — even if the
 * stub somehow got mounted, even if the container asks for a capability by
 * name. That is the fourth and last place default deny holds.
 *
 * Never throws: a server that is down becomes a failed `ControlResult`, which
 * the stub reports to the agent as its own tool error.
 */
export async function executeProxyCall(
  call: ControlCall,
  session: McpProxySession | null,
  granted: string[] = []
): Promise<ControlResult> {
  if (!isMcpProxyAction(call.action)) {
    return refusal(
      call.callId,
      403,
      `"${call.action}" is not an MCP proxy action. Proxy actions: ` +
        `${MCP_PROXY_ACTIONS.join(", ")}.`
    );
  }
  if (!session || granted.length === 0) {
    return refusal(
      call.callId,
      403,
      "This run's profile proxies no MCP servers, so there is nothing to " +
        "forward. Proxying is per-profile and defaults to none: add the " +
        "capability to `proxyCapabilities` on the profile in agent.json."
    );
  }

  try {
    if (call.action === "mcp_list_tools") {
      return { callId: call.callId, status: 200, body: { tools: await session.listTools() } };
    }
    const tool = call.payload?.tool;
    if (typeof tool !== "string" || !tool) {
      return refusal(call.callId, 400, "`mcp_call_tool` needs a `tool` name.");
    }
    const raw = call.payload?.arguments;
    const args = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    return { callId: call.callId, status: 200, body: await session.callTool(tool, args) };
  } catch (err) {
    const reason = messageOf(err);
    console.warn(`[McpProxy] "${call.action}" failed: ${reason}`);
    return refusal(call.callId, 502, reason);
  }
}
