import { describe, it, expect } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import { ClaudeCodeRuntime } from "./claude-code.js";
import type { AgentRuntimeSession } from "./types.js";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "__fixtures__", "fake-claude.mjs");

/**
 * Opens a session against the fake CLI. `env` picks the fake's scenario; it
 * rides in on `additionalEnv`, which is how a real run's secrets reach the
 * subprocess too.
 */
async function openFake(
  env: Record<string, string> = {},
  opts: { idleTimeoutMs?: number; timeoutMs?: number } = {}
): Promise<{ session: AgentRuntimeSession; cwd: string; cleanup: () => void }> {
  const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
  const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
  const session = await runtime.openSession({
    maxTurns: 10,
    workingDirectory: cwd,
    timeoutMs: opts.timeoutMs ?? 10_000,
    idleTimeoutMs: opts.idleTimeoutMs ?? 60_000,
    additionalEnv: env,
  });
  return { session, cwd, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

describe("ClaudeCodeRuntime.openSession", () => {
  it("reports the engine's session id once the first turn has run", async () => {
    const { session, cleanup } = await openFake({ FAKE_SESSION_ID: "sid-42" });
    try {
      expect(session.closed).toBe(false);
      expect(session.busy).toBe(false);
      await session.send("hello");
      expect(session.sessionId).toBe("sid-42");
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("runs successive messages as successive turns in one process", async () => {
    const { session, cleanup } = await openFake();
    try {
      const first = await session.send("one");
      const second = await session.send("two");
      expect(first.rawText).toBe("one");
      expect(second.rawText).toBe("two");
      // Same session throughout — the process was never restarted.
      expect(second.sessionId).toBe(first.sessionId);
      expect(second.usage?.numTurns).toBe(2);
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("folds a message sent mid-turn into the turn in flight instead of starting a second one", async () => {
    // A slow turn, so the steer definitely lands while the first is running.
    const { session, cleanup } = await openFake({ FAKE_TURN_MS: "300" });
    try {
      const turn = session.send("do the long thing");
      expect(session.busy).toBe(true);
      const steer = session.send("actually, stop and do this instead");

      const [a, b] = await Promise.all([turn, steer]);
      // One turn, one result — both callers saw it.
      expect(a).toEqual(b);
      expect(a.rawText).toBe("do the long thing | actually, stop and do this instead");
      expect(a.usage?.numTurns).toBe(1);
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("is idle again after a turn, so the next message starts a fresh turn", async () => {
    const { session, cleanup } = await openFake();
    try {
      await session.send("one");
      expect(session.busy).toBe(false);
      const out = await session.send("two");
      expect(out.rawText).toBe("two");
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("carries structured output through on each turn", async () => {
    const { session, cleanup } = await openFake();
    try {
      const out = await session.send("hello");
      expect(out.output).toEqual({ messages: ["hello"] });
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("closes itself once idle for longer than the idle timeout", async () => {
    let exitReason: string | undefined;
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
    const session = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: cwd,
      idleTimeoutMs: 100,
      onExit: (reason) => {
        exitReason = reason;
      },
    });
    try {
      await session.send("hello");
      await new Promise((r) => setTimeout(r, 600));
      expect(session.closed).toBe(true);
      expect(exitReason).toBe("closed");
      // A closed session refuses work rather than silently dropping it.
      await expect(session.send("too late")).rejects.toThrow(/closed session/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("fails the in-flight turn, rather than hanging, when the process dies", async () => {
    let exitReason: string | undefined;
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
    const session = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: cwd,
      additionalEnv: { FAKE_TURN_MS: "5000", FAKE_DIE_AFTER_MS: "150" },
      onExit: (reason) => {
        exitReason = reason;
      },
    });
    try {
      await expect(session.send("work on this")).rejects.toThrow(/exited with code 1/);
      expect(session.closed).toBe(true);
      expect(exitReason).toBe("died");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("stops a turn in flight at once when closed with `interrupt`", async () => {
    // A plain close() lets the engine finish its turn first, which is useless
    // when the host is going away: FAKE_HANG never finishes, and ignores EOF.
    let exitReason: string | undefined;
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
    const session = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: cwd,
      additionalEnv: { FAKE_HANG: "1" },
      onExit: (reason) => {
        exitReason = reason;
      },
    });
    try {
      const turn = session.send("a very long piece of work");
      turn.catch(() => {});
      await new Promise((r) => setTimeout(r, 100));
      const started = Date.now();
      await session.close({ interrupt: true });
      await expect(turn).rejects.toThrow(
        /stopped mid-turn by its host \(exited with code 143 \(SIGTERM\)\)/
      );
      // SIGTERM, not the 10-second SIGKILL fallback.
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(exitReason).toBe("interrupted");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("kills the process and fails the turn when a single turn exceeds the wall-clock ceiling", async () => {
    let exitReason: string | undefined;
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
    const session = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: cwd,
      timeoutMs: 150,
      additionalEnv: { FAKE_TURN_MS: "5000" },
      onExit: (reason) => {
        exitReason = reason;
      },
    });
    try {
      await expect(session.send("work forever")).rejects.toThrow(/timed out after 150ms/);
      expect(exitReason).toBe("turn-timeout");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rejects when the binary can't be started at all", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: join(cwd, "does-not-exist") });
    try {
      await expect(
        runtime.openSession({ maxTurns: 10, workingDirectory: cwd })
      ).rejects.toThrow(/Failed to spawn claude/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("opens before the engine has reported a session id, and fills it in later", async () => {
    // The real CLI emits nothing until its first message arrives, so a session
    // that waited for an id here would deadlock: the id needs a send, and the
    // send needs the session.
    const cwd = mkdtempSync(join(tmpdir(), "caddie-session-"));
    const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
    const session = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: cwd,
      additionalEnv: { FAKE_NO_INIT: "1", FAKE_SESSION_ID: "late-sid" },
    });
    try {
      expect(session.sessionId).toBe("");
      const out = await session.send("hello");
      expect(out.sessionId).toBe("late-sid");
      expect(session.sessionId).toBe("late-sid");
    } finally {
      await session.close();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  describe("streaming args", () => {
    const rt = new ClaudeCodeRuntime({ model: "opus" });
    const buildArgs = (rt as any).buildArgs.bind(rt);

    it("sends the prompt over stdin rather than as an argument", () => {
      const args: string[] = buildArgs({ maxTurns: 5, workingDirectory: "/tmp" }, "stream");
      expect(args).toContain("-p");
      expect(args).toContain("--input-format");
      expect(args).toContain("stream-json");
      expect(args).toContain("--replay-user-messages");
      // -p must not be followed by a prompt in streaming mode.
      expect(args[args.indexOf("-p") + 1]).toBe("--input-format");
    });

    it("applies the same permission and MCP restrictions as a one-shot run", () => {
      const once: string[] = buildArgs({ prompt: "x", maxTurns: 5, workingDirectory: "/tmp" });
      const stream: string[] = buildArgs({ maxTurns: 5, workingDirectory: "/tmp" }, "stream");
      for (const flag of ["--strict-mcp-config", "--permission-prompts", "--permission-mode", "--settings"]) {
        expect(once).toContain(flag);
        expect(stream).toContain(flag);
      }
      // The ruleset itself is identical: a steered turn reaches no further.
      expect(stream[stream.indexOf("--settings") + 1]).toBe(once[once.indexOf("--settings") + 1]);
    });

    it("resumes a prior session when given one", () => {
      const args: string[] = buildArgs(
        { maxTurns: 5, workingDirectory: "/tmp", sessionId: "abc" },
        "stream"
      );
      expect(args[args.indexOf("--resume") + 1]).toBe("abc");
    });
  });

  // MAT-169: a configured server that didn't connect has to come back on the
  // result, or nothing downstream can tell it apart from one never configured.
  it("reports the MCP servers the engine says did not connect", async () => {
    const { session, cleanup } = await openFake({
      FAKE_MCP_SERVERS: JSON.stringify([
        { name: "reply", status: "connected" },
        { name: "linear", status: "failed" },
        { name: "notion", status: "needs-auth" },
        { name: "slow", status: "pending" },
      ]),
    });
    try {
      const out = await session.send("hello");
      expect(out.mcpFailures).toEqual([
        { name: "linear", status: "failed" },
        { name: "notion", status: "needs-auth" },
      ]);
    } finally {
      await session.close();
      cleanup();
    }
  });

  it("reports no MCP failures when every server connected", async () => {
    const { session, cleanup } = await openFake({
      FAKE_MCP_SERVERS: JSON.stringify([{ name: "reply", status: "connected" }]),
    });
    try {
      expect((await session.send("hello")).mcpFailures).toBeUndefined();
    } finally {
      await session.close();
      cleanup();
    }
  });
});
