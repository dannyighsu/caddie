import { describe, it, expect, vi } from "vitest";
import { createDispatcher, effectiveExecutor, type RunDispatcher } from "./dispatch.js";
import type { AgentInput, AgentResult } from "../agent/types.js";
import * as fs from "fs/promises";

vi.mock("fs/promises");
const mockReadFile = vi.mocked(fs.readFile);

function agentJson(config: unknown) {
  mockReadFile.mockImplementation(async () => JSON.stringify(config));
}

function recorder(
  label: string
): RunDispatcher & { calls: AgentInput[]; sessionCalls: Omit<AgentInput, "prompt">[] } {
  const calls: AgentInput[] = [];
  const sessionCalls: Omit<AgentInput, "prompt">[] = [];
  return {
    calls,
    sessionCalls,
    async launch(input: AgentInput): Promise<AgentResult> {
      calls.push(input);
      return {
        success: true,
        output: null,
        rawText: label,
        sessionId: "sess-1",
      };
    },
    async launchSession(input) {
      sessionCalls.push(input);
      return {
        sessionId: `session-on-${label}`,
        busy: false,
        closed: false,
        async send() {
          return { result: { success: true, output: null, rawText: label, sessionId: "s" }, steered: false };
        },
        async close() {},
      };
    },
  };
}

const input: AgentInput = {
  prompt: "go",
  identity: { trustTier: "team", senderIdentity: "Owner", originChannel: "portal" },
};

describe("effectiveExecutor", () => {
  it("defaults to persistent", () => {
    expect(effectiveExecutor({})).toBe("persistent");
  });

  it("takes the agent's value when the profile says nothing", () => {
    expect(effectiveExecutor({ executor: "ephemeral" })).toBe("ephemeral");
  });

  it("lets the profile override the agent", () => {
    expect(
      effectiveExecutor({ executor: "persistent", profiles: { code: { executor: "ephemeral" } } }, "code")
    ).toBe("ephemeral");
  });

  it("ignores an unknown profile rather than failing", () => {
    expect(effectiveExecutor({ executor: "ephemeral" }, "nope")).toBe("ephemeral");
  });

  it("lets a pin beat both — that's what stickiness is", () => {
    // A conversation's later turns must run where its first one did, whatever
    // the profile says today.
    expect(
      effectiveExecutor({ profiles: { code: { executor: "ephemeral" } } }, "code", "persistent")
    ).toBe("persistent");
  });
});

describe("createDispatcher", () => {
  it("sends a default run to the persistent executor", async () => {
    agentJson({ capabilities: [] });
    const persistent = recorder("local");
    const ephemeral = recorder("cloud");

    const result = await createDispatcher({ agentDir: "/agent", persistent, ephemeral }).launch(input);
    expect(result.rawText).toBe("local");
    expect(result.executor).toBe("persistent");
    expect(ephemeral.calls).toHaveLength(0);
  });

  it("sends a profile that asks for ephemeral to the remote executor", async () => {
    agentJson({ capabilities: [], profiles: { code: { executor: "ephemeral" } } });
    const persistent = recorder("local");
    const ephemeral = recorder("cloud");

    const result = await createDispatcher({ agentDir: "/agent", persistent, ephemeral }).launch({
      ...input,
      profile: "code",
    });
    expect(result.rawText).toBe("cloud");
    expect(result.executor).toBe("ephemeral");
    expect(persistent.calls).toHaveLength(0);
  });

  it("honors a pinned executor without reading agent.json at all", async () => {
    const persistent = recorder("local");
    mockReadFile.mockClear();
    const result = await createDispatcher({ agentDir: "/agent", persistent }).launch({
      ...input,
      profile: "code",
      executor: "persistent",
    });
    expect(result.rawText).toBe("local");
    expect(mockReadFile).not.toHaveBeenCalled();
  });

  it("fails an ephemeral run loudly when no remote executor is configured", async () => {
    // Never a silent fallback to the orchestrator: running cloud work locally
    // is the one outcome nobody asked for, and it hides an install that has
    // never actually exercised its cloud lane.
    agentJson({ capabilities: [], executor: "ephemeral" });
    const persistent = recorder("local");

    const result = await createDispatcher({ agentDir: "/agent", persistent }).launch(input);
    expect(result.success).toBe(false);
    expect(result.error).toContain("EXECUTOR_ENDPOINT");
    expect(result.executor).toBe("ephemeral");
    expect(persistent.calls).toHaveLength(0);
  });

  it("keeps a failed ephemeral run's session id so the caller can still resume", async () => {
    agentJson({ capabilities: [], executor: "ephemeral" });
    const result = await createDispatcher({
      agentDir: "/agent",
      persistent: recorder("local"),
    }).launch({ ...input, sessionId: "sess-9" });
    expect(result.sessionId).toBe("sess-9");
  });

  it("falls back to the default executor when agent.json can't be read", async () => {
    // The launcher fails this run a moment later with a better message than
    // anything the dispatcher could invent; one failure, not two.
    mockReadFile.mockImplementation(async () => {
      throw new Error("ENOENT");
    });
    const persistent = recorder("local");

    const result = await createDispatcher({ agentDir: "/agent", persistent }).launch(input);
    expect(result.executor).toBe("persistent");
    expect(persistent.calls).toHaveLength(1);
  });
});

describe("createDispatcher.launchSession", () => {
  // A live session is a process held open on the orchestrator. The ephemeral
  // runner's contract is one-shot HTTP against a container that may sleep
  // between runs, so there is nothing to steer — and silently opening a local
  // session for work placed in the cloud is exactly the substitution the
  // dispatcher exists to refuse.
  it("opens a session on the persistent executor for a default run", async () => {
    agentJson({});
    const persistent = recorder("local");
    const d = createDispatcher({ agentDir: "/agent", persistent });
    const session = await d.launchSession!({ identity: input.identity });
    expect(session.sessionId).toBe("session-on-local");
    expect(persistent.sessionCalls).toHaveLength(1);
  });

  it("refuses a session for a run placed on ephemeral, even with one configured", async () => {
    agentJson({ profiles: { code: { executor: "ephemeral" } } });
    const persistent = recorder("local");
    const ephemeral = recorder("remote");
    const d = createDispatcher({ agentDir: "/agent", persistent, ephemeral });
    await expect(d.launchSession!({ identity: input.identity, profile: "code" })).rejects.toThrow(
      /one-shot/
    );
    // Not quietly handed to the orchestrator instead.
    expect(persistent.sessionCalls).toHaveLength(0);
    expect(ephemeral.sessionCalls).toHaveLength(0);
  });

  it("honors a pinned ephemeral executor without reading agent.json", async () => {
    mockReadFile.mockImplementation(async () => {
      throw new Error("should not be read");
    });
    const d = createDispatcher({ agentDir: "/agent", persistent: recorder("local") });
    await expect(
      d.launchSession!({ identity: input.identity, executor: "ephemeral" })
    ).rejects.toThrow(/one-shot/);
  });

  it("says so plainly when the persistent executor can't hold a session open", async () => {
    agentJson({});
    const persistent = recorder("local");
    delete (persistent as { launchSession?: unknown }).launchSession;
    const d = createDispatcher({ agentDir: "/agent", persistent });
    await expect(d.launchSession!({ identity: input.identity })).rejects.toThrow(
      /cannot hold a session open/
    );
  });
});
