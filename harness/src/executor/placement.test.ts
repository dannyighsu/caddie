import { describe, it, expect, vi, beforeEach } from "vitest";
import { checkPlacement, describePlacementRefusal, provides } from "./placement.js";
import type { SecretPolicy } from "./secrets.js";
import * as fs from "fs/promises";

vi.mock("fs/promises");

const mockReadFile = vi.mocked(fs.readFile);

/** Serve capability declarations by name, like the real directory would. */
function capabilities(defs: Record<string, unknown>) {
  mockReadFile.mockImplementation(async (path: any) => {
    const name = String(path).split("/").pop()!.replace(/\.json$/, "");
    if (!(name in defs)) throw new Error(`ENOENT: ${path}`);
    return JSON.stringify(defs[name]);
  });
}

/** Only the model key may travel; HARNESS_ROOT isn't a secret at all. */
const secretPolicy: SecretPolicy = {
  exportable: { ANTHROPIC_API_KEY: "model credentials" },
  conflicts: {},
  harnessProvided: ["HARNESS_ROOT", "CADDIE_WORKSPACE"],
};

const query = {
  executor: "ephemeral" as const,
  capabilitiesDir: "/caps",
  secretPolicy,
};

describe("provides", () => {
  it("persistent satisfies every requirement, including unknown ones", () => {
    // The orchestrator machine is a real machine: a requirement this table has
    // never heard of is still something it has.
    expect(provides("persistent", "persistent-profile")).toBe(true);
    expect(provides("persistent", "stable-egress-ip")).toBe(true);
    expect(provides("persistent", "host-browser")).toBe(true);
    expect(provides("persistent", "something-invented-later")).toBe(true);
  });

  it("ephemeral satisfies none of them", () => {
    expect(provides("ephemeral", "persistent-profile")).toBe(false);
    expect(provides("ephemeral", "stable-egress-ip")).toBe(false);
    expect(provides("ephemeral", "host-browser")).toBe(false);
  });
});

