/**
 * The runner's branch discipline: a turn that ends in a container does not end
 * until its work is on the remote. The behaviour of `secureWorkTree` itself is
 * tested in worktree.test.ts; what matters here is the wiring — that it runs on
 * every turn including a failed one, and that what it did reaches the person
 * rather than only the container's log.
 *
 * It is also where the branch *name* is proved to travel: the runner reports
 * the branch it found in the work tree, which is what lets the conversation
 * hold the name instead of the agent remembering it (MAT-164).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { createRunner as makeRunner, withinBudget, commitIdentity } from "./runner.js";
import { serializeInput } from "./protocol.js";
import { transcriptPath } from "./transcript.js";
import type { RunRequest } from "./protocol.js";
import type { AgentInput, AgentResult } from "../agent/types.js";

// With a token, the runner asks GitHub who it belongs to before every run; keep
// a developer's ambient token from turning that into a network call here.
const ambientTokens = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
beforeAll(() => {
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
});
afterAll(() => {
  for (const [name, value] of Object.entries(ambientTokens)) {
    if (value !== undefined) process.env[name] = value;
  }
});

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

/**
 * Every runner a test built. `start` is deliberately not awaited — the real
 * `POST /run` answers immediately and the dispatcher polls — so a run can
 * still be writing into the temp home (the agent's `.env`, the trust record,
 * the exported transcript) after the test body has returned. Deleting that
 * directory out from under it is what made this suite flake with ENOTEMPTY,
 * so teardown waits for the lane to go idle before removing anything.
 */
const live: ReturnType<typeof makeRunner>[] = [];

function createRunner(config: Parameters<typeof makeRunner>[0]) {
  const runner = makeRunner(config);
  live.push(runner);
  return runner;
}

/** Wait for every runner to finish writing. Bounded: a test that deliberately
 * leaves a turn hanging should still tear down rather than hang the suite. */
