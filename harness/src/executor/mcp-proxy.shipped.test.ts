/**
 * Guards the *shipped* configuration's answer to one question: what does a
 * cloud run get to reach on this machine?
 *
 * Today the answer is **Linear, for the `coding` profile, and nothing else**
 * (MAT-176) — and that is the property worth a test rather than a comment. The
 * proxy is generic by design — one stub, no code per tool — so the only thing
 * standing between a container running freshly cloned repository code and the
 * orchestrator's Gmail, calendar and Notion tokens is the per-profile
 * `proxyCapabilities` declaration defaulting to empty.
 *
 * A default like that decays quietly. A declaration added to the wrong profile,
 * a base-set grant introduced "for convenience", a refactor that makes the
 * stub mount unconditionally: none of them look like a security change in a
 * diff. So this reads the real `agent.json`, the real `harness/capabilities/`,
 * the real `permissions.json` and the real stub script, and asserts the
 * default is deny on every one of them.
 *
 * See MAT-170 and docs/EXECUTORS.md § Proxied MCP servers.
 */

import { describe, expect, it } from "vitest";
import { readdir, readFile } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { resolveProfileCapabilities } from "../agent/launcher.js";
import type { AgentConfig } from "../agent/types.js";
import { checkPlacement, describePlacementRefusal } from "./placement.js";
import { loadSecretPolicy } from "./secrets.js";
import {
  executeProxyCall,
  resolveProxyCapabilities,
  withProxyStub,
  MCP_PROXY_ACTIONS,
  MCP_PROXY_CAPABILITY,
} from "./mcp-proxy.js";
import { BROKERED_ACTIONS } from "./control-broker.js";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const AGENT_DIR = resolve(HARNESS_ROOT, "agent");
const CAPABILITIES_DIR = resolve(HARNESS_ROOT, "capabilities");

async function shippedAgent(): Promise<AgentConfig> {
  return JSON.parse(await readFile(resolve(AGENT_DIR, "agent.json"), "utf-8")) as AgentConfig;
}

async function declaration(name: string): Promise<{
  name: string;
  requirements?: string[];
  server?: { args?: string[] };
}> {
  return JSON.parse(await readFile(resolve(CAPABILITIES_DIR, `${name}.json`), "utf-8"));
}

describe("shipped agent.json: the default is deny", () => {
  it("only the coding profile proxies, and only Linear", async () => {
    // Not a style assertion. Adding a name here is a decision to let a
    // container reach that capability's credential on this machine, and it
    // belongs in a diff someone reads — together with this test changing.
    //
    // `coding` has Linear (MAT-176) so a session can move its own ticket to In
    // Progress when it starts and In Review when the PR is up, rather than the
    // orchestrator doing it afterwards from what the session reported. Gmail,
    // the calendar and Notion are deliberately not on that list, and no other
    // profile declares anything at all.
    const agent = await shippedAgent();
    const declaring = Object.fromEntries(
      Object.entries(agent.profiles ?? {})
        .map(([name, profile]) => [name, resolveProxyCapabilities(profile)] as const)
        .filter(([, proxied]) => proxied.length > 0)
    );
    expect(declaring).toEqual({ coding: ["linear"] });
  });

  it("a profile that declares nothing mounts no proxy tool", async () => {
    // The mechanism, not just the configuration: the stub is what makes
    // proxying *possible* in a container, and a profile that said nothing must
    // not have it. Checked on every profile, so a new one is covered the day
    // it is added.
    const agent = await shippedAgent();
    for (const [name, profile] of Object.entries(agent.profiles ?? {})) {
      const proxied = resolveProxyCapabilities(profile);
      const effective = withProxyStub(
        resolveProfileCapabilities(agent.capabilities ?? [], profile),
        proxied
      );
      if (proxied.length === 0) {
        expect(effective, `profile "${name}" proxies nothing but mounts the stub`).not.toContain(
          MCP_PROXY_CAPABILITY
        );
      } else {
        expect(effective, `profile "${name}" proxies but has no stub`).toContain(
          MCP_PROXY_CAPABILITY
        );
      }
    }
  });

  it("a run with no profile at all proxies nothing", async () => {
    // The base configuration has no `proxyCapabilities` to read, and must not
    // acquire one: this is the only field a profile can set that the base set
    // deliberately cannot.
    expect(resolveProxyCapabilities(undefined)).toEqual([]);
    const agent = (await shippedAgent()) as AgentConfig & { proxyCapabilities?: string[] };
    expect(
      agent.proxyCapabilities,
      "agent.json declares proxyCapabilities at the top level — it is per-profile only"
    ).toBeUndefined();
  });

  it("refuses every proxied call when nothing is granted", async () => {
    // The runtime half of the same claim, independent of what was mounted. A
    // container that posts a proxy action anyway is refused on the
    // orchestrator, where the run's identity lives.
    for (const action of MCP_PROXY_ACTIONS) {
      const result = await executeProxyCall(
        { callId: "c", action, payload: { tool: "linear__create_issue" } },
        null,
        []
      );
      expect(result.status, `${action} must be refused`).toBe(403);
    }
  });

  it("every profile's proxy declaration is actually placeable", async () => {
    // Future-proofing the one above: the day a profile declares something,
    // this asserts the declaration can be honoured rather than refused at
    // launch on whoever is waiting.
    const agent = await shippedAgent();
    const policy = await loadSecretPolicy(HARNESS_ROOT);
    for (const [name, profile] of Object.entries(agent.profiles ?? {})) {
      const proxied = resolveProxyCapabilities(profile);
      if (proxied.length === 0) continue;
      const result = await checkPlacement({
        capabilities: withProxyStub(
          resolveProfileCapabilities(agent.capabilities ?? [], profile),
          proxied
        ),
        proxyCapabilities: proxied,
        enableChrome: profile.enableChrome ?? false,
        executor: profile.executor ?? "persistent",
        capabilitiesDir: CAPABILITIES_DIR,
        secretPolicy: policy,
      });
      expect(result.placeable, `profile "${name}": ${describePlacementRefusal(result)}`).toBe(true);
    }
  });
});