describe("checkPlacement", () => {
  beforeEach(() => {
    mockReadFile.mockReset();
  });

  it("places a run whose capabilities declare nothing", async () => {
    capabilities({ notion: { name: "notion" }, reply: { name: "reply" } });

    const result = await checkPlacement({ ...query, capabilities: ["notion", "reply"] });
    expect(result.placeable).toBe(true);
    expect(result.blocked).toEqual([]);
  });

  it("refuses a browser run on an ephemeral executor", async () => {
    capabilities({
      browser: {
        name: "browser",
        requirements: ["persistent-profile", "stable-egress-ip"],
      },
    });

    const result = await checkPlacement({ ...query, capabilities: ["browser"] });
    expect(result.placeable).toBe(false);
    expect(result.blocked).toEqual([
      { capability: "browser", unmet: ["persistent-profile", "stable-egress-ip"] },
    ]);
  });

  it("places the same browser run on the persistent executor", async () => {
    capabilities({
      browser: {
        name: "browser",
        requirements: ["persistent-profile", "stable-egress-ip"],
      },
    });

    const result = await checkPlacement({
      ...query,
      executor: "persistent",
      capabilities: ["browser"],
    });
    expect(result.placeable).toBe(true);
  });

  it("reports every blocking capability, not just the first", async () => {
    capabilities({
      browser: { name: "browser", requirements: ["persistent-profile"] },
      notion: { name: "notion" },
      chrome: { name: "chrome", requirements: ["host-browser"] },
    });

    const result = await checkPlacement({
      ...query,
      capabilities: ["browser", "notion", "chrome"],
    });
    expect(result.blocked.map((b) => b.capability)).toEqual(["browser", "chrome"]);
  });

  it("checks chrome's requirements when only the enableChrome flag asks for it", async () => {
    // Chrome can be switched on by the flag alone, without "chrome" in the
    // capability list. The capability nothing in a container reproduces must
    // not be the one that slips through.
    capabilities({ chrome: { name: "chrome", requirements: ["host-browser"] } });

    const result = await checkPlacement({
      ...query,
      capabilities: [],
      enableChrome: true,
    });
    expect(result.placeable).toBe(false);
    expect(result.blocked).toEqual([{ capability: "chrome", unmet: ["host-browser"] }]);
  });

  it("does not double-check chrome when both the flag and the capability ask for it", async () => {
    capabilities({ chrome: { name: "chrome", requirements: ["host-browser"] } });

    const result = await checkPlacement({
      ...query,
      capabilities: ["chrome"],
      enableChrome: true,
    });
    expect(result.blocked).toHaveLength(1);
  });

  it("treats an unknown requirement as unmet on an ephemeral executor", async () => {
    // Fails closed in the direction that matters: a typo (or a requirement
    // added before this table knew about it) keeps work on the machine that
    // definitely has it, rather than silently placing it in the cloud.
    capabilities({ odd: { name: "odd", requirements: ["gpu"] } });

    const result = await checkPlacement({ ...query, capabilities: ["odd"] });
    expect(result.placeable).toBe(false);
    expect(result.blocked).toEqual([{ capability: "odd", unmet: ["gpu"] }]);
  });

  it("does not refuse a run over a declaration it could not read", async () => {
    // An unreadable or missing declaration leaves the capability unmounted and
    // warned about by the resolver; the run still proceeds without it, so
    // placement must not be the thing that kills it.
    capabilities({ notion: { name: "notion" } });

    const result = await checkPlacement({ ...query, capabilities: ["notion", "gone"] });
    expect(result.placeable).toBe(true);
    expect(result.unreadable).toEqual(["gone"]);
  });

  it("does not refuse a run over malformed JSON", async () => {
    mockReadFile.mockResolvedValue("{ not json");

    const result = await checkPlacement({ ...query, capabilities: ["broken"] });
    expect(result.placeable).toBe(true);
    expect(result.unreadable).toEqual(["broken"]);
  });

  it("refuses a capability whose credentials stay on the orchestrator", async () => {
    // Derived from the declaration's own ${VAR}s, not declared by hand: a
    // capability that gains a credential is covered the day it gains it.
    capabilities({
      notion: {
        name: "notion",
        server: {
          command: "bunx",
          args: ["@notionhq/notion-mcp-server"],
          env: { NOTION_TOKEN: "${NOTION_INTERNAL_TOKEN}" },
        },
      },
    });

    const result = await checkPlacement({ ...query, capabilities: ["notion"] });
    expect(result.placeable).toBe(false);
    expect(result.blocked).toEqual([
      {
        capability: "notion",
        unmet: ["host-secrets"],
        hostSecrets: ["NOTION_INTERNAL_TOKEN"],
      },
    ]);
  });

  it("places a capability whose only references are harness-provided paths", async () => {
    capabilities({
      reply: {
        name: "reply",
        server: { command: "node", args: ["${HARNESS_ROOT}/tools/reply-mcp.mjs"] },
      },
    });

    const result = await checkPlacement({ ...query, capabilities: ["reply"] });
    expect(result.placeable).toBe(true);
  });

  it("places a capability whose credential the policy marks exportable", async () => {
    capabilities({
      model: { name: "model", server: { command: "x", args: [], env: { K: "${ANTHROPIC_API_KEY}" } } },
    });

    const result = await checkPlacement({ ...query, capabilities: ["model"] });
    expect(result.placeable).toBe(true);
  });

  it("treats every credential as host-only when no policy is supplied", async () => {
    // Fail closed: a caller that forgot to load the policy must not be the
    // reason a credential reaches a container.
    capabilities({
      model: { name: "model", server: { command: "x", args: [], env: { K: "${ANTHROPIC_API_KEY}" } } },
    });

    const result = await checkPlacement({
      executor: "ephemeral",
      capabilitiesDir: "/caps",
      capabilities: ["model"],
    });
    expect(result.placeable).toBe(false);
  });

  it("keeps the same credentialed capability placeable on the orchestrator", async () => {
    capabilities({
      notion: { name: "notion", server: { command: "x", args: [], env: { T: "${NOTION_INTERNAL_TOKEN}" } } },
    });

    const result = await checkPlacement({
      ...query,
      executor: "persistent",
      capabilities: ["notion"],
    });
    expect(result.placeable).toBe(true);
  });

  it("reports a declared requirement and a host-only credential together", async () => {
    capabilities({
      artifacts: {
        name: "artifacts",
        requirements: ["control-api"],
        server: { command: "node", args: [], env: { P: "${ARTIFACTS_PASSWORD}" } },
      },
    });

    const result = await checkPlacement({ ...query, capabilities: ["artifacts"] });
    expect(result.blocked[0].unmet).toEqual(["control-api", "host-secrets"]);
    expect(result.blocked[0].hostSecrets).toEqual(["ARTIFACTS_PASSWORD"]);
  });

  it("reads each capability once when it appears twice", async () => {
    capabilities({ notion: { name: "notion" } });

    await checkPlacement({ ...query, capabilities: ["notion", "notion"] });
    expect(mockReadFile).toHaveBeenCalledTimes(1);
  });
});