async function drain(): Promise<void> {
  for (const runner of live) {
    for (let i = 0; i < 500 && runner.busy(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  live.length = 0;
}

afterEach(async () => {
  await drain();
  rmSync(root, { recursive: true, force: true });
});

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

  it("reports the branch the work is on, so the conversation can hold it", async () => {
    const result = await turn(async () => {
      writeFileSync(join(ws, "fix.txt"), "the fix");
      git(ws, "add", "fix.txt");
      git(ws, "commit", "-q", "-m", "fix it");
      git(ws, "push", "-q", "-u", "origin", "fix-the-bug");
      return ok("Fixed and pushed.");
    });

    // The name travels home as a fact read off the work tree. Without this the
    // only record of it is the transcript, i.e. the agent remembering.
    expect(result.branch).toBe("fix-the-bug");
  });

  it("reports the branch the turn switched to, not the one it started on", async () => {
    const result = await turn(async () => {
      // A turn that decides the work belongs somewhere else. The orchestrator
      // must not keep pointing the next turn at the old name.
      git(ws, "checkout", "-q", "-b", "fix-the-bug-take-2");
      writeFileSync(join(ws, "fix.txt"), "the better fix");
      return ok("Started again on a fresh branch.");
    });

    expect(result.branch).toBe("fix-the-bug-take-2");
    expect(git(remote, "show", "fix-the-bug-take-2:fix.txt")).toBe("the better fix");
  });

  it("reports the rescue branch when the work was left on the default one", async () => {
    git(ws, "checkout", "-q", "main");
    const result = await turn(async () => {
      writeFileSync(join(ws, "fix.txt"), "a fix nobody branched for");
      return ok("Done.");
    });

    // The work went to `wip/<lane>`, so that is where the next turn has to
    // recover from — reporting `main` would send it looking in the wrong place.
    expect(result.branch).toBe(`wip/${LANE}`);
  });

  it("hands the turn the branch it was launched with", async () => {
    // The other direction: the name the orchestrator persisted reaches the run,
    // which is what a container with an empty disk recovers from.
    const seen: (string | undefined)[] = [];
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        async launch(received: AgentInput) {
          seen.push(received.branch);
          return ok("recovered");
        },
      },
    });
    const runId = runner.start({
      input: serializeInput({ ...input, branch: "fix-the-bug" }),
      env: {},
    } as RunRequest);
    for (let i = 0; i < 200 && runner.status(runId!)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(seen).toEqual(["fix-the-bug"]);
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
      // paragraph about branches — nor record one, which would give the
      // conversation a branch name that was never real.
      expect(runner.status(runId!)?.result?.rawText).toBe("answered a question");
      expect(runner.status(runId!)?.result?.branch).toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});

/**
 * The control broker's wiring inside the runner (MAT-161). The queue's own
 * behaviour is control-broker.test.ts; what matters here is that a call made
 * by a tool in this container reaches the orchestrator's poll, that the answer
 * finds the tool, and that nothing is left blocked when the run ends.
 */
describe("the runner's control broker", () => {
  /** A runner whose run blocks until `release` is called. */
  function blockingRunner() {
    let release!: () => void;
    const started = new Promise<void>((r) => (release = r));
    let launched!: () => void;
    const inFlight = new Promise<void>((r) => (launched = r));
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      controlUrl: "http://127.0.0.1:8081/control",
      launcher: {
        launch: async () => {
          launched();
          await started;
          return ok("done");
        },
      },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;
    return { runner, runId, release, inFlight };
  }

  async function settled(runner: ReturnType<typeof createRunner>, runId: string) {
    for (let i = 0; i < 200 && runner.status(runId)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  it("carries a call to the poll, and the answer back to the caller", async () => {
    const { runner, runId, release, inFlight } = blockingRunner();
    await inFlight;

    const pendingCall = runner.submitControl("reply", { message: "on it" });

    // The long poll is what collects it — immediately, not on a timer.
    const status = await runner.statusAwait(runId, 5_000);
    expect(status?.status).toBe("running");
    expect(status?.pending).toHaveLength(1);
    expect(status?.pending?.[0].action).toBe("reply");
    expect(status?.pending?.[0].payload).toEqual({ message: "on it" });

    runner.settleControl([
      { callId: status!.pending![0].callId, status: 200, body: { success: true } },
    ]);
    await expect(pendingCall).resolves.toMatchObject({ status: 200 });

    release();
    await settled(runner, runId);
  });

  it("refuses a call when no run is in flight", async () => {
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: { launch: async () => ok("done") },
    });
    // Nothing has been started, so there is no run identity to authorize
    // against — and the orchestrator would have nothing to scope it to.
    const result = await runner.submitControl("reply", { message: "hello?" });
    expect(result.status).toBe(409);
  });

  it("answers a parked poll as soon as the run finishes", async () => {
    // Without waking the poll on completion, every cloud turn ends with up to
    // a full hold of dead air.
    const { runner, runId, release, inFlight } = blockingRunner();
    await inFlight;

    const parked = runner.statusAwait(runId, 30_000);
    release();
    const status = await parked;
    expect(status?.status).toBe("done");
  });

  it("fails a call the run ended without answering", async () => {
    const { runner, runId, release, inFlight } = blockingRunner();
    await inFlight;
    const abandoned = runner.submitControl("reply", { message: "never answered" });
    release();
    await settled(runner, runId);

    const result = await abandoned;
    expect(result.status).toBe(503);
    expect((result.body as { error: string }).error).toContain("not performed");
  });

  it("tells the run where to post control calls", async () => {
    // The tools read CADDIE_CONTROL_URL; without it they post to a portal that
    // is not reachable from a container.
    delete process.env.CADDIE_CONTROL_URL;
    const { runner, runId, release, inFlight } = blockingRunner();
    await inFlight;
    expect(process.env.CADDIE_CONTROL_URL).toBe("http://127.0.0.1:8081/control");
    release();
    await settled(runner, runId);
    delete process.env.CADDIE_CONTROL_URL;
  });
});

/**
 * Inbound attachments. A message's files were downloaded on the orchestrator
 * and the prompt names them by their path *there*; this container has no such
 * path, so the bytes travel with the run and the prompt is repointed at the
 * copy here. Without it, the one thing a person attached is the one thing the
 * run can't see. See ./attachments.ts.
 */
describe("the runner's handling of this turn's attachments", () => {
  /** Run one turn with these attachments, and return the input the launcher got. */
  async function turnWith(attachments: RunRequest["attachments"]): Promise<AgentInput> {
    let launched: AgentInput | undefined;
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async (received: AgentInput) => {
          launched = received;
          return ok("done");
        },
      },
    });
    const runId = runner.start({
      input: serializeInput({
        ...input,
        prompt:
          "Attached image: shot.png — saved to /home/d/.caddie/runs/a/shot.png " +
          "(read this file to view the image)",
        attachments: [
          {
            fileName: "shot.png",
            mimeType: "image/png",
            path: "/home/d/.caddie/runs/a/shot.png",
          },
        ],
      }),
      env: {},
      attachments,
    });
    for (let i = 0; i < 200 && runner.status(runId!)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runner.status(runId!)?.status).toBe("done");
    return launched!;
  }

  it("writes the file and points the prompt at it", async () => {
    const launched = await turnWith([
      {
        fileName: "shot.png",
        mimeType: "image/png",
        hostPath: "/home/d/.caddie/runs/a/shot.png",
        relPath: "runs/a/shot.png",
        content: Buffer.from("png-bytes").toString("base64"),
      },
    ]);

    const local = join(ws, "runs/a/shot.png");
    expect(readFileSync(local, "utf-8")).toBe("png-bytes");
    expect(launched.prompt).toContain(`saved to ${local}`);
    // The orchestrator's path is gone from the prompt: leaving it is what makes
    // a run report an attachment it "couldn't open".
    expect(launched.prompt).not.toContain("/home/d/.caddie");
    // And the record travels with the same answer as the prose.
    expect(launched.attachments?.[0].path).toBe(local);
  });

  it("tells the run when a file could not travel, instead of leaving a dead path", async () => {
    const launched = await turnWith([
      {
        fileName: "huge.mp4",
        mimeType: "video/mp4",
        hostPath: "/home/d/.caddie/runs/a/huge.mp4",
        relPath: "runs/a/huge.mp4",
        unavailable: "it is 40.0 MB, over the 10.0 MB limit",
      },
    ]);

    expect(launched.prompt).toContain("huge.mp4: it is 40.0 MB");
    expect(launched.prompt).toContain("do not exist here");
  });

  it("leaves a turn with no attachments untouched", async () => {
    const launched = await turnWith(undefined);
    expect(launched.prompt).toContain("/home/d/.caddie/runs/a/shot.png");
  });
});

/**
 * Steering a run in flight (MAT-177).
 *
 * The bug: a message for a conversation whose lane was mid-turn was refused
 * with a 409 and then *dropped* — the run was marked failed and nothing
 * reached the channel. The fix is not to allow a second run (two runs in one
 * clone corrupt each other, and that invariant is untouched) but to give the
 * message somewhere to go: the engine process the run is already using.
 *
 * So what these prove is the pair of answers the dispatcher needs. Either the
 * message was injected into the turn in flight, or it was refused *with a
 * reason* — because a refusal is what triggers the orchestrator's floor, and a
 * refusal that looked like success would reinstate the dropped message.
 */
