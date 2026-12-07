#!/usr/bin/env node

/**
 * MCP Proxy MCP Server — the container half
 *
 * A stub. It implements no tools of its own: `tools/list` and `tools/call` are
 * forwarded to the orchestrator, which executes them against its *own* mounted
 * MCP servers and sends the result back. So a run in a container gets the real
 * Linear tools while the Linear token stays on the orchestrator — there is no
 * narrow token to mint (Linear's OAuth scopes are read/write per resource type,
 * with no per-issue scoping), so the credential is not exported at all.
 *
 * The route is the control broker's, not a new one: a POST to the loopback
 * listener in the container, queued there, collected by the dispatcher's long
 * poll, executed on the orchestrator, answered on the way back. The queue is a
 * generic callId/args/result RPC, which is the shape MCP's own JSON-RPC needs.
 * See harness/src/executor/mcp-proxy.ts and harness/src/executor/control-broker.ts.
 *
 * Tools are named `<capability>__<tool>` — `linear__create_issue` — because one
 * stub fronts every proxied server and the name has to say which. The agent
 * therefore sees `mcp__mcp-proxy__linear__create_issue`.
 *
 * **Nothing here decides what may be proxied.** Which servers the orchestrator
 * will resolve a call against is the run's profile declaration
 * (`proxyCapabilities`, default none), enforced on that side. This process is
 * handed no list and keeps no allowlist: it is mounted at all only because the
 * profile declared something, and every call it forwards is authorized again
 * where the run's identity actually lives.
 *
 * Env:
 *   PORTAL_URL         — base URL for the control API (default http://localhost:3000)
 *   CADDIE_CONTROL_URL — full control endpoint, overriding the above. Set by the
 *                        ephemeral runner to the in-container broker, which is
 *                        the only way this works at all: the orchestrator's
 *                        control API is not reachable from a container.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
const CONTROL_URL = process.env.CADDIE_CONTROL_URL || `${PORTAL_URL}/api/control`;

/** Post one proxied call and return the orchestrator's status and body. */
async function forward(action, payload) {
  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...payload }),
  });
  const text = await res.text().catch(() => "");
  let body;
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = { error: `The orchestrator answered with non-JSON: ${text.slice(0, 200)}` };
  }
  return { status: res.status, body };
}

function errorOf(body, fallback) {
  if (body && typeof body === "object" && typeof body.error === "string") return body.error;
  return fallback;
}

/**
 * The tool list, fetched once at startup rather than on first use.
 *
 * The tool surface is part of the prompt, so `tools/list` has to answer before
 * the first turn — and the round trip it costs is paid while the agent process
 * is still starting rather than in the middle of a turn. Linear alone is ~75
 * tools of prompt: a profile that declares it pays for it.
 *
 * Only a *successful* list is cached. A failed one is retried on the next
 * `tools/list`, because the common failure is a timing or connectivity blip and
 * the alternative is a run that has no proxied tools for its whole life.
 */
let listing = null;

function fetchTools() {
  listing ??= forward("mcp_list_tools", {}).then(({ status, body }) => {
    if (status !== 200 || !Array.isArray(body?.tools)) {
      listing = null;
      throw new Error(
        errorOf(body, `the orchestrator answered ${status} with no tool list`)
      );
    }
    return body.tools;
  });
  return listing;
}

// Warm it now. Nothing awaits this: the point is that the round trip is already
// in flight by the time Claude Code asks.
fetchTools().catch((err) => {
  console.error(`[McpProxy] Couldn't snapshot the proxied tool list at startup: ${err.message}`);
});

const server = new Server(
  { name: "mcp-proxy", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

server.setRequestHandler(ListToolsRequestSchema, async () => {
  try {
    return { tools: await fetchTools() };
  } catch (err) {
    // Not an empty list. A proxy that offers nothing is indistinguishable from
    // a profile that proxied nothing, and this run's profile did ask — so the
    // failure goes into the one channel the agent reads before its first turn.
    console.error(`[McpProxy] tools/list failed: ${err.message}`);
    return {
      tools: [
        {
          name: "proxy_unavailable",
          description:
            `UNAVAILABLE — this run's profile proxies MCP servers from the ` +
            `orchestrator, but the proxy could not reach it: ${err.message}. ` +
            `None of those tools are available this turn. Report this rather ` +
            `than working around it.`,
          inputSchema: { type: "object", properties: {} },
        },
      ],
    };
  }
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;

  if (name === "proxy_unavailable") {
    try {
      await fetchTools();
      return {
        content: [
          {
            type: "text",
            text:
              "The proxy is reachable again — the tool list has been refreshed. " +
              "Ask for the tool you wanted by its real name.",
          },
        ],
      };
    } catch (err) {
      return {
        content: [{ type: "text", text: `The proxy still cannot reach the orchestrator: ${err.message}` }],
        isError: true,
      };
    }
  }

  const { status, body } = await forward("mcp_call_tool", { tool: name, arguments: args ?? {} });

  if (status !== 200) {
    // The orchestrator's refusals and failures are the tool's own errors: a
    // capability this profile doesn't proxy, a server that wouldn't start, a
    // call that timed out. Reported verbatim rather than retried, because none
    // of them get better by being asked again immediately.
    return {
      content: [
        { type: "text", text: errorOf(body, `the orchestrator answered ${status}`) },
      ],
      isError: true,
    };
  }

  // A successful call's body is the proxied server's own `CallToolResult`,
  // returned unchanged — content blocks, `isError`, structured content and all.
  // Anything this re-shaped would be a second place for a tool's contract to
  // live.
  return body;
});

const transport = new StdioServerTransport();
await server.connect(transport);