describe("shipped capabilities: the stub is the only proxy", () => {
  it("exactly one capability declares brokered-mcp, and it is the stub", async () => {
    const files = (await readdir(CAPABILITIES_DIR)).filter((f) => f.endsWith(".json"));
    const declared: string[] = [];
    for (const file of files) {
      const def = await declaration(file.replace(/\.json$/, ""));
      if ((def.requirements ?? []).includes("brokered-mcp")) declared.push(def.name);
    }
    expect(declared).toEqual([MCP_PROXY_CAPABILITY]);
  });

  it("the stub posts only proxy actions, and no control actions", async () => {
    // The other half of the split: these two never reach `/api/control`, and
    // the broker's own allowlist stays exactly as short as it was.
    const def = await declaration(MCP_PROXY_CAPABILITY);
    const script = (def.server?.args ?? [])
      .find((a) => a.endsWith(".mjs"))
      ?.replace("${HARNESS_ROOT}", HARNESS_ROOT);
    expect(script, "the stub has no tool script").toBeTruthy();
    const source = await readFile(script as string, "utf-8");

    const posted = [...source.matchAll(/forward\(\s*"([a-z_]+)"/g)].map((m) => m[1]);
    expect(posted.length, "the stub posts nothing").toBeGreaterThan(0);
    for (const action of posted) {
      expect(MCP_PROXY_ACTIONS as readonly string[], `the stub posts "${action}"`).toContain(
        action
      );
      expect(
        BROKERED_ACTIONS as readonly string[],
        `"${action}" must not be a control action`
      ).not.toContain(action);
    }
  });

  it("the stub reads CADDIE_CONTROL_URL, or it posts to a portal a container can't see", async () => {
    const def = await declaration(MCP_PROXY_CAPABILITY);
    const script = (def.server?.args ?? [])
      .find((a) => a.endsWith(".mjs"))
      ?.replace("${HARNESS_ROOT}", HARNESS_ROOT);
    const source = await readFile(script as string, "utf-8");
    expect(source).toContain("CADDIE_CONTROL_URL");
  });

  it("the stub is denied to a guest run", async () => {
    // A guest's run is default-deny on everything, and this is the capability
    // where that matters most: it fronts whatever the profile granted.
    const policy = JSON.parse(
      await readFile(resolve(HARNESS_ROOT, "permissions.json"), "utf-8")
    ) as Record<string, Record<string, Record<string, boolean>>>;
    for (const grant of ["admin", "user"]) {
      expect(policy.guest?.[grant]?.[MCP_PROXY_CAPABILITY]).toBe(false);
      expect(policy.team?.[grant]?.[MCP_PROXY_CAPABILITY]).toBe(true);
    }
  });
});