describe("steering the turn in flight", () => {
  async function settled(runner: ReturnType<typeof createRunner>, runId: string) {
    for (let i = 0; i < 200 && runner.status(runId)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  interface Steerable {
    runner: ReturnType<typeof createRunner>;
    runId: string;
    /** Every prompt the session was sent, in order. */
    sent: string[];
    /** Let the turn finish. */
    finish: () => void;
    /** Resolves once the first message is in the session. */
    turnStarted: Promise<void>;
    closed: () => boolean;
  }

  /**
   * A runner whose launcher holds a (fake) live session open, the way the real
   * one does through `launchSession`. The session's own semantics are the
   * launcher's and are tested in launcher/claude-code-session; what is under
   * test here is the runner's gate in front of them.
   */
  function steerableRunner(opts: { openSession?: boolean } = {}): Steerable {
    const sent: string[] = [];
    let finish!: () => void;
    const turnDone = new Promise<AgentResult>((r) => (finish = () => r(ok("done"))));
    let started!: () => void;
    const turnStarted = new Promise<void>((r) => (started = r));
    let busy = false;
    let closed = false;

    const session = {
      sessionId: "sess-1",
      get busy() {
        return busy;
      },
      get closed() {
        return closed;
      },
      async send(prompt: string) {
        sent.push(prompt);
        if (busy) return { steered: true, result: await turnDone };
        busy = true;
        started();
        const result = await turnDone;
        busy = false;
        return { steered: false, result };
      },
      async close() {
        closed = true;
      },
    };

    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async () => {
          started();
          return turnDone;
        },
        launchSession: async () => {
          if (opts.openSession === false) throw new Error("no streaming input");
          return session as never;
        },
      },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;
    return { runner, runId, sent, finish, turnStarted, closed: () => closed };
  }

  it("names the run holding the lane, so a 409 is not a dead end", async () => {
    const { runner, runId, turnStarted, finish } = steerableRunner();
    await turnStarted;

    // This is what the 409 body carries. Without it the dispatcher knows only
    // "busy" and has nowhere to send the message.
    expect(runner.busyRunId()).toBe(runId);
    // And a second `start` is still refused: one run at a time stands.
    expect(runner.start({ input: serializeInput(input), env: {} } as RunRequest)).toBeNull();

    finish();
    await settled(runner, runId);
    expect(runner.busyRunId()).toBeNull();
  });

  it("injects a message into the turn already running", async () => {
    const { runner, runId, sent, turnStarted, finish } = steerableRunner();
    await turnStarted;

    const outcome = await runner.steer(runId, "actually, use the other branch");
    expect(outcome).toEqual({ steered: true, runId });
    // The message is in the same session as the turn's own prompt — one
    // conversation, one process, two messages.
    expect(sent).toEqual(["fix the bug", "actually, use the other branch"]);

    finish();
    await settled(runner, runId);
    // One run, one result. A steer adds no second result to collect.
    expect(runner.status(runId)?.result?.rawText).toContain("done");
  });

  it("writes a steer's attachments here and repoints the injected text at them", async () => {
    const { runner, runId, sent, turnStarted, finish } = steerableRunner();
    await turnStarted;

    // The path a mid-turn Slack message carries: a file on the orchestrator's
    // disk, which this container has never been able to open. Without the
    // bytes travelling with the steer, the agent is handed a path to nothing.
    const hostPath = "/home/op/.caddie/runs/2026-12/8/artifacts/slack-C1/shot.png";
    const outcome = await runner.steer(
      runId,
      `look at this\n[attachment:shot.png] — saved to ${hostPath}`,
      [
        {
          fileName: "shot.png",
          mimeType: "image/png",
          hostPath,
          relPath: "runs/attachments/shot.png",
          content: Buffer.from("png-bytes").toString("base64"),
        },
      ]
    );
    expect(outcome).toEqual({ steered: true, runId });

    const local = join(ws, "runs/attachments/shot.png");
    expect(readFileSync(local, "utf-8")).toBe("png-bytes");
    const injected = sent[1];
    expect(injected).toContain(local);
    expect(injected).not.toContain(hostPath);

    finish();
    await settled(runner, runId);
  });

  it("tells a steer which of its files didn't travel, instead of leaving a dead path", async () => {
    const { runner, runId, sent, turnStarted, finish } = steerableRunner();
    await turnStarted;

    await runner.steer(runId, "and this one too", [
      {
        fileName: "huge.mov",
        mimeType: "video/quicktime",
        hostPath: "/home/op/.caddie/runs/huge.mov",
        relPath: "runs/attachments/huge.mov",
        unavailable: "it is 40.0 MB, over the 10.0 MB limit",
      },
    ]);

    expect(sent[1]).toContain("huge.mov");
    expect(sent[1]).toContain("over the 10.0 MB limit");

    finish();
    await settled(runner, runId);
  });

  it("refuses with a reason once the run has finished", async () => {
    const { runner, runId, finish, turnStarted } = steerableRunner();
    await turnStarted;
    finish();
    await settled(runner, runId);

    const outcome = await runner.steer(runId, "one more thing");
    expect(outcome.steered).toBe(false);
    if (!outcome.steered) expect(outcome.reason).toMatch(/already finished/);
  });

  it("refuses a run it never had", async () => {
    const { runner, finish } = steerableRunner();
    const outcome = await runner.steer("not-a-run", "hello?");
    expect(outcome.steered).toBe(false);
    if (!outcome.steered) expect(outcome.reason).toMatch(/no run by that id/);
    finish();
  });

  it("leaves the process up when the turn ends, and nothing steerable in it", async () => {
    const { runner, runId, turnStarted, finish, closed } = steerableRunner();
    await turnStarted;
    expect(closed()).toBe(false);
    finish();
    await settled(runner, runId);

    // The process outlives the turn now (MAT-180) — but its steerability does
    // not, which is the invariant that actually matters here. A message
    // arriving after the turn ended must become the lane's next *run*, not an
    // injection into an idle process whose result nobody is collecting.
    expect(closed()).toBe(false);
    const outcome = await runner.steer(runId, "one more thing");
    expect(outcome.steered).toBe(false);
    if (!outcome.steered) expect(outcome.reason).toMatch(/already finished/);
  });

  it("still runs the turn one-shot when no session can be opened, and says it can't be steered", async () => {
    const { runner, runId, turnStarted, finish } = steerableRunner({ openSession: false });
    await turnStarted;

    // The turn is running — the fallback is not a failure.
    expect(runner.busyRunId()).toBe(runId);
    const outcome = await runner.steer(runId, "mid-turn correction");
    expect(outcome.steered).toBe(false);
    // And the reason has to be honest about why, because the orchestrator
    // reports it to the person whose message is being held instead.
    if (!outcome.steered) expect(outcome.reason).toMatch(/one-shot/);

    finish();
    await settled(runner, runId);
    expect(runner.status(runId)?.result?.success).toBe(true);
  });
});

/**
 * The session the container holds *between* turns (MAT-180).
 *
 * The container is awake for thirty idle minutes, not for one turn, so a second
 * turn that lands on this instance should continue the conversation in the
 * engine process that already holds it: no restart, no system prompt re-sent,
 * no transcript written out and read back in to tell the process what it never
 * forgot.
 *
 * What is under test is the gate in front of that reuse, because every way of
 * getting it wrong is worse than not having it. Reusing a process for a turn
 * that arrived with the thread rendered as text replays the conversation at
 * itself; reusing it across a trust tier runs a stranger's message in a process
 * holding another tier's secrets; restoring a transcript over a live engine's
 * own file corrupts the very thing being preserved.
 */
describe("the session the container holds between turns", () => {
  interface Opened {
    /** The session id the engine reports — the one it was asked to resume, or a new one. */
    sessionId: string;
    /** What `launchSession` was asked to resume, if anything. */
    resumed?: string;
    /** The idle bound it was opened with. */
    idleTimeoutMs?: number;
    /** Every prompt sent into this process, in order. */
    sent: string[];
    closed: boolean;
  }

  /**
   * A runner whose launcher opens a fake session per `launchSession` and
   * records it. Turns complete immediately: what these tests are about is
   * which process a turn lands in, not what happens inside one.
   */
  function heldRunner(opts: { exitOnOpen?: boolean } = {}) {
    const opened: Opened[] = [];
    const oneShot: AgentInput[] = [];
    let counter = 0;

    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async (input: AgentInput) => {
          oneShot.push(input);
          return { ...ok("one-shot"), sessionId: input.sessionId ?? "" };
        },
        launchSession: async (input, sessionOpts) => {
          const rec: Opened = {
            sessionId: input.sessionId ?? `sess-${++counter}`,
            resumed: input.sessionId,
            idleTimeoutMs: sessionOpts?.idleTimeoutMs,
            sent: [],
            closed: Boolean(opts.exitOnOpen),
          };
          opened.push(rec);
          return {
            get sessionId() {
              return rec.sessionId;
            },
            busy: false,
            get closed() {
              return rec.closed;
            },
            async send(prompt: string) {
              rec.sent.push(prompt);
              return {
                steered: false,
                result: { ...ok("done"), sessionId: rec.sessionId },
              };
            },
            async close() {
              rec.closed = true;
            },
          } as never;
        },
      },
    });
    return { runner, opened, oneShot };
  }

  /** One turn, start to finish, as the dispatcher would drive it. */
  async function runTurn(
    runner: ReturnType<typeof createRunner>,
    request: Partial<RunRequest> & { input: AgentInput }
  ) {
    const runId = runner.start({
      env: {},
      ...request,
      input: serializeInput(request.input),
    } as RunRequest)!;
    expect(runId).toBeTruthy();
    for (let i = 0; i < 300 && runner.status(runId)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const status = runner.status(runId);
    expect(status?.status).toBe("done");
    return status!;
  }

  const transcriptFor = (sessionId: string) => ({
    sessionId,
    jsonl: JSON.stringify({ type: "user", cwd: "/home/op/.caddie", sessionId }),
  });

  it("continues the conversation in the process it already has", async () => {
    const { runner, opened } = heldRunner();

    const first = await runTurn(runner, { input });
    expect(first.result?.sessionId).toBe("sess-1");
    expect(opened).toHaveLength(1);
    // Opened to outlive the turn, not for the length of it: the old
    // `idleTimeoutMs: 0` was what made the process per-run. The figure tracks
    // the container's own `sleepAfter` (containers/worker/src/index.ts).
    expect(opened[0].idleTimeoutMs).toBe(15 * 60 * 1000);

    // The next turn, as the orchestrator sends it once it has a session id to
    // continue: the new message only, because the engine holds the thread.
    await runTurn(runner, {
      input: { ...input, prompt: "and now the tests", sessionId: "sess-1" },
      transcript: transcriptFor("sess-1"),
    });

    // No second process, and both messages went into the one conversation.
    expect(opened).toHaveLength(1);
    expect(opened[0].closed).toBe(false);
    expect(opened[0].sent).toEqual(["fix the bug", "and now the tests"]);
  });

  it("does not restore the transcript over the session it is holding", async () => {
    const { runner, opened } = heldRunner();
    await runTurn(runner, { input });

    await runTurn(runner, {
      input: { ...input, prompt: "next", sessionId: "sess-1" },
      transcript: transcriptFor("sess-1"),
    });

    // The engine has been appending to this file all along. Writing the
    // orchestrator's copy over it would roll the conversation back to whatever
    // the *previous* turn exported, losing this one — so the restore must not
    // happen when the process is still here.
    expect(existsSync(transcriptPath("sess-1", { workspace: ws, home: root }))).toBe(false);
    expect(opened).toHaveLength(1);
  });

  it("restores and resumes when the turn continues some other session", async () => {
    const { runner, opened } = heldRunner();
    await runTurn(runner, { input });

    // A turn for a conversation this instance has not been holding: the held
    // process is not its transcript, so it is closed and the travelling one is
    // written to disk for `--resume` to read.
    await runTurn(runner, {
      input: { ...input, prompt: "different thread", sessionId: "sess-elsewhere" },
      transcript: transcriptFor("sess-elsewhere"),
    });

    expect(opened[0].closed).toBe(true);
    expect(opened).toHaveLength(2);
    expect(opened[1].resumed).toBe("sess-elsewhere");
    expect(
      readFileSync(transcriptPath("sess-elsewhere", { workspace: ws, home: root }), "utf-8")
    ).toContain("sess-elsewhere");
  });

  it("starts a fresh process for a turn that brought the thread as text", async () => {
    const { runner, opened } = heldRunner();
    await runTurn(runner, { input });

    // No session id means the orchestrator decided this turn is cold — its
    // transcript was missing, or the key didn't match — so the prompt has the
    // whole thread rendered into it. Feeding that to the process that lived
    // through the thread would replay it at itself, which is the one outcome
    // worse than no reuse at all. The prompt and the process are one decision,
    // and `sessionId` is where it is recorded.
    await runTurn(runner, { input: { ...input, prompt: "the thread, rendered" } });

    expect(opened[0].closed).toBe(true);
    expect(opened).toHaveLength(2);
    expect(opened[1].resumed).toBeUndefined();
    expect(opened[1].sent).toEqual(["the thread, rendered"]);
  });

  it("will not run a differently-keyed turn in the process it is holding", async () => {
    const { runner, opened } = heldRunner();
    await runTurn(runner, { input });

    // Same conversation id, a guest's message. The capabilities, secrets and
    // permission policy of the held process were chosen from the team tier when
    // it started and cannot be changed now, so this message does not execute in
    // it — the same boundary `SessionKey` draws on the orchestrator. (Whether
    // the session *id* may cross a tier at all is the orchestrator's own,
    // stricter guard: portal/lib/session-resume.ts refuses to hand it over.)
    await runTurn(runner, {
      input: {
        ...input,
        prompt: "hello?",
        sessionId: "sess-1",
        identity: { trustTier: "guest", senderIdentity: "stranger", originChannel: "slack" },
      },
      transcript: transcriptFor("sess-1"),
    });

    expect(opened[0].closed).toBe(true);
    expect(opened).toHaveLength(2);
    expect(opened[1].sent).toEqual(["hello?"]);
  });

  it("will not run another lane's turn in it either", async () => {
    const { runner, opened } = heldRunner();
    await runTurn(runner, { input });

    await runTurn(runner, {
      input: { ...input, prompt: "wrong lane", lane: "conv-99", sessionId: "sess-1" },
      transcript: transcriptFor("sess-1"),
    });

    expect(opened[0].closed).toBe(true);
    expect(opened).toHaveLength(2);
  });

  it("falls back to one-shot when the engine exits as it is opened", async () => {
    const { runner, opened, oneShot } = heldRunner({ exitOnOpen: true });

    const status = await runTurn(runner, {
      input: { ...input, sessionId: "sess-prior" },
      transcript: transcriptFor("sess-prior"),
    });

    // The turn still runs, and it still continues the conversation: the
    // transcript was restored before the open, so `--resume` inside `launch`
    // finds it on this container's own disk.
    expect(opened).toHaveLength(1);
    expect(oneShot).toHaveLength(1);
    expect(oneShot[0].sessionId).toBe("sess-prior");
    expect(status.result?.rawText).toContain("one-shot");
  });
});

