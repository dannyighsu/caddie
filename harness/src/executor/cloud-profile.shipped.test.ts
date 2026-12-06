/**
 * Guards the *shipped* agent definition's `ephemeral` profiles against the
 * placement check that runs before them.
 *
 * A profile that asks for `ephemeral` is asserting that every capability it
 * keeps can run on a fresh container. The launcher checks that assertion and
 * refuses the run — which is the right failure, but it happens at launch, once,
 * on whoever is waiting. The common way to break it is from a distance: add a
 * capability to the agent's *base* set, and every profile that didn't remove it
 * becomes unplaceable without anything in that profile changing.
 *
 * So this reads the real `agent.json` and the real `secrets.json`, resolves
 * each ephemeral profile's effective capability set the way the launcher does,
 * and asserts placement succeeds.
 */

import { describe, expect, it } from "vitest";
import { readFile } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { resolveProfileCapabilities } from "../agent/launcher.js";
import type { AgentConfig } from "../agent/types.js";
import { checkPlacement, describePlacementRefusal } from "./placement.js";
import { loadSecretPolicy } from "./secrets.js";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const AGENT_DIR = resolve(HARNESS_ROOT, "agent");
const CAPABILITIES_DIR = resolve(HARNESS_ROOT, "capabilities");

async function shippedAgent(): Promise<AgentConfig> {
  return JSON.parse(await readFile(resolve(AGENT_DIR, "agent.json"), "utf-8")) as AgentConfig;
}

describe("shipped agent.json: profiles placed on ephemeral", () => {
  it("every ephemeral profile is actually placeable there", async () => {
    const agent = await shippedAgent();
    const policy = await loadSecretPolicy(HARNESS_ROOT);
    const ephemeral = Object.entries(agent.profiles ?? {}).filter(
      ([, profile]) => profile.executor === "ephemeral"
    );

    for (const [name, profile] of ephemeral) {
      const result = await checkPlacement({
        capabilities: resolveProfileCapabilities(agent.capabilities ?? [], profile),
        enableChrome: profile.enableChrome ?? false,
        executor: "ephemeral",
        capabilitiesDir: CAPABILITIES_DIR,
        secretPolicy: policy,
      });
      expect(
        result.placeable,
        `profile "${name}": ${describePlacementRefusal(result)}`
      ).toBe(true);
    }
  });

  it("the cloud profile exists and keeps nothing that needs the control API", async () => {
    // It is the smoke-test profile for the ephemeral lane (containers/README.md).
    // Dropping `reply` is not an oversight: a cloud run's result comes home
    // through the dispatcher, and brokering the control API is MAT-161.
    const agent = await shippedAgent();
    const cloud = agent.profiles?.cloud;
    expect(cloud, "no `cloud` profile in agent.json").toBeDefined();
    expect(cloud?.executor).toBe("ephemeral");

    const effective = resolveProfileCapabilities(agent.capabilities ?? [], cloud);
    for (const name of ["reply", "egress", "email", "email-team", "purge", "introspect"]) {
      expect(effective, `${name} needs the control API`).not.toContain(name);
    }
  });
});
