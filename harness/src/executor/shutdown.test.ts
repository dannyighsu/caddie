/**
 * A redeploy sends the container SIGTERM mid-turn. The 2026-12-09 version of
 * this ended as "claude session exited with code 143: no output": a generic
 * failure, nothing said to the conversation, and the turn's uncommitted work
 * gone with the disk. What is asserted here is the replacement: the engine is
 * stopped, the work goes to the session's branch as a labelled WIP commit, and
 * the run is reported as a named interruption the person can act on.
 *
 * Real git against a bare remote, like runner.test.ts and worktree.test.ts —
 * the behaviour under test is what ends up on the remote.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join, dirname } from "path";
import { tmpdir } from "os";
import { fileURLToPath } from "url";
import { createRunner as makeRunner } from "./runner.js";
import { installGracefulShutdown } from "./shutdown.js";
import { serializeInput, type RunRequest } from "./protocol.js";
import { isContainerWarmupRefusal } from "./remote.js";
import { describeInterruption } from "./interruption.js";
import type { AgentInput, AgentResult } from "../agent/types.js";

const LANE = "conv-redeploy";

const input: AgentInput = {
  prompt: "add the app list command",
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

/** The newest commit on a remote branch, as its subject line. */
function remoteSubject(branch: string): string {
  return git(remote, "log", "-1", "--format=%s", branch);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "shutdown-test-"));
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
  git(ws, "checkout", "-q", "-b", "mat-138-app-list");
});

const live: ReturnType<typeof makeRunner>[] = [];
function createRunner(config: Parameters<typeof makeRunner>[0]) {
  const runner = makeRunner(config);
  live.push(runner);
  return runner;
}

