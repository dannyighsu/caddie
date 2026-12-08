/**
 * The MCP proxy: what a cloud run may reach on the orchestrator, and — mostly
 * — what it may not.
 *
 * The assertions worth reading first are the default-deny ones. A profile that
 * declares nothing has no session, and `executeProxyCall` refuses every call it
 * makes regardless of what the container asks for. Everything else here is
 * about the failure being *visible*: a server that won't start becomes a named
 * tool in `tools/list` rather than an absence.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import {
  createMcpProxyHost,
  executeProxyCall,
  isMcpProxyAction,
  isProxyableName,
  proxiedToolName,
  resolveProxyCapabilities,
  splitProxiedToolName,
  withProxyStub,
  MCP_PROXY_CAPABILITY,
  UNAVAILABLE_TOOL,
  type ProxyClient,
  type ProxyClientFactory,
} from "./mcp-proxy.js";
import type { ControlCall } from "./protocol.js";
import { isHttpServer, type MCPServerConfig } from "../runtime/types.js";

let root: string;
let agentDir: string;
let capabilitiesDir: string;

beforeEach(async () => {
  root = await mkdtemp(resolve(tmpdir(), "caddie-mcp-proxy-"));
  agentDir = resolve(root, "agent");
  capabilitiesDir = resolve(root, "capabilities");
  await mkdir(agentDir, { recursive: true });
  await mkdir(capabilitiesDir, { recursive: true });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function capability(name: string, def: Record<string, unknown>): Promise<void> {
  await writeFile(resolve(capabilitiesDir, `${name}.json`), JSON.stringify({ name, ...def }));
}

/** A capability declaration that mounts a plausible stdio server. */
async function serverCapability(
  name: string,
  extra: Record<string, unknown> = {}
): Promise<void> {
  await capability(name, {
    server: { command: "node", args: [`${name}-server.mjs`] },
    ...extra,
  });
}

async function agentJson(config: unknown): Promise<void> {
  await writeFile(resolve(agentDir, "agent.json"), JSON.stringify(config));
}

/** A fake client whose tools and answers the test chooses. */
function fakeClient(tools: string[]): ProxyClient & { calls: unknown[]; closed: boolean } {
  const client = {
    calls: [] as unknown[],
    closed: false,
    async listTools() {
      return { tools: tools.map((name) => ({ name, description: `${name} does a thing` })) };
    },
    async callTool(request: { name: string; arguments: Record<string, unknown> }) {
      client.calls.push(request);
      return { content: [{ type: "text", text: `${request.name} ran` }] };
    },
    async close() {
      client.closed = true;
    },
  };
  return client;
}

function host(
  clientFactory: ProxyClientFactory,
  options: { connectTimeoutMs?: number; provided?: Record<string, string> } = {}
) {
  return createMcpProxyHost({
    agentDir,
    capabilitiesDir,
    clientFactory,
    connectTimeoutMs: options.connectTimeoutMs ?? 1_000,
    callTimeoutMs: 1_000,
    ...(options.provided ? { provided: async () => options.provided! } : {}),
  });
}

describe("the declaration, and its default", () => {
  it("proxies nothing for a profile that says nothing", () => {
    expect(resolveProxyCapabilities(undefined)).toEqual([]);
    expect(resolveProxyCapabilities({})).toEqual([]);
    expect(resolveProxyCapabilities({ proxyCapabilities: [] })).toEqual([]);
  });

  it("takes the profile's list, deduplicated", () => {
    expect(resolveProxyCapabilities({ proxyCapabilities: ["linear", "linear", "notion"] })).toEqual(
      ["linear", "notion"]
    );
  });

  it("mounts the stub capability only when there is something to proxy", () => {
    expect(withProxyStub(["web-search"], [])).toEqual(["web-search"]);
    expect(withProxyStub(["web-search"], ["linear"])).toEqual(["web-search", MCP_PROXY_CAPABILITY]);
    // Idempotent: a profile that also named it by hand doesn't get it twice.
    expect(withProxyStub(["web-search", MCP_PROXY_CAPABILITY], ["linear"])).toEqual([
      "web-search",
      MCP_PROXY_CAPABILITY,
    ]);
  });

  it("reads the grant off the run's profile, and fails closed", async () => {
    await agentJson({
      capabilities: [],
      profiles: {
        coding: { executor: "ephemeral" },
        ticketed: { executor: "ephemeral", proxyCapabilities: ["linear"] },
      },
    });
    const proxy = host(async () => fakeClient([]));

    // The load-bearing cases: no profile at all, a profile that declares
    // nothing, and a profile name that doesn't exist.
    expect(await proxy.grantedFor({})).toEqual([]);
    expect(await proxy.grantedFor({ profile: "coding" })).toEqual([]);
    expect(await proxy.grantedFor({ profile: "nonexistent" })).toEqual([]);
    expect(await proxy.grantedFor({ profile: "ticketed" })).toEqual(["linear"]);
  });

  it("grants nothing when agent.json cannot be read", async () => {
    const proxy = host(async () => fakeClient([]));
    expect(await proxy.grantedFor({ profile: "ticketed" })).toEqual([]);
  });
});