/**
 * The trust gate. Claude Code discards a project's own `.claude/settings.json`
 * until the directory has been trusted, and the only two ways to trust one —
 * answer an interactive dialog, or have a record in `~/.claude.json` — are both
 * unavailable in a container: nobody is at a terminal, and the home directory
 * dies with the instance. So the runner records it, every run. See
 * ./workspace-trust.ts for why that is the right answer rather than a
 * loosening.
 */
describe("the runner's workspace trust", () => {
  it("trusts the workspace before the turn starts", async () => {
    let trustedAtLaunch: boolean | undefined;
    await turn(async () => {
      const config = JSON.parse(readFileSync(join(root, ".claude.json"), "utf-8"));
      trustedAtLaunch = config.projects?.[ws]?.hasTrustDialogAccepted;
      return ok("done");
    });

    // Before, not after: the CLI reads trust at startup, so a record written
    // once the turn is already running is a record written too late.
    expect(trustedAtLaunch).toBe(true);
  });

  it("runs the turn anyway when the trust record cannot be written", async () => {
    // A container whose home is unwritable gets a degraded run — the repo's own
    // settings are ignored — not no run at all.
    mkdirSync(join(root, ".claude.json"), { recursive: true });

    const result = await turn(async () => ok("done"));

    expect(result.success).toBe(true);
    expect(result.rawText).toContain("done");
  });
});

