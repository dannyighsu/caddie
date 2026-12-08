/**
 * Guards the *shipped* capability declarations against the failure that
 * produced MAT-169.
 *
 * Linear's MCP is a healthy hosted endpoint; what broke was the local proxy we
 * put in front of it. `mcp-remote` exists to negotiate OAuth on behalf of a
 * client that can't speak remote MCP — which both of our runtimes can — and a
 * headless run cannot finish an OAuth negotiation, so the proxy sat in it until
 * the 30s connect timeout and the capability went silently absent.
 *
 * So this reads the real `harness/capabilities/`: a hosted server is declared
 * as one, and no declaration reintroduces a proxy.
 *
 * "A proxy" here means a *package fetched to stand between the runtime and a
 * remote endpoint* — `mcp-remote`, `supergateway`, the `mcp-proxy` npm shim.
 * It does not mean every local server whose name contains "proxy": MAT-170's
 * `mcp-proxy` capability is this repo's own stub, which negotiates no OAuth and
 * fronts no remote endpoint — it forwards `tools/list` and `tools/call` to the
 * orchestrator over the run's existing poll. So the check is scoped to tokens
 * that name a package, and in-repo tool paths (`${HARNESS_ROOT}/tools/…`) are
 * not packages.
 */

import { describe, expect, it } from "vitest";
import { readdir, readFile } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CAPABILITIES_DIR = resolve(HARNESS_ROOT, "capabilities");

interface Declaration {
  name: string;
  server?: {
    transport?: string;
    command?: string;
    args?: string[];
    url?: string;
    headers?: Record<string, string>;
    env?: Record<string, string>;
  };
}

async function declarations(): Promise<Declaration[]> {
  const files = (await readdir(CAPABILITIES_DIR)).filter((f) => f.endsWith(".json"));
  return Promise.all(
    files.map(async (f) => JSON.parse(await readFile(resolve(CAPABILITIES_DIR, f), "utf-8")))
  );
}

describe("shipped capability transports", () => {
  it("mounts no capability through a remote-MCP proxy process", async () => {
    const proxied = (await declarations())
      .filter((d) =>
        [d.server?.command ?? "", ...(d.server?.args ?? [])]
          // An in-repo script is this repo's own code, not a package standing
          // in front of a remote endpoint.
          .filter((a) => !a.startsWith("${HARNESS_ROOT}/"))
          .some((a) => /mcp-remote|supergateway|mcp-proxy/.test(a))
      )
      .map((d) => d.name);
    expect(proxied).toEqual([]);
  });

  it("declares Linear as a hosted server with a bearer header", async () => {
    const linear = (await declarations()).find((d) => d.name === "linear");
    expect(linear?.server?.transport).toBe("http");
    expect(linear?.server?.url).toBe("https://mcp.linear.app/mcp");
    expect(linear?.server?.headers?.Authorization).toBe("Bearer ${LINEAR_ACCESS_TOKEN}");
    // No process to spawn, and nothing for the launcher's CADDIE_* env to go in.
    expect(linear?.server?.command).toBeUndefined();
    expect(linear?.server?.env).toBeUndefined();
  });

  it("gives every hosted server a url and every local server a command", async () => {
    for (const d of await declarations()) {
      if (!d.server) continue;
      if (d.server.transport === "http") {
        expect(d.server.url, `${d.name} declares no url`).toBeTruthy();
        expect(d.server.command, `${d.name} declares both a url and a command`).toBeUndefined();
      } else {
        expect(d.server.command, `${d.name} declares no command`).toBeTruthy();
      }
    }
  });
});
