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
import { authorizeControlCall, BROKERED_ACTIONS, isBrokeredAction } from "./control-broker.js";
import { CHECK_KINDS, CHECK_REQUEST_FIELDS, loadOrchestratorCheckConfig } from "./orchestrator-check.js";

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
  it("only reply, email-team, close-session, session-update and orchestrator-check are brokered", async () => {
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
    //
    // `session-update` is on it for the same reason: the update's text is the
    // only thing that travels, and the channel it is posted in is the
    // session's own, from the run's record.
    //
    // `orchestrator-check` is on it for the same reason: the container names
    // a kind from a closed set and the criteria, and where the result is
    // delivered comes from the run's own record.
    const brokered = (await declarations())
      .filter((d) => (d.requirements ?? []).includes("brokered-control"))
      .map((d) => d.name)
      .sort();
    expect(brokered).toEqual(["close-session", "email-team", "orchestrator-check", "reply", "session-update"]);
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

  it("the session-update tool sends a channel only from the harness's injected record", async () => {
    // Locally the launcher injects CADDIE_SESSION_CHANNEL; in a container it
    // is the `brokered` placeholder and the tool sends no channel. The tool
    // takes no channel argument, so nothing the agent writes can name one.
    const script = resolve(HARNESS_ROOT, "tools/session-update-mcp.mjs");
    const source = await readFile(script, "utf-8");
    expect(source).toMatch(/action: "post_update"/);
    expect(source).toMatch(/body\.slackChannel = SESSION_CHANNEL/);
    expect(source).not.toMatch(/args\.(slackChannel|channel)/);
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

  it("the orchestrator-check tool offers exactly the kinds the broker accepts", async () => {
    // The tool's enum is what the agent sees; CHECK_KINDS is what is enforced.
    // A kind in one and not the other is either a tool that is refused at
    // first use or a kind nobody can ask for.
    const source = await readFile(resolve(HARNESS_ROOT, "tools/orchestrator-check-mcp.mjs"), "utf-8");
    const declared = source.match(/const CHECK_KINDS = (\[[^\]]*\]);/);
    expect(declared, "the tool declares CHECK_KINDS").toBeTruthy();
    expect(JSON.parse((declared as RegExpMatchArray)[1])).toEqual([...CHECK_KINDS]);
    // And it never sends a destination of its own.
    expect(source).not.toMatch(/slackChannel|externalId|replyTarget/);
    // Every property it offers is a field the broker forwards.
    const props = [...source.matchAll(/^ {8}([a-zA-Z]+): \{/gm)].map((m) => m[1]);
    expect(props.sort()).toEqual([...CHECK_REQUEST_FIELDS].sort());
  });

  it("the config parameterizes exactly the kinds that exist", async () => {
    // harness/orchestrator-checks.json is the reviewable half (allowlist,
    // resource patterns). A section for a kind the code doesn't have would read
    // as if it were enabled; a kind with no section has no reviewed rules.
    const raw = JSON.parse(await readFile(resolve(HARNESS_ROOT, "orchestrator-checks.json"), "utf-8"));
    expect(Object.keys(raw).filter((k) => !k.startsWith("_")).sort()).toEqual([...CHECK_KINDS].sort());
    const config = loadOrchestratorCheckConfig();
    expect(config["deploy-verify"].repos.length).toBeGreaterThan(0);
    for (const pattern of config["deploy-verify"].resourceNamePatterns) {
      // A pattern that is only a wildcard would allow any name.
      expect(pattern.replace(/\*/g, "").length, pattern).toBeGreaterThan(0);
    }
  });

  it("the check runs on profiles that cannot reach the install's accounts or the control API", async () => {
    // A check is a persistent run driven by text a container wrote. Its
    // profiles keep it to the browser and the shell: no mail, no egress, no
    // purge — and the clean browser unless the request asked (and a person
    // approved) otherwise.
    const agent = JSON.parse(await readFile(resolve(HARNESS_ROOT, "agent/agent.json"), "utf-8"));
    const all: string[] = agent.capabilities;
    for (const [name, browser] of [
      ["orchestrator-check", "browser-clean"],
      ["orchestrator-check-logged-in", "browser"],
    ] as const) {
      const profile = agent.profiles[name];
      expect(profile, name).toBeTruthy();
      expect(profile.executor ?? "persistent", name).toBe("persistent");
      const mounted = new Set(all.filter((c) => !(profile.removeCapabilities ?? []).includes(c)));
      for (const c of profile.addCapabilities ?? []) mounted.add(c);
      expect([...mounted].sort(), name).toEqual([browser]);
    }
    expect(agent.profiles.coding.addCapabilities).toContain("orchestrator-check");
  });

  it("an ops-task runs on a profile with no capability at all, on this machine", async () => {
    // An ops-task acts with the machine's own credentials through the shell —
    // that is the point of it — so everything else is taken away: no browser,
    // no mail, no egress, no control API. It can do the task; it can't tell
    // anyone about it except through its result.
    const agent = JSON.parse(await readFile(resolve(HARNESS_ROOT, "agent/agent.json"), "utf-8"));
    const profile = agent.profiles["orchestrator-ops"];
    expect(profile).toBeTruthy();
    expect(profile.executor ?? "persistent").toBe("persistent");
    const mounted = new Set(
      (agent.capabilities as string[]).filter((c) => !(profile.removeCapabilities ?? []).includes(c))
    );
    for (const c of profile.addCapabilities ?? []) mounted.add(c);
    expect([...mounted]).toEqual([]);
  });

  it("a session can't message another session: message_session is the orchestrator's alone", async () => {
    // `message_session` names its target — any open session — so it is the
    // kind of action a container must never be able to post. It lives on
    // `egress`, which needs the control API, so placement refuses it on
    // `ephemeral`; and the broker refuses it outright.
    expect(isBrokeredAction("message_session")).toBe(false);
    const refused = authorizeControlCall(
      { callId: "c1", action: "message_session", payload: { conversationId: "x", message: "hi" } },
      { sessionChannel: "C-self" }
    );
    expect("refused" in refused).toBe(true);

    const egress = JSON.parse(await readFile(resolve(CAPABILITIES_DIR, "egress.json"), "utf-8"));
    expect(egress.requirements).toContain("control-api");
    const tool = await readFile(resolve(HARNESS_ROOT, "tools/egress-mcp.mjs"), "utf-8");
    expect(tool).toContain('action: "message_session"');

    // Every profile that keeps `egress` runs on this machine; every
    // container-placed profile — the coding sessions among them — drops it.
    const agent = JSON.parse(await readFile(resolve(HARNESS_ROOT, "agent/agent.json"), "utf-8"));
    const base: string[] = agent.capabilities;
    for (const [name, profile] of Object.entries<{
      removeCapabilities?: string[];
      addCapabilities?: string[];
      executor?: string;
    }>(agent.profiles)) {
      const mounted =
        (base.includes("egress") && !(profile.removeCapabilities ?? []).includes("egress")) ||
        (profile.addCapabilities ?? []).includes("egress");
      if ((profile.executor ?? agent.executor ?? "persistent") === "ephemeral") {
        expect(mounted, name).toBe(false);
      }
    }
    expect(agent.profiles.coding.removeCapabilities).toContain("egress");
  });
});