/**
 * Not finishing a turn with background work still pending.
 *
 * The bug: a cloud turn ended with "waiting on the matilda suite and the
 * convention review — I'll report both results, act on any findings, and open
 * the PR". A cloud turn is one shot, so nothing ever re-invoked the model: the
 * results were never read, the findings never acted on, the PR never opened,
 * and the session sat silent until a human typed into its channel. The work
 * survived on a branch, which is exactly what made it hard to notice.
 *
 * The fix is a continuation turn in the session the runner is *already* holding
 * open for steering, so what these prove is the loop's shape: it fires when
 * work was stranded, it stays out of the way when it wasn't, and when it runs
 * out of continuations or clock it says so in the answer rather than giving up
 * quietly — which would recreate the same silent stall one level up.
 *
 * The detection itself is background-work.test.ts, against real transcript
 * shapes.
 */
describe("finishing the background work a turn walked away from", () => {
  const SESSION = "sess-bg";

  /** A transcript in which a background suite was launched and never read. */
  function strandedTranscript(): string {
    return [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_1",
              name: "Bash",
              input: {
                command: "pnpm test --filter matilda",
                run_in_background: true,
              },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_1",
              content: "Command running in background with ID: suite-1.",
            },
          ],
        },
        toolUseResult: { backgroundTaskId: "suite-1", backgroundOutputPath: "/tmp/suite-1.out" },
      }),
    ].join("\n");
  }

  /** A transcript with nothing outstanding. */
  function collectedTranscript(): string {
    return `${strandedTranscript()}\n${JSON.stringify({
      type: "attachment",
      attachment: {
        type: "queued_command",
        prompt: "<task-notification>\n<task-id>suite-1</task-id>\n<status>completed</status>\n</task-notification>",
      },
    })}`;
  }

  interface Continuing {
    runner: ReturnType<typeof createRunner>;
    runId: string;
    /** Every message the session was sent, in order. */
    sent: string[];
    result: () => AgentResult | undefined;
    done: () => Promise<void>;
  }

  /**
   * A runner whose session writes a chosen transcript to disk on each send —
   * which is how the real engine makes the turn's background work visible, and
   * the only input the loop has.
   */
  function continuing(opts: {
    /** What is on disk after the nth send. The last entry repeats. */
    after: string[];
    /** What is on disk before the turn starts: the session's earlier turns. */
    before?: string;
    runTimeoutMs?: number;
  }): Continuing {
    const sent: string[] = [];
    const path = transcriptPath(SESSION, { workspace: ws, home: root });
    if (opts.before !== undefined) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, opts.before);
    }

    const session = {
      sessionId: SESSION,
      busy: false,
      closed: false,
      async send(message: string) {
        const nth = sent.length;
        sent.push(message);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, opts.after[Math.min(nth, opts.after.length - 1)]);
        return {
          steered: false,
          result: {
            success: true,
            output: null,
            rawText: nth === 0 ? "Waiting on the matilda suite." : `Collected it (turn ${nth}).`,
            sessionId: SESSION,
          } satisfies AgentResult,
        };
      },
      async close() {},
    };

    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      ...(opts.runTimeoutMs !== undefined ? { runTimeoutMs: opts.runTimeoutMs } : {}),
      launcher: {
        launch: async () => ok("one-shot"),
        launchSession: async () => session as never,
      },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;

    return {
      runner,
      runId,
      sent,
      result: () => runner.status(runId)?.result,
      done: async () => {
        for (let i = 0; i < 400 && runner.status(runId)?.status !== "done"; i++) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(runner.status(runId)?.status).toBe("done");
      },
    };
  }

  it("sends a continuation turn when the turn stranded its background work", async () => {
    const run = continuing({ after: [strandedTranscript(), collectedTranscript()] });
    await run.done();

    // Two messages in one session: the turn's own prompt, then the nudge. Not a
    // second run — the point of using the session already held open.
    expect(run.sent).toHaveLength(2);
    expect(run.sent[1]).toContain("background work that nobody collected");
    expect(run.sent[1]).toContain("suite-1");
    expect(run.sent[1]).toContain("pnpm test --filter matilda");

    // The continuation's account replaces the promise it falsified, so what
    // reaches the person is the report rather than "waiting on the suite".
    expect(run.result()?.rawText).toContain("Collected it (turn 1).");
    expect(run.result()?.rawText).not.toContain("Waiting on the matilda suite");
    // And nothing is appended: the loop did its job, so there is nothing to
    // correct the agent about.
    expect(run.result()?.rawText).not.toContain("⚠️");
  });

  it("leaves a turn that collected its own work alone", async () => {
    const run = continuing({ after: [collectedTranscript()] });
    await run.done();

    // One message. A turn that read its suite must not be made to pay for a
    // second model turn — every false positive is billed to the run.
    expect(run.sent).toHaveLength(1);
    expect(run.result()?.rawText).toBe("Waiting on the matilda suite.");
  });

  it("leaves a turn with no background work at all alone", async () => {
    const run = continuing({ after: ["{}"] });
    await run.done();

    expect(run.sent).toHaveLength(1);
    expect(run.result()?.rawText).toBe("Waiting on the matilda suite.");
  });

  it("stops at the cap and says so in the answer", async () => {
    // A turn that strands the work again however often it is asked.
    const run = continuing({ after: [strandedTranscript()] });
    await run.done();

    // The prompt plus a bounded number of nudges, not an unbounded loop.
    expect(run.sent).toHaveLength(3);

    // The person is told the agent's account is incomplete. Giving up silently
    // here is the original bug with an extra step.
    const text = run.result()?.rawText ?? "";
    expect(text).toContain("⚠️");
    expect(text).toContain("background work nobody collected");
    expect(text).toContain("pnpm test --filter matilda");
    expect(text).toContain("still didn't");
  });

  /**
   * MAT-186: a foreground `Agent` whose result was only a pointer to its
   * `SubagentHandback`, with the report arriving as an `<agent-message>`.
   */
  function handedBackTranscript(): string {
    return [
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: "toolu_r",
              name: "Agent",
              input: { description: "Convention review", run_in_background: false },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "toolu_r",
              content:
                "The report was delivered to you as a message from a1b2c3 " +
                "(its SubagentHandback call).",
            },
          ],
        },
        toolUseResult: { status: "completed", agentId: "a1b2c3", handback: "send" },
      }),
      JSON.stringify({
        type: "attachment",
        attachment: {
          type: "queued_command",
          prompt: '<agent-message from="a1b2c3">\n  Two findings.\n</agent-message>',
          origin: { kind: "peer", senderTaskId: "a1b2c3", handback: true },
        },
      }),
    ].join("\n");
  }

  /** A nudge the runner already sent in this session, as the engine records it. */
  function sentNudge(): string {
    return JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content:
          "Your turn ended with background work that nobody collected:\n\n" +
          "- Bash (id `suite-1`): pnpm test --filter matilda",
      },
    });
  }

  it("does not nudge over a subagent whose report came back as a hand-back", async () => {
    const run = continuing({ after: [handedBackTranscript()] });
    await run.done();

    expect(run.sent).toHaveLength(1);
    expect(run.result()?.rawText).not.toContain("⚠️");
  });

  it("never sends a third nudge for the same work, even from a fresh count", async () => {
    // Two nudges are already in the session's transcript — sent before a
    // container restart, say, so this run's own counter starts at zero.
    const run = continuing({
      after: [`${strandedTranscript()}\n${sentNudge()}\n${sentNudge()}`],
    });
    await run.done();

    expect(run.sent).toHaveLength(1);
    const text = run.result()?.rawText ?? "";
    expect(text).toContain("⚠️");
    expect(text).toContain("still didn't");
  });

  it("drops work the engine says no longer exists", async () => {
    const gone = [
      strandedTranscript(),
      JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "toolu_s", name: "TaskStop", input: { task_id: "suite-1" } }],
        },
      }),
      JSON.stringify({
        type: "user",
        message: {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_s", content: "No task found with ID: suite-1" },
          ],
        },
      }),
    ].join("\n");
    const run = continuing({ after: [gone] });
    await run.done();

    expect(run.sent).toHaveLength(1);
    expect(run.result()?.rawText).not.toContain("⚠️");
  });

  it("does not carry an earlier turn's stranded work into a new message's turn", async () => {
    // The previous turn stranded the suite and was nudged and noted then. The
    // person has since asked something else; that answer is not the place to
    // ask about the suite again.
    const earlier = strandedTranscript();
    const run = continuing({
      before: earlier,
      after: [
        `${earlier}\n${JSON.stringify({
          type: "user",
          message: { role: "user", content: "Unrelated question" },
        })}`,
      ],
    });
    await run.done();

    expect(run.sent).toHaveLength(1);
    expect(run.result()?.rawText).not.toContain("⚠️");
  });

  it("stops when the run is out of wall-clock budget, and says so", async () => {
    // No budget left for a nudge turn: the run's ceiling is the hard stop, and
    // this loop never extends it.
    const run = continuing({ after: [strandedTranscript()], runTimeoutMs: 0 });
    await run.done();

    expect(run.sent).toHaveLength(1);
    const text = run.result()?.rawText ?? "";
    expect(text).toContain("⚠️");
    expect(text).toContain("wall-clock budget");
    expect(text).toContain("pnpm test --filter matilda");
  });

  it("does not keep a process whose continuation turn it abandoned", async () => {
    // The meeting point of this with MAT-180: the process is now held open
    // *between* turns, so abandoning a continuation at the run's ceiling would
    // otherwise leave a `busy` session held for the lane. A `send()` into a
    // busy session steers the turn in flight, so the next turn's message would
    // be absorbed into a turn nobody is reading and lost — MAT-177, silently.
    // The only safe thing to hold is nothing.
    const path = transcriptPath(SESSION, { workspace: ws, home: root });
    let closed = 0;
    const sent: string[] = [];
    const session = {
      sessionId: SESSION,
      busy: false,
      closed: false,
      async send(message: string) {
        const nth = sent.length;
        sent.push(message);
        mkdirSync(join(path, ".."), { recursive: true });
        writeFileSync(path, strandedTranscript());
        // The nudge turn never comes back: the engine is still running it when
        // the run's ceiling arrives.
        if (nth > 0) return new Promise<never>(() => {});
        return {
          steered: false,
          result: {
            success: true,
            output: null,
            rawText: "Waiting on the matilda suite.",
            sessionId: SESSION,
          } satisfies AgentResult,
        };
      },
      async close() {
        closed++;
        session.closed = true;
      },
    };

    const runner = makeRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      // A floor low enough that one continuation is started, and a ceiling it
      // cannot finish inside. Production uses the real minute.
      continuationFloorMs: 20,
      runTimeoutMs: 300,
      launcher: {
        launch: async () => ok("one-shot"),
        launchSession: async () => session as never,
      },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;
    for (let i = 0; i < 400 && runner.status(runId)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(runner.status(runId)?.status).toBe("done");
    // It did try, once, and then gave the budget back rather than hanging on.
    expect(sent).toHaveLength(2);
    // And let go of the process, because it no longer knows where its turn is.
    expect(closed).toBe(1);
    const text = runner.status(runId)?.result?.rawText ?? "";
    expect(text).toContain("\u26a0\ufe0f");
    expect(text).toContain("pnpm test --filter matilda");
  });

  it("reports stranded work it had no session to continue in", async () => {
    // The one-shot fallback: the engine process is gone, so there is nothing to
    // resume into — but the turn can still have promised something.
    const path = transcriptPath(SESSION, { workspace: ws, home: root });
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async () => {
          mkdirSync(join(path, ".."), { recursive: true });
          writeFileSync(path, strandedTranscript());
          return { ...ok("Waiting on the suite."), sessionId: SESSION };
        },
        launchSession: async () => {
          throw new Error("no streaming input");
        },
      },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;
    for (let i = 0; i < 400 && runner.status(runId)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const text = runner.status(runId)?.result?.rawText ?? "";
    expect(text).toContain("⚠️");
    expect(text).toContain("one-shot");
  });
});