describe("checkPlacement: the proxy declaration", () => {
  beforeEach(() => {
    mockReadFile.mockReset();
  });

  it("places a run that declares no proxied servers, reading nothing extra", async () => {
    // The default, and the common path: no declaration, no work, no refusal.
    capabilities({ "web-search": { name: "web-search" } });

    const result = await checkPlacement({ ...query, capabilities: ["web-search"] });
    expect(result.placeable).toBe(true);
    expect(result.unproxyable).toEqual([]);
    expect(mockReadFile).toHaveBeenCalledTimes(1);
  });

  it("places a declared capability that is a real MCP server", async () => {
    capabilities({
      "mcp-proxy": { name: "mcp-proxy", requirements: ["brokered-mcp"], server: { command: "node", args: [] } },
      linear: { name: "linear", server: { command: "bunx", args: [] } },
    });

    const result = await checkPlacement({
      ...query,
      capabilities: ["mcp-proxy"],
      proxyCapabilities: ["linear"],
    });
    expect(result.placeable, describePlacementRefusal(result)).toBe(true);
  });

  it("refuses a declared capability with no declaration file, and says so", async () => {
    capabilities({ "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } } });

    const result = await checkPlacement({
      ...query,
      capabilities: ["mcp-proxy"],
      proxyCapabilities: ["linaer"],
    });
    expect(result.placeable).toBe(false);
    const reason = describePlacementRefusal(result);
    expect(reason).toContain('"linaer"');
    expect(reason).toContain("no \"linaer.json\" capability declaration");
    // The refusal is the point: a typo must not read as "proxying is off".
    expect(reason).toContain("proxyCapabilities");
  });

  it("refuses a flag-only capability, which has no tools to forward", async () => {
    capabilities({
      "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } },
      chrome: { name: "chrome", requirements: ["host-browser"] },
    });

    const result = await checkPlacement({
      ...query,
      capabilities: ["mcp-proxy"],
      proxyCapabilities: ["chrome"],
    });
    expect(result.placeable).toBe(false);
    expect(describePlacementRefusal(result)).toContain("no MCP server");
  });

  it("refuses to proxy anything that posts to the control API", async () => {
    // The standing decision MAT-161 made. These already have a channel with a
    // deliberately short allowlist; a second, wider one would make it
    // decorative. Declaring them on purpose is still refused.
    capabilities({
      "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } },
      purge: { name: "purge", requirements: ["control-api"], server: { command: "node", args: [] } },
      reply: { name: "reply", requirements: ["brokered-control"], server: { command: "node", args: [] } },
    });

    for (const name of ["purge", "reply"]) {
      const result = await checkPlacement({
        ...query,
        capabilities: ["mcp-proxy"],
        proxyCapabilities: [name],
      });
      expect(result.placeable, `${name} must not be proxyable`).toBe(false);
      expect(describePlacementRefusal(result)).toContain("control API");
    }
  });

  it("refuses to proxy a capability the run also mounts directly", async () => {
    capabilities({
      "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } },
      linear: { name: "linear", server: { command: "bunx", args: [] } },
    });

    const result = await checkPlacement({
      ...query,
      capabilities: ["mcp-proxy", "linear"],
      proxyCapabilities: ["linear"],
    });
    expect(result.placeable).toBe(false);
    expect(describePlacementRefusal(result)).toContain("mounted directly");
  });

  it("refuses to proxy the proxy", async () => {
    capabilities({ "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } } });

    const result = await checkPlacement({
      ...query,
      capabilities: ["mcp-proxy"],
      proxyCapabilities: ["mcp-proxy"],
    });
    expect(result.placeable).toBe(false);
    expect(describePlacementRefusal(result)).toContain("cannot proxy itself");
  });

  it("refuses a proxy declaration on the persistent executor", async () => {
    // Proxying forwards a container's MCP calls to this machine. A run already
    // on it should mount the server, not talk to itself — and a profile that
    // says otherwise is a misconfiguration worth naming rather than absorbing.
    capabilities({ linear: { name: "linear", server: { command: "bunx", args: [] } } });

    const result = await checkPlacement({
      ...query,
      executor: "persistent",
      capabilities: [],
      proxyCapabilities: ["linear"],
    });
    expect(result.placeable).toBe(false);
    expect(describePlacementRefusal(result)).toContain("already on it");
  });

  it("reports an unmet requirement and an unproxyable declaration together", async () => {
    capabilities({
      browser: { name: "browser", requirements: ["persistent-profile"] },
      "mcp-proxy": { name: "mcp-proxy", server: { command: "node", args: [] } },
      chrome: { name: "chrome", requirements: ["host-browser"] },
    });

    const result = await checkPlacement({
      ...query,
      capabilities: ["browser", "mcp-proxy"],
      proxyCapabilities: ["chrome"],
    });
    const reason = describePlacementRefusal(result);
    expect(reason).toContain('"browser"');
    expect(reason).toContain('"chrome"');
  });
});

describe("provides: brokered-mcp", () => {
  it("is the one thing an ephemeral executor provides beyond brokered control", () => {
    expect(provides("ephemeral", "brokered-control")).toBe(true);
    expect(provides("ephemeral", "brokered-mcp")).toBe(true);
    expect(provides("ephemeral", "control-api")).toBe(false);
  });
});

describe("describePlacementRefusal", () => {
  it("names the capability, what it needs, and both ways out", () => {
    const reason = describePlacementRefusal({
      executor: "ephemeral",
      placeable: false,
      blocked: [{ capability: "browser", unmet: ["persistent-profile", "stable-egress-ip"] }],
      unproxyable: [],
      unreadable: [],
    });

    expect(reason).toContain('"ephemeral"');
    expect(reason).toContain('"browser"');
    expect(reason).toContain("browser profile directory that survives between runs");
    expect(reason).toContain("stable outbound IP address");
    expect(reason).toContain('"persistent"');
  });

  it("names the specific credentials that stayed behind", () => {
    const reason = describePlacementRefusal({
      executor: "ephemeral",
      placeable: false,
      blocked: [
        {
          capability: "notion",
          unmet: ["host-secrets"],
          hostSecrets: ["NOTION_INTERNAL_TOKEN"],
        },
      ],
      unproxyable: [],
      unreadable: [],
    });
    expect(reason).toContain("credentials the install keeps on the orchestrator");
    expect(reason).toContain("NOTION_INTERNAL_TOKEN");
  });

  it("passes an unknown requirement through verbatim rather than dropping it", () => {
    const reason = describePlacementRefusal({
      executor: "ephemeral",
      placeable: false,
      blocked: [{ capability: "odd", unmet: ["gpu"] }],
      unproxyable: [],
      unreadable: [],
    });
    expect(reason).toContain("gpu");
  });
});

describe("brokered control", () => {
  it("is provided on ephemeral, while direct control-api access is not", async () => {
    // The two halves of MAT-161's placement change, which is the whole
    // placement-side change: a capability that posts only brokered actions is
    // placeable on a container; one that needs the loopback API itself is not.
    expect(provides("ephemeral", "brokered-control")).toBe(true);
    expect(provides("ephemeral", "control-api")).toBe(false);
    expect(provides("persistent", "control-api")).toBe(true);

    capabilities({
      reply: { name: "reply", requirements: ["brokered-control"] },
      purge: { name: "purge", requirements: ["control-api"] },
    });

    const brokered = await checkPlacement({
      capabilities: ["reply"],
      executor: "ephemeral",
      capabilitiesDir: "/caps",
    });
    expect(brokered.placeable).toBe(true);

    const direct = await checkPlacement({
      capabilities: ["purge"],
      executor: "ephemeral",
      capabilitiesDir: "/caps",
    });
    expect(direct.placeable).toBe(false);
    expect(describePlacementRefusal(direct)).toContain("reachable from the orchestrator only");
  });
});