describe("tool names", () => {
  it("round-trips capability and tool", () => {
    expect(proxiedToolName("linear", "create_issue")).toBe("linear__create_issue");
    expect(splitProxiedToolName("linear__create_issue")).toEqual({
      capability: "linear",
      tool: "create_issue",
    });
    // A tool whose own name contains the separator splits at the first one.
    expect(splitProxiedToolName("linear__list__issues")).toEqual({
      capability: "linear",
      tool: "list__issues",
    });
  });

  it("rejects names that are not a capability and a tool", () => {
    expect(splitProxiedToolName("create_issue")).toBeNull();
    expect(splitProxiedToolName("__create_issue")).toBeNull();
    expect(splitProxiedToolName("linear__")).toBeNull();
  });

  it("knows which capability names are usable in a tool name", () => {
    expect(isProxyableName("linear")).toBe(true);
    expect(isProxyableName("google-calendar")).toBe(true);
    expect(isProxyableName("odd__name")).toBe(false);
    expect(isProxyableName("")).toBe(false);
  });
});

describe("listing the proxied tools", () => {
  it("prefixes every granted capability's tools with its name", async () => {
    await serverCapability("linear");
    await serverCapability("notion");
    const proxy = host(async (capability) =>
      fakeClient(capability === "linear" ? ["create_issue", "list_issues"] : ["search"])
    );

    const tools = await proxy.open(["linear", "notion"]).listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "linear__create_issue",
      "linear__list_issues",
      "notion__search",
    ]);
    // Descriptions travel: the tool surface is the prompt.
    expect(tools[0].description).toContain("does a thing");
  });

  it("removes a capability's disallowedTools rather than trusting the container", async () => {
    await serverCapability("local-rag", { disallowedTools: ["delete_file"] });
    const proxy = host(async () => fakeClient(["search", "delete_file"]));

    const session = proxy.open(["local-rag"]);
    expect((await session.listTools()).map((t) => t.name)).toEqual(["local-rag__search"]);
    // And it cannot be reached by guessing the name either.
    await expect(session.callTool("local-rag__delete_file", {})).rejects.toThrow(
      /disallowedTools/
    );
  });

  it("names a capability whose server will not start, and keeps the others", async () => {
    await serverCapability("linear");
    await serverCapability("notion");
    const proxy = host(async (capability) => {
      if (capability === "linear") throw new Error("mcp-remote: connect ETIMEDOUT");
      return fakeClient(["search"]);
    });

    const tools = await proxy.open(["linear", "notion"]).listTools();
    expect(tools.map((t) => t.name)).toEqual([
      `linear__${UNAVAILABLE_TOOL}`,
      "notion__search",
    ]);
    // The whole point: the failure is in the prompt, not absent from it.
    expect(tools[0].description).toContain("UNAVAILABLE");
    expect(tools[0].description).toContain("ETIMEDOUT");
  });

  it("names a capability the orchestrator has no credential for", async () => {
    await capability("linear", {
      server: { command: "bunx", args: ["mcp-remote", "${LINEAR_ACCESS_TOKEN}"] },
    });
    const proxy = host(async () => fakeClient(["create_issue"]));

    const tools = await proxy.open(["linear"]).listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe(`linear__${UNAVAILABLE_TOOL}`);
    expect(tools[0].description).toContain("LINEAR_ACCESS_TOKEN");
  });

  it("resolves ${VAR} from what the caller provides, as the launcher does", async () => {
    await capability("linear", {
      server: { command: "bunx", args: ["mcp-remote", "${LINEAR_ACCESS_TOKEN}"] },
    });
    const seen: string[][] = [];
    const proxy = host(
      async (_capability, server) => {
        seen.push(server.args);
        return fakeClient(["create_issue"]);
      },
      { provided: { LINEAR_ACCESS_TOKEN: "lin_oauth_xyz" } }
    );

    const tools = await proxy.open(["linear"]).listTools();
    expect(tools.map((t) => t.name)).toEqual(["linear__create_issue"]);
    expect(seen[0]).toContain("lin_oauth_xyz");
  });

  /**
   * Since MAT-171 a capability's server is either transport, and `linear` — the
   * one this feature exists for — is the hosted kind. The proxy host has to
   * reach it without the container learning anything about how: the credential
   * is substituted here, into the headers this process dials with.
   */
  it("proxies a hosted capability, resolving its credential on this machine", async () => {
    await capability("linear", {
      server: {
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer ${LINEAR_ACCESS_TOKEN}" },
      },
    });
    const seen: MCPServerConfig[] = [];
    const proxy = host(
      async (_capability, server) => {
        seen.push(server);
        return fakeClient(["create_issue"]);
      },
      { provided: { LINEAR_ACCESS_TOKEN: "lin_oauth_xyz" } }
    );

    const session = proxy.open(["linear"]);
    expect((await session.listTools()).map((t) => t.name)).toEqual(["linear__create_issue"]);
    await session.callTool("linear__create_issue", { title: "a bug" });

    const server = seen[0];
    expect(isHttpServer(server)).toBe(true);
    if (!isHttpServer(server)) throw new Error("unreachable");
    expect(server.url).toBe("https://mcp.linear.app/mcp");
    expect(server.headers?.Authorization).toBe("Bearer lin_oauth_xyz");
  });

  it("names a hosted capability whose credential is unset here", async () => {
    await capability("linear", {
      server: {
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer ${LINEAR_ACCESS_TOKEN}" },
      },
    });
    const proxy = host(async () => fakeClient(["create_issue"]));

    const tools = await proxy.open(["linear"]).listTools();
    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe(`linear__${UNAVAILABLE_TOOL}`);
    expect(tools[0].description).toContain("LINEAR_ACCESS_TOKEN");
  });

  it("names a capability with no declaration at all", async () => {
    const proxy = host(async () => fakeClient([]));
    const tools = await proxy.open(["nonexistent"]).listTools();
    expect(tools[0].name).toBe(`nonexistent__${UNAVAILABLE_TOOL}`);
  });

  it("times out a server that never answers instead of hanging the turn", async () => {
    await serverCapability("linear");
    const proxy = host(() => new Promise(() => {}), { connectTimeoutMs: 30 });

    const tools = await proxy.open(["linear"]).listTools();
    expect(tools[0].name).toBe(`linear__${UNAVAILABLE_TOOL}`);
    expect(tools[0].description).toContain("did not answer");
  });

  it("retries a failed connect on the next call rather than caching the failure", async () => {
    await serverCapability("linear");
    let attempts = 0;
    const proxy = host(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("first attempt lost the race");
      return fakeClient(["create_issue"]);
    });

    const session = proxy.open(["linear"]);
    expect((await session.listTools())[0].name).toBe(`linear__${UNAVAILABLE_TOOL}`);
    expect((await session.listTools())[0].name).toBe("linear__create_issue");
  });
});