/**
 * The bound on a continuation turn. The run's wall-clock ceiling is the hard
 * stop, so a nudge turn the loop asked for must not be able to hold the run
 * open past it.
 */
describe("withinBudget", () => {
  it("returns the work when it finishes in time", async () => {
    await expect(withinBudget(Promise.resolve("done"), 1_000)).resolves.toBe("done");
  });

  it("gives up when the budget runs out", async () => {
    const never = new Promise<string>(() => {});
    await expect(withinBudget(never, 10)).resolves.toBeNull();
  });

  it("treats a failed turn as nothing to fold in, rather than throwing", async () => {
    // The loop's caller has a result already; a continuation that threw must
    // not take the whole run's result down with it.
    await expect(withinBudget(Promise.reject(new Error("boom")), 1_000)).resolves.toBeNull();
  });
});

/**
 * MAT-181: what a run that never finishes leaves behind.
 *
 * An instance that goes away mid-run takes its run table with it, so the
 * orchestrator's next poll 404s and the turn has no result to carry a
 * transcript home on. The engine has nonetheless been writing the conversation
 * to disk the whole time, and `snapshot()` is what hands that over while the
 * turn is still running.
 */
describe("the transcript of a turn still in flight", () => {
  /**
   * A runner holding a turn open: `launch` does not resolve until the test
   * releases it, which is the state a lost run is in.
   */
  function hangingTurn(onRunning: () => void) {
    let release: (result: AgentResult) => void = () => {};
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async () =>
          new Promise<AgentResult>((resolve) => {
            release = resolve;
            onRunning();
          }),
      },
    });
    return { runner, release: (result: AgentResult) => release(result) };
  }

  it("hands over the conversation as it stands, mid-run", async () => {
    let started = () => {};
    const running = new Promise<void>((r) => (started = r));
    const { runner, release } = hangingTurn(() => started());

    const runId = runner.start({
      input: serializeInput({ ...input, sessionId: "sess-live" }),
      env: {},
    } as RunRequest);
    await running;

    // The engine writes the conversation to this container's disk as it goes.
    mkdirSync(join(root, ".claude", "projects", ws.replace(/[^a-zA-Z0-9]/g, "-")), {
      recursive: true,
    });
    writeFileSync(
      transcriptPath("sess-live", { workspace: ws, home: root }),
      `${JSON.stringify({
        type: "assistant",
        cwd: ws,
        message: { role: "assistant", content: [{ type: "text", text: "Half way." }] },
      })}\n`
    );

    const snapshot = await runner.snapshot(runId!);
    expect(snapshot?.sessionId).toBe("sess-live");
    expect(snapshot?.jsonl).toContain("Half way.");

    release(ok("finished"));
    await drain();
  });

  it("has nothing to hand over for a run it never had", async () => {
    let started = () => {};
    const running = new Promise<void>((r) => (started = r));
    const { runner, release } = hangingTurn(() => started());
    runner.start({ input: serializeInput(input), env: {} } as RunRequest);
    await running;

    expect(await runner.snapshot("no-such-run")).toBeNull();

    release(ok("finished"));
    await drain();
  });

  it("has nothing to hand over once the run is done", async () => {
    // A finished run's status carries the real transcript; a second,
    // mid-run-shaped copy of it would just be a way to disagree with it.
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: { launch: async () => ok("done") },
    });
    const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest);
    for (let i = 0; i < 200 && runner.status(runId!)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(await runner.snapshot(runId!)).toBeNull();
  });
});