afterEach(async () => {
  for (const runner of live) {
    for (let i = 0; i < 500 && runner.busy(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  live.length = 0;
  rmSync(root, { recursive: true, force: true });
});

/**
 * A runner holding a fake session whose turn never finishes on its own — only
 * `close({ interrupt: true })` ends it, the way SIGTERM ends a real engine: the
 * turn rejects with the session's own wording for that.
 */
function hungRunner(opts: { signalRaceMs?: number } = {}) {
  let failTurn!: (err: Error) => void;
  const turnDone = new Promise<never>((_, reject) => (failTurn = reject));
  turnDone.catch(() => {});
  let started!: () => void;
  const turnStarted = new Promise<void>((r) => (started = r));
  let closed = false;
  let closedWith: { interrupt?: boolean } | undefined;

  const session = {
    sessionId: "sess-hung",
    get busy() {
      return !closed;
    },
    get closed() {
      return closed;
    },
    async send() {
      started();
      return turnDone;
    },
    async close(closeOpts: { interrupt?: boolean } = {}) {
      closedWith = closeOpts;
      closed = true;
      failTurn(
        new Error(
          "claude session was stopped mid-turn by its host " +
            "(exited with code 143 (SIGTERM)): no output"
        )
      );
    },
  };

  const runner = createRunner({
    agentDir: join(root, "agent"),
    workspace: ws,
    home: root,
    ...(opts.signalRaceMs !== undefined ? { signalRaceMs: opts.signalRaceMs } : {}),
    launcher: {
      launch: async () => {
        throw new Error("held sessions only");
      },
      launchSession: async () => session as never,
    },
  });
  const runId = runner.start({ input: serializeInput(input), env: {} } as RunRequest)!;
  return {
    runner,
    runId,
    turnStarted,
    closedWith: () => closedWith,
    /** The engine dying of SIGTERM by itself, ahead of the runner's handler. */
    engineDiesOfSigterm: () => {
      closed = true;
      failTurn(new Error("claude session exited with code 143 (SIGTERM): no output"));
    },
  };
}

async function settled(runner: ReturnType<typeof createRunner>, runId: string) {
  for (let i = 0; i < 500 && runner.status(runId)?.status !== "done"; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  return runner.status(runId)!;
}

describe("Runner.interrupt — a container told to shut down mid-turn", () => {
  it("stops the engine, pushes the work as WIP, and reports a named interruption", async () => {
    const { runner, runId, turnStarted, closedWith } = hungRunner();
    await turnStarted;
    // Half an hour of the agent's work, none of it committed.
    writeFileSync(join(ws, "app-list.ts"), "export const list = () => [];\n");
    const mainBefore = git(remote, "rev-parse", "main");

    await runner.interrupt();
    const result = (await settled(runner, runId)).result!;

    // The engine was stopped mid-turn, not asked to finish.
    expect(closedWith()).toEqual({ interrupt: true });

    // The work is on the session's branch, labelled for what it is…
    expect(remoteSubject("mat-138-app-list")).toBe("WIP: interrupted by a runner redeploy");
    expect(git(remote, "show", "mat-138-app-list:app-list.ts")).toContain("export const list");
    // …and nowhere it shouldn't be.
    expect(git(remote, "rev-parse", "main")).toBe(mainBefore);

    // A named failure, with the facts as data…
    expect(result.success).toBe(false);
    expect(result.interruption).toMatchObject({
      reason: "runner-redeploy",
      wipPushed: true,
      branch: "mat-138-app-list",
    });
    expect(result.error).toMatch(
      /^Run interrupted by a runner redeploy: .*pushed to mat-138-app-list/
    );
    expect(result.error).not.toContain("The ephemeral runner failed");
    expect(result.branch).toBe("mat-138-app-list");
    // …and in words the person can act on.
    expect(result.rawText).toContain("interrupted by a runner redeploy");
    expect(result.rawText).toContain("didn't crash");
    expect(result.rawText).toContain("pushed to `mat-138-app-list`");
    expect(result.rawText).toContain("Reply here to resume");
    // The session it was cut out of, so a reply resumes it.
    expect(result.sessionId).toBe("sess-hung");

    // Nothing new starts on a container that is going away.
    expect(runner.shuttingDown()).toBe(true);
    expect(runner.start({ input: serializeInput(input), env: {} } as RunRequest)).toBeNull();
    // The poll above collected the result, so the shutdown may exit.
    expect(await runner.drained(1_000)).toBe(true);
  });

  it("recognises an engine that saw the SIGTERM before the runner did", async () => {
    // The platform signals the container; the engine can exit 143 a few
    // milliseconds before the server's handler runs. Same event — it must not
    // be reported as a crash.
    const { runner, runId, turnStarted, engineDiesOfSigterm } = hungRunner();
    await turnStarted;
    writeFileSync(join(ws, "route.ts"), "// new route\n");

    engineDiesOfSigterm();
    await new Promise((r) => setTimeout(r, 50));
    await runner.interrupt();
    const result = (await settled(runner, runId)).result!;

    expect(result.interruption).toMatchObject({ reason: "runner-redeploy", wipPushed: true });
    expect(remoteSubject("mat-138-app-list")).toBe("WIP: interrupted by a runner redeploy");
  });

  it("still calls an exit 143 with no shutdown behind it an ordinary failure", async () => {
    const { runner, runId, turnStarted, engineDiesOfSigterm } = hungRunner({ signalRaceMs: 20 });
    await turnStarted;
    writeFileSync(join(ws, "x.ts"), "x\n");

    engineDiesOfSigterm();
    const result = (await settled(runner, runId)).result!;

    expect(result.interruption).toBeUndefined();
    expect(result.error).toContain("The ephemeral runner failed before the agent returned");
    // The ordinary rescue still ran, with the ordinary message.
    expect(remoteSubject("mat-138-app-list")).toMatch(/^WIP: work in progress from cloud session/);
  });

  it("says so when there was nothing unsaved to push", async () => {
    const { runner, runId, turnStarted } = hungRunner();
    await turnStarted;
    git(ws, "push", "-q", "-u", "origin", "mat-138-app-list");

    await runner.interrupt();
    const result = (await settled(runner, runId)).result!;

    expect(result.interruption).toMatchObject({ wipPushed: false, branch: "mat-138-app-list" });
    expect(result.interruption?.wipError).toBeUndefined();
    expect(result.rawText).toContain("no unpushed changes");
    expect(result.rawText).toContain("Reply here to resume");
  });

  it("never pushes to the default branch, even on the way down", async () => {
    git(ws, "checkout", "-q", "main");
    const { runner, runId, turnStarted } = hungRunner();
    await turnStarted;
    writeFileSync(join(ws, "on-main.ts"), "oops\n");
    const mainBefore = git(remote, "rev-parse", "main");

    await runner.interrupt();
    const result = (await settled(runner, runId)).result!;

    expect(git(remote, "rev-parse", "main")).toBe(mainBefore);
    expect(result.interruption).toMatchObject({
      wipPushed: true,
      branch: `wip/${LANE}`,
      rescuedFrom: "main",
    });
    expect(remoteSubject(`wip/${LANE}`)).toBe("WIP: interrupted by a runner redeploy");
  });

  it("shuts down at once when no run is in flight", async () => {
    const runner = createRunner({
      agentDir: join(root, "agent"),
      workspace: ws,
      home: root,
      launcher: {
        launch: async (): Promise<AgentResult> => ({
          success: true,
          output: null,
          rawText: "",
          sessionId: "",
        }),
      },
    });
    await runner.interrupt();
    expect(await runner.drained(100)).toBe(true);
  });
});

describe("installGracefulShutdown", () => {
  it("interrupts, waits for collection, then exits 0 — once, however many signals", async () => {
    const calls: string[] = [];
    const handlers = new Map<string, () => void>();
    let exitCode: number | undefined;
    const exited = new Promise<void>((resolve) => {
      installGracefulShutdown({
        runner: {
          interrupt: async () => void calls.push("interrupt"),
          drained: async () => (calls.push("drained"), true),
        },
        emitter: { once: ((sig: string, fn: () => void) => handlers.set(sig, fn)) as never },
        exit: (code) => {
          exitCode = code;
          resolve();
        },
      });
    });
    handlers.get("SIGTERM")!();
    handlers.get("SIGINT")!();
    await exited;
    expect(calls).toEqual(["interrupt", "drained"]);
    expect(exitCode).toBe(0);
  });

  it("exits anyway when the shutdown overruns its deadline", async () => {
    const handlers = new Map<string, () => void>();
    const code = await new Promise<number>((resolve) => {
      installGracefulShutdown({
        runner: { interrupt: () => new Promise(() => {}), drained: async () => true },
        deadlineMs: 50,
        emitter: { once: ((sig: string, fn: () => void) => handlers.set(sig, fn)) as never },
        exit: resolve,
      });
      handlers.get("SIGTERM")!();
    });
    expect(code).toBe(1);
  });
});

describe("the dispatcher's side", () => {
  it("waits out a runner that is shutting down, as it does a cold start", () => {
    expect(isContainerWarmupRefusal(503, '{"error":"runner is shutting down"}')).toBe(true);
    expect(isContainerWarmupRefusal(503, '{"error":"executor not configured"}')).toBe(false);
  });

  it("tells the person when the work could not be saved", () => {
    const text = describeInterruption({
      reason: "runner-redeploy",
      wipPushed: false,
      branch: "b",
      wipError: "remote rejected",
    });
    expect(text).toContain("could not push");
    expect(text).toContain("remote rejected");
    expect(text).toContain("Reply here to resume");
  });
});

/**
 * The whole path, as it happens in a container: a separate process holding a
 * real engine subprocess mid-turn, sent an actual SIGTERM. The fixture is
 * containers/runner/server.mjs in miniature — see
 * ./__fixtures__/sigterm-runner.mjs.
 */
describe("a runner process sent SIGTERM mid-turn", () => {
  it("stops the engine, pushes WIP, reports the named failure, then exits 0", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const fixture = join(here, "__fixtures__", "sigterm-runner.mjs");
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      FIXTURE_WORKSPACE: ws,
      FIXTURE_HOME: root,
      FIXTURE_LANE: LANE,
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_SYSTEM: "/dev/null",
    };
    // Don't let the runner wire a real gh credential helper up in a test.
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;

    const child = spawn(process.execPath, ["--import", "tsx", fixture], {
      cwd: join(here, "..", ".."),
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    child.stderr.on("data", (c) => (log += c.toString()));
    const exited = new Promise<number | null>((r) => child.once("exit", (code) => r(code)));

    try {
      const ready = await new Promise<{ port: number; runId: string }>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`fixture never ready:\n${log}`)), 20_000);
        child.stdout.on("data", (c) => {
          log += c.toString();
          const m = log.match(/READY (\d+) (\S+)/);
          if (m) {
            clearTimeout(timer);
            resolve({ port: Number(m[1]), runId: m[2] });
          }
        });
        child.once("exit", (code) => reject(new Error(`fixture exited ${code}:\n${log}`)));
      });

      // The turn is in flight in a real engine process. Its work so far:
      writeFileSync(join(ws, "app-list.ts"), "export const list = () => [];\n");

      child.kill("SIGTERM");

      // Poll like the dispatcher does until the run reports.
      let status: { status: string; result?: AgentResult } | null = null;
      for (let i = 0; i < 200; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const res = await fetch(`http://127.0.0.1:${ready.port}/run/${ready.runId}`).catch(
          () => null
        );
        if (!res?.ok) continue;
        status = (await res.json()) as typeof status;
        if (status?.status === "done") break;
      }

      expect(status?.status, log).toBe("done");
      const result = status!.result!;
      expect(result.success).toBe(false);
      expect(result.interruption, log).toMatchObject({
        reason: "runner-redeploy",
        wipPushed: true,
        branch: "mat-138-app-list",
      });
      expect(result.error).toMatch(/^Run interrupted by a runner redeploy/);
      // The engine really was stopped by a signal: the 143 the CLI exits with.
      expect(result.error).toContain("143");
      expect(result.rawText).toContain("Reply here to resume");
      expect(result.sessionId).toBe("sess-sigterm");

      expect(remoteSubject("mat-138-app-list")).toBe("WIP: interrupted by a runner redeploy");
      expect(git(remote, "show", "mat-138-app-list:app-list.ts")).toContain("export const list");

      // Having been collected, the runner exits by itself, cleanly — long
      // before the platform would have had to SIGKILL it.
      expect(await exited, log).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill("SIGKILL");
    }
  }, 30_000);
});
