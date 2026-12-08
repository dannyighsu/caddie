import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { checkHttpServer, referencedVars } from "./mcp-http-probe.ts";

const ORIGINAL_FETCH = globalThis.fetch;

const DEPS = {
  resolveVar: (name: string) => process.env[name],
  managedVarHints: { LINEAR_ACCESS_TOKEN: "connect Linear in Settings → Linear" },
  timeoutMs: 500,
};

function stubFetch(response: Response | Error, seen: { url?: string; init?: RequestInit } = {}) {
  globalThis.fetch = (async (url: any, init: any) => {
    seen.url = String(url);
    seen.init = init;
    if (response instanceof Error) throw response;
    return response;
  }) as typeof fetch;
  return seen;
}

describe("checkHttpServer", () => {
  beforeEach(() => {
    process.env.TEST_MCP_TOKEN = "tok";
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    delete process.env.TEST_MCP_TOKEN;
    delete process.env.LINEAR_ACCESS_TOKEN;
  });

  it("reports ok when the authenticated handshake succeeds", async () => {
    const seen = stubFetch(new Response("{}", { status: 200 }));
    const result = await checkHttpServer(
      "linear",
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
      },
      DEPS
    );

    assert.equal(result.status, "ok");
    assert.equal(seen.url, "https://mcp.example.com/mcp");
    // The credential is resolved, and the probe is a real MCP initialize —
    // which is the call that was failing while the old check reported ok.
    assert.equal((seen.init!.headers as any).Authorization, "Bearer tok");
    assert.equal(JSON.parse(String(seen.init!.body)).method, "initialize");
  });

  it("reports a rejected credential as an error, not as a live server", async () => {
    process.env.LINEAR_ACCESS_TOKEN = "stale-token";
    stubFetch(new Response("no", { status: 401 }));
    const result = await checkHttpServer(
      "linear",
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer ${LINEAR_ACCESS_TOKEN}" },
      },
      DEPS
    );

    assert.equal(result.status, "error");
    assert.match(result.message ?? "", /Credential rejected \(HTTP 401\)/);
    // Names where the token is minted, since the env isn't where it lives.
    assert.match(result.message ?? "", /Settings → Linear/);
  });

  it("reports an unset credential as skipped, never dialing with a blank bearer", async () => {
    delete process.env.TEST_MCP_TOKEN;
    const seen = stubFetch(new Response("{}", { status: 200 }));
    const result = await checkHttpServer(
      "linear",
      {
        transport: "http",
        url: "https://mcp.example.com/mcp",
        headers: { Authorization: "Bearer ${TEST_MCP_TOKEN}" },
      },
      DEPS
    );

    assert.equal(result.status, "skipped");
    assert.equal(seen.url, undefined);
  });

  it("reports a failed handshake rather than hanging on it", async () => {
    stubFetch(new Error("The operation was aborted due to timeout"));
    const result = await checkHttpServer(
      "linear",
      { transport: "http", url: "https://mcp.example.com/mcp" },
      DEPS
    );

    assert.equal(result.status, "error");
    assert.match(result.message ?? "", /Handshake failed/);
  });

  it("names the variables a hosted server's url and headers reference", () => {
    assert.deepEqual(
      referencedVars({
        transport: "http",
        url: "https://${MCP_HOST}/mcp",
        headers: { Authorization: "Bearer ${LINEAR_ACCESS_TOKEN}" },
      }),
      ["MCP_HOST", "LINEAR_ACCESS_TOKEN"]
    );
  });
});