describe("calling a proxied tool", () => {
  it("forwards the unprefixed name to the capability's own server", async () => {
    await serverCapability("linear");
    const client = fakeClient(["create_issue"]);
    const proxy = host(async () => client);

    const result = await proxy.open(["linear"]).callTool("linear__create_issue", { title: "x" });
    expect(client.calls).toEqual([{ name: "create_issue", arguments: { title: "x" } }]);
    expect(result).toMatchObject({ content: [{ text: "create_issue ran" }] });
  });

  it("refuses a capability this run was not granted, whatever it asks for", async () => {
    await serverCapability("linear");
    await serverCapability("purge-ish");
    const proxy = host(async () => fakeClient(["anything"]));

    // The independent check: `purge-ish` has a perfectly good declaration and
    // the orchestrator can reach it. It isn't granted, so it isn't reachable.
    await expect(proxy.open(["linear"]).callTool("purge-ish__anything", {})).rejects.toThrow(
      /not proxied to this run/
    );
  });

  it("refuses a name that isn't a proxied tool name", async () => {
    const proxy = host(async () => fakeClient([]));
    await expect(proxy.open(["linear"]).callTool("create_issue", {})).rejects.toThrow(
      /not a proxied tool name/
    );
  });

  it("reports why a capability is unavailable when its synthetic tool is called", async () => {
    await serverCapability("linear");
    const proxy = host(async () => {
      throw new Error("mcp-remote: connect ETIMEDOUT");
    });
    await expect(
      proxy.open(["linear"]).callTool(`linear__${UNAVAILABLE_TOOL}`, {})
    ).rejects.toThrow(/ETIMEDOUT/);
  });

  it("closes every server it started", async () => {
    await serverCapability("linear");
    await serverCapability("notion");
    const clients = new Map<string, ReturnType<typeof fakeClient>>();
    const proxy = host(async (capability) => {
      const client = fakeClient(["t"]);
      clients.set(capability, client);
      return client;
    });

    const session = proxy.open(["linear", "notion"]);
    await session.listTools();
    await session.close();
    expect([...clients.values()].every((c) => c.closed)).toBe(true);
  });
});

