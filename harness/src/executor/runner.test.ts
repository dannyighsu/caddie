/**
 * The runner's branch discipline: a turn that ends in a container does not end
 * until its work is on the remote. The behaviour of `secureWorkTree` itself is
 * tested in worktree.test.ts; what matters here is the wiring — that it runs on
 * every turn including a failed one, and that what it did reaches the person
 * rather than only the container's log.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createRunner } from "./runner.js";
import { serializeInput } from "./protocol.js";
import type { RunRequest } from "./protocol.js";
import type { AgentInput, AgentResult } from "../agent/types.js";

const LANE = "conv-77";

const input: AgentInput = {
  prompt: "fix the bug",
  profile: "coding",
  lane: LANE,
  identity: { trustTier: "team", senderIdentity: "Owner", originChannel: "slack" },
};

let root: string;
let remote: string;
let ws: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).trim();
}

/** A workspace that is a clone of a bare remote, on a session branch. */
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "runner-test-"));
  writeFileSync(join(root, "gitconfig"), "");
  remote = join(root, "remote.git");
  ws = join(root, "workspace");
  mkdirSync(remote, { recursive: true });
  git(root, "init", "--bare", "-q", "-b", "main", remote);

  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  git(seed, "remote", "add", "origin", remote);
  writeFileSync(join(seed, "README"), "hello");
  git(seed, "add", "README");
  git(seed, "commit", "-q", "-m", "first");
  git(seed, "push", "-q", "origin", "main");

  git(root, "clone", "-q", remote, ws);
  git(ws, "remote", "set-head", "origin", "-a");
  git(ws, "checkout", "-q", "-b", "fix-the-bug");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Run one turn to completion and return its result. */
async function turn(launch: () => Promise<AgentResult>): Promise<AgentResult> {
  const runner = createRunner({
    agentDir: join(root, "agent"),
    workspace: ws,
    home: root,
    launcher: { launch },
  });
  const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest);
  expect(runId).toBeTruthy();
  for (let i = 0; i < 200 && runner.status(runId!)?.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const status = runner.status(runId!);
  expect(status?.status).toBe("done");
  return status!.result!;
}

const ok = (rawText: string): AgentResult => ({
  success: true,
  output: null,
  rawText,
  sessionId: "",
});

describe("the runner's branch discipline", () => {
  it("pushes work the turn left behind, and says so in the result", async () => {
    const result = await turn(async () => {
      // The agent edits a file and reports a finished turn without pushing.
      writeFileSync(join(ws, "fix.txt"), "the fix");
      return ok("All done — I fixed it.");
    });

    // The work is on the remote, on the session's own branch.
    expect(git(remote, "show", "fix-the-bug:fix.txt")).toBe("the fix");
    // And the person is told, because the agent's account of the turn was wrong
    // in the one way that loses code.
    expect(result.rawText).toContain("All done — I fixed it.");
    expect(result.rawText).toContain("fix-the-bug");
  });

  it("stays quiet when the turn pushed its own work", async () => {
    const result = await turn(async () => {
      writeFileSync(join(ws, "fix.txt"), "the fix");
      git(ws, "add", "fix.txt");
      git(ws, "commit", "-q", "-m", "fix it");
      git(ws, "push", "-q", "-u", "origin", "fix-the-bug");
      return ok("Fixed and pushed to fix-the-bug.");
    });

    // Nothing appended: the agent already said it, and a second voice repeating
    // it is noise.
    expect(result.rawText).toBe("Fixed and pushed to fix-the-bug.");
  });

  it("still secures the tree when the run throws", async () => {
    const result = await turn(async () => {
      writeFileSync(join(ws, "half.txt"), "half a change");
      throw new Error("the model fell over");
    });

    // The crash is the case most likely to leave an unpushed tree, so it is the
    // case this must not skip.
    expect(result.success).toBe(false);
    expect(result.error).toContain("the model fell over");
    expect(git(remote, "show", "fix-the-bug:half.txt")).toBe("half a change");
    expect(result.rawText).toContain("fix-the-bug");
  });

  it("leaves a run with no repo in its workspace alone", async () => {
    const plain = mkdtempSync(join(tmpdir(), "runner-no-repo-"));
    try {
      const runner = createRunner({
        agentDir: join(root, "agent"),
        workspace: plain,
        home: root,
        launcher: { launch: async () => ok("answered a question") },
      });
      const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest);
      for (let i = 0; i < 200 && runner.status(runId!)?.status !== "done"; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      // Most cloud runs are not coding sessions. They should not acquire a
      // paragraph about branches.
      expect(runner.status(runId!)?.result?.rawText).toBe("answered a question");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