describe("commitIdentity", () => {
  it("uses the account's display name and its id-prefixed noreply address", () => {
    expect(commitIdentity({ login: "octo", id: 42, name: "Octo Cat" })).toEqual({
      name: "Octo Cat",
      email: "42+octo@users.noreply.github.com",
    });
  });

  it("falls back to the login when the account has no display name", () => {
    expect(commitIdentity({ login: "octo", id: 42, name: null }).name).toBe("octo");
    expect(commitIdentity({ login: "octo", id: 42, name: "  " }).name).toBe("octo");
  });
});

/**
 * The lane's disk cache, as the runner drives it (MAT-194). What save and
 * restore do is lane-state.test.ts; what matters here is *when*: a restore
 * only on a cold container's first run, into an empty workspace, for a session
 * with a branch; a save after every finished turn, never before its result is
 * reported; and no run starting underneath a save still in flight.
 */
describe("the runner's lane state", () => {
  function hooks() {
    const calls: string[] = [];
    return {
      calls,
      laneState: {
        async save() {
          calls.push("save");
          return { saved: true as const, bytes: 1, archiveMs: 0, uploadMs: 0 };
        },
        async restore(branch: string) {
          calls.push(`restore ${branch}`);
          return { restored: false as const, reason: "test" };
        },
      },
    };
  }

  async function runOnce(runner: ReturnType<typeof makeRunner>, branch?: string) {
    const runId = runner.start({ input: serializeInput({ ...input, branch }), env: {} } as RunRequest);
    expect(runId).toBeTruthy();
    for (let i = 0; i < 300 && runner.status(runId!)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runner.status(runId!)?.status).toBe("done");
    // Let the save that follows the result begin.
    await new Promise((r) => setTimeout(r, 20));
  }

  it("restores on a cold start into an empty workspace, once, and saves after every turn", async () => {
    const empty = mkdtempSync(join(tmpdir(), "runner-cold-"));
    try {
      const { calls, laneState } = hooks();
      const runner = createRunner({
        agentDir: join(root, "agent"),
        workspace: empty,
        home: root,
        launcher: {
          launch: async () => {
            calls.push("launch");
            return ok("done");
          },
        },
        laneState,
      });
      await runOnce(runner, "fix-the-bug");
      await runOnce(runner, "fix-the-bug");
      expect(calls).toEqual(["restore fix-the-bug", "launch", "save", "launch", "save"]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("doesn't restore over a checkout, or for a session with no branch yet", async () => {
    const withCheckout = hooks();
    await runOnce(
      createRunner({
        agentDir: join(root, "agent"),
        workspace: ws,
        home: root,
        launcher: { launch: async () => ok("done") },
        laneState: withCheckout.laneState,
      }),
      "fix-the-bug"
    );
    expect(withCheckout.calls).toEqual(["save"]);

    const empty = mkdtempSync(join(tmpdir(), "runner-cold-"));
    try {
      const firstTurn = hooks();
      await runOnce(
        createRunner({
          agentDir: join(root, "agent"),
          workspace: empty,
          home: root,
          launcher: { launch: async () => ok("done") },
          laneState: firstTurn.laneState,
        })
      );
      expect(firstTurn.calls).toEqual(["save"]);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it("reports the result before the save finishes, and holds the next run until it does", async () => {
    const order: string[] = [];
    let releaseSave!: () => void;
    const saveHeld = new Promise<void>((r) => (releaseSave = r));
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async () => {
          order.push("launch");
          return ok("done");
        },
      },
      laneState: {
        async save() {
          order.push("save started");
          await saveHeld;
          order.push("save finished");
          return { saved: true, bytes: 1, archiveMs: 0, uploadMs: 0 };
        },
        async restore() {
          return { restored: false, reason: "test" };
        },
      },
    });
    // The first turn's result is "done" while its save is still running.
    await runOnce(runner);
    expect(order).toEqual(["launch", "save started"]);

    const second = runner.start({ input: serializeInput(input), env: {} } as RunRequest);
    await new Promise((r) => setTimeout(r, 50));
    expect(order).toEqual(["launch", "save started"]);
    releaseSave();
    for (let i = 0; i < 300 && runner.status(second!)?.status !== "done"; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(order.slice(0, 4)).toEqual(["launch", "save started", "save finished", "launch"]);
  });
});
