/**
 * Guards the broker's allowlist against the *shipped* capability declarations.
 *
 * The allowlist and the declarations are two halves of one decision. A
 * capability that declares `brokered-control` is asserting "every control
 * action I post is brokered"; `BROKERED_ACTIONS` is what actually decides.
 * Moving a capability onto the requirement without widening the allowlist
 * mounts a tool that fails at first use; widening the allowlist without
 * meaning to is how `purge` ends up reachable from a container.
 *
 * So this reads the real `harness/capabilities/` and the real tool scripts.
 */

import { describe, expect, it } from "vitest";
import { readdir, readFile } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { BROKERED_ACTIONS, isBrokeredAction } from "./control-broker.js";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const CAPABILITIES_DIR = resolve(HARNESS_ROOT, "capabilities");

interface Declaration {
  name: string;
  requirements?: string[];
  server?: { args?: string[] };
}

async function declarations(): Promise<Declaration[]> {
  const files = (await readdir(CAPABILITIES_DIR)).filter((f) => f.endsWith(".json"));
  return Promise.all(
    files.map(async (f) => JSON.parse(await readFile(resolve(CAPABILITIES_DIR, f), "utf-8")))
  );
}

describe("shipped capabilities vs the broker's allowlist", () => {
  it("only reply, email-team and close-session are brokered", async () => {
    // Not a style assertion. Adding a capability here is a decision about what
    // a container may make the orchestrator do on its behalf, and it belongs
    // in a diff someone reads — together with the `BROKERED_ACTIONS` change it
    // needs.
    //
    // `close-session` is on the list because what it acts on is not the
    // container's to name either: the closing report is the only thing that
    // travels, and which session is closed comes from the run's own record
    // (MAT-182). The orchestrator's channel-taking `close_session` stays on
    // `egress`, which is refused at placement.
    const brokered = (await declarations())
      .filter((d) => (d.requirements ?? []).includes("brokered-control"))
      .map((d) => d.name)
      .sort();
    expect(brokered).toEqual(["close-session", "email-team", "reply"]);
  });

  it("the close-session tool sends no channel of its own", async () => {
    // The field allowlist already drops one, so this is the second, cheaper
    // check: the tool should never have been written to send a channel, and a
    // reader of the script shouldn't have to trust the broker to know that.
    const script = resolve(HARNESS_ROOT, "tools/close-session-mcp.mjs");
    const source = await readFile(script, "utf-8");
    expect(source).not.toMatch(/slackChannel/);
    expect(source).toMatch(/action: "close_session"/);
  });

  it("the capabilities that need more than the allowlist still declare control-api", async () => {
    // `control-api` is what keeps them refused on a container. These are
    // content deletion, arbitrary agent execution, and reading other runs'
    // transcripts.
    const byName = new Map((await declarations()).map((d) => [d.name, d]));
    for (const name of ["egress", "email", "purge", "introspect"]) {
      expect(
        byName.get(name)?.requirements ?? [],
        `${name} must keep requiring the control API directly`
      ).toContain("control-api");
    }
  });

  it("every action the brokered tools post is on the allowlist", async () => {
    // The real coupling: the tool scripts are what choose an action, and a
    // brokered capability whose tool posts something unlisted would mount
    // cleanly and then be refused mid-turn.
    const brokered = (await declarations()).filter((d) =>
      (d.requirements ?? []).includes("brokered-control")
    );
    expect(brokered.length).toBeGreaterThan(0);

    for (const declaration of brokered) {
      const script = (declaration.server?.args ?? [])
        .find((a) => a.endsWith(".mjs"))
        ?.replace("${HARNESS_ROOT}", HARNESS_ROOT);
      expect(script, `${declaration.name} has no tool script`).toBeTruthy();
      const source = await readFile(script as string, "utf-8");
      const posted = [...source.matchAll(/action:\s*"([a-z_]+)"/g)].map((m) => m[1]);
      expect(posted.length, `${declaration.name} posts no control action`).toBeGreaterThan(0);
      for (const action of posted) {
        expect(
          isBrokeredAction(action),
          `${declaration.name} posts "${action}", which is not in ${BROKERED_ACTIONS.join(", ")}`
        ).toBe(true);
      }
    }
  });

  it("the brokered tools read CADDIE_CONTROL_URL, or they post to a portal a container can't see", async () => {
    const brokered = (await declarations()).filter((d) =>
      (d.requirements ?? []).includes("brokered-control")
    );
    for (const declaration of brokered) {
      const script = (declaration.server?.args ?? [])
        .find((a) => a.endsWith(".mjs"))
        ?.replace("${HARNESS_ROOT}", HARNESS_ROOT);
      const source = await readFile(script as string, "utf-8");
      expect(source, `${declaration.name} ignores CADDIE_CONTROL_URL`).toContain(
        "CADDIE_CONTROL_URL"
      );
    }
  });
});
