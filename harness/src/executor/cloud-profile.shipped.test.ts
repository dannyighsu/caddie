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

  it("every file an ephemeral profile names actually exists", async () => {
    // A typo here is a run that dies at launch — a missing system prompt
    // throws, and a named skill that isn't there is silently absent instead.
    const agent = await shippedAgent();
    for (const [name, profile] of Object.entries(agent.profiles ?? {})) {
      if (profile.executor !== "ephemeral") continue;
      if (profile.systemPrompt) {
        await expect(
          readFile(resolve(AGENT_DIR, profile.systemPrompt), "utf-8"),
          `profile "${name}": systemPrompt ${profile.systemPrompt} is missing`
        ).resolves.toBeTruthy();
      }
      for (const skill of profile.skills ?? []) {
        await expect(
          readFile(resolve(HARNESS_ROOT, "skills", "core", skill, "SKILL.md"), "utf-8"),
          `profile "${name}": skill "${skill}" has no SKILL.md`
        ).resolves.toBeTruthy();
      }
    }
  });

  it("the coding profile is a sub-agent, not the install's agent", async () => {
    // The point of the profile: a container run is told it is a coding agent,
    // not someone's assistant. Without this it inherits PERSONA + SYSTEM.
    const agent = await shippedAgent();
    const coding = agent.profiles?.coding;
    expect(coding, "no `coding` profile in agent.json").toBeDefined();
    expect(coding?.executor).toBe("ephemeral");
    expect(coding?.systemPrompt).toBeTruthy();
    expect(coding?.grant ?? "user").toBe("user");
    expect(coding?.skills).toContain("cloud-coding-session");
  });

  it("the cloud-broker profile keeps exactly the brokered pair", async () => {
    // The broker's end-to-end test profile (containers/README.md): `cloud`
    // plus the two capabilities the broker carries, and nothing else. It is
    // placeable only *because* the broker exists — before MAT-161 the same
    // profile would have been refused — so this doubles as the assertion that
    // `brokered-control` is provided on ephemeral.
    const agent = await shippedAgent();
    const profile = agent.profiles?.["cloud-broker"];
    expect(profile, "no `cloud-broker` profile in agent.json").toBeDefined();
    expect(profile?.executor).toBe("ephemeral");

    const effective = resolveProfileCapabilities(agent.capabilities ?? [], profile);
    expect(effective).toContain("reply");
    expect(effective).toContain("email-team");
    for (const name of ["egress", "email", "purge", "introspect"]) {
      expect(effective, `${name} needs more than the broker's allowlist`).not.toContain(name);
    }
  });

  it("the cloud-preview profile is `cloud` with previews, and nothing that waits on the orchestrator", async () => {
    // The preview end-to-end check's profile (containers/README.md, "Verifying
    // previews end to end"). scripts/verify-preview.mjs posts a run straight to
    // a staging Worker with no orchestrator polling it, so the profile must
    // queue no control call and proxy no MCP server — either would leave the
    // run waiting on an answer nobody sends.
    const agent = await shippedAgent();
    const profile = agent.profiles?.["cloud-preview"];
    expect(profile, "no `cloud-preview` profile in agent.json").toBeDefined();
    expect(profile?.executor).toBe("ephemeral");
    expect(profile?.proxyCapabilities ?? []).toEqual([]);
    const effective = resolveProfileCapabilities(agent.capabilities ?? [], profile);
    expect(effective).toContain("preview");
    for (const name of ["reply", "email-team", "close-session", "egress", "email", "purge", "introspect"]) {
      expect(effective, `${name} would wait on the orchestrator`).not.toContain(name);
    }
  });

  it("the cloud profile exists and keeps nothing that needs the control API", async () => {
    // It is the smoke-test profile for the ephemeral lane (containers/README.md),
    // and stays the minimal one: it proves a container runs the agent, with
    // nothing else in the way. `reply` is now brokerable (MAT-161) but belongs
    // to `cloud-broker`, which exists so that this profile keeps testing one
    // thing.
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
