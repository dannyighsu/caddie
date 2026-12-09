import { describe, it, expect, vi } from "vitest";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import {
  describeMountFailures,
  fromRuntimeReport,
  preflightHostedServers,
  probeHttpServer,
} from "./mcp-preflight.js";

const linear = {
  transport: "http" as const,
  url: "https://mcp.linear.app/mcp",
  headers: { Authorization: "Bearer tok" },
};

function respond(status: number): typeof fetch {
  return vi.fn(async () => new Response("{}", { status })) as unknown as typeof fetch;
}

describe("probeHttpServer", () => {
  it("sends a real initialize with the run's own credential", async () => {
    const fetchImpl = respond(200);
    expect(await probeHttpServer(linear, { fetch: fetchImpl })).toBeNull();

    const [url, init] = vi.mocked(fetchImpl).mock.calls[0];
    expect(url).toBe("https://mcp.linear.app/mcp");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok");
    expect(JSON.parse(init!.body as string).method).toBe("initialize");
  });

  it("names a rejected credential as a rejected credential", async () => {
    const reason = await probeHttpServer(linear, { fetch: respond(401) });
    expect(reason).toMatch(/credential rejected \(HTTP 401\)/);
  });

  it("reports any other non-2xx with its status", async () => {
    expect(await probeHttpServer(linear, { fetch: respond(503) })).toBe(
      "HTTP 503 from https://mcp.linear.app/mcp"
    );
  });

  it("reports an unreachable endpoint without throwing", async () => {
    const refused = vi.fn(async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    }) as unknown as typeof fetch;
    expect(await probeHttpServer(linear, { fetch: refused })).toBe(
      "could not reach https://mcp.linear.app/mcp: ECONNREFUSED"
    );
  });

  // The MAT-169 failure itself: a server that accepts the connection and then
  // never answers. A real socket, so the real AbortSignal timeout is what fires.
  it("times out a server that never answers, and says it was a timeout", async () => {
    const server: Server = createServer(() => {
      /* hold the request open forever */
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const { port } = server.address() as AddressInfo;
    try {
      const reason = await probeHttpServer(
        { transport: "http", url: `http://127.0.0.1:${port}/mcp` },
        { timeoutMs: 200 }
      );
      expect(reason).toMatch(/^connection timed out after 0s/);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    }
  });
});

describe("preflightHostedServers", () => {
  it("probes hosted servers only, and returns just the failures", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      new Response("{}", { status: url.includes("bad") ? 401 : 200 })
    ) as unknown as typeof fetch;

    const failures = await preflightHostedServers(
      {
        linear,
        notion: { transport: "http", url: "https://bad.example/mcp" },
        // A local server is never spawned a second time to probe it.
        "local-rag": { command: "node", args: ["rag.js"] },
      },
      { fetch: fetchImpl }
    );

    expect(vi.mocked(fetchImpl)).toHaveBeenCalledTimes(2);
    expect(failures).toEqual([
      { name: "notion", reason: expect.stringMatching(/HTTP 401/), detectedBy: "preflight" },
    ]);
  });

  it("returns nothing when there is nothing hosted to probe", async () => {
    const fetchImpl = respond(200);
    expect(
      await preflightHostedServers({ reply: { command: "node", args: [] } }, { fetch: fetchImpl })
    ).toEqual([]);
    expect(vi.mocked(fetchImpl)).not.toHaveBeenCalled();
  });
});

describe("fromRuntimeReport", () => {
  it("turns the engine's status words into failures, skipping ones already known", () => {
    const already = [{ name: "linear", reason: "x", detectedBy: "preflight" as const }];
    expect(
      fromRuntimeReport(
        [
          { name: "linear", status: "failed" },
          { name: "notion", status: "failed" },
        ],
        already
      )
    ).toEqual([
      {
        name: "notion",
        reason: 'the agent runtime reported it as "failed" when it started',
        detectedBy: "runtime",
      },
    ]);
    expect(fromRuntimeReport(undefined)).toEqual([]);
  });
});

describe("describeMountFailures", () => {
  it("says nothing when everything connected", () => {
    expect(describeMountFailures([])).toBe("");
  });

  it("names each capability as configured-but-failed, with its reason", () => {
    const text = describeMountFailures([
      { name: "linear", reason: "connection timed out after 10s", detectedBy: "preflight" },
    ]);
    expect(text).toContain(
      "Capability `linear` is configured but failed to connect: connection timed out after 10s"
    );
    // The point of the line: not to be mistaken for "not set up".
    expect(text).toMatch(/not a missing integration/);
  });
});