describe("executeProxyCall", () => {
  const call = (action: string, payload: Record<string, unknown> = {}): ControlCall => ({
    callId: "call-1",
    action,
    payload,
  });

  it("refuses everything when the run proxies nothing — the default", async () => {
    for (const action of ["mcp_list_tools", "mcp_call_tool"]) {
      const result = await executeProxyCall(call(action, { tool: "linear__x" }), null, []);
      expect(result.status).toBe(403);
      expect((result.body as { error: string }).error).toContain("proxies no MCP servers");
    }
  });

  it("refuses even with a session when nothing was granted", async () => {
    // Belt and braces: a wiring mistake that opened a session over an empty
    // grant must not become an open door.
    const session = { listTools: async () => [], callTool: async () => ({}), close: async () => {} };
    const result = await executeProxyCall(call("mcp_list_tools"), session, []);
    expect(result.status).toBe(403);
  });

  it("refuses an action that isn't a proxy action", async () => {
    const session = { listTools: async () => [], callTool: async () => ({}), close: async () => {} };
    const result = await executeProxyCall(call("purge"), session, ["linear"]);
    expect(result.status).toBe(403);
    expect((result.body as { error: string }).error).toContain("not an MCP proxy action");
    expect(isMcpProxyAction("purge")).toBe(false);
  });

  it("answers a list with the tools, and a call with the server's own result", async () => {
    await serverCapability("linear");
    const proxy = host(async () => fakeClient(["create_issue"]));
    const session = proxy.open(["linear"]);

    const listed = await executeProxyCall(call("mcp_list_tools"), session, ["linear"]);
    expect(listed.status).toBe(200);
    expect((listed.body as { tools: { name: string }[] }).tools[0].name).toBe(
      "linear__create_issue"
    );

    const called = await executeProxyCall(
      call("mcp_call_tool", { tool: "linear__create_issue", arguments: { title: "x" } }),
      session,
      ["linear"]
    );
    expect(called.status).toBe(200);
    expect(called.body).toMatchObject({ content: [{ text: "create_issue ran" }] });
  });

  it("needs a tool name", async () => {
    const session = { listTools: async () => [], callTool: async () => ({}), close: async () => {} };
    const result = await executeProxyCall(call("mcp_call_tool"), session, ["linear"]);
    expect(result.status).toBe(400);
  });

  it("turns a failure into a reported result rather than a throw", async () => {
    const session = {
      listTools: async () => [],
      callTool: async () => {
        throw new Error("the server went away");
      },
      close: async () => {},
    };
    const result = await executeProxyCall(
      call("mcp_call_tool", { tool: "linear__x" }),
      session,
      ["linear"]
    );
    expect(result.status).toBe(502);
    expect((result.body as { error: string }).error).toContain("the server went away");
  });

  it("answers the call it was given", async () => {
    const result = await executeProxyCall(call("mcp_list_tools"), null, []);
    expect(result.callId).toBe("call-1");
  });
});
