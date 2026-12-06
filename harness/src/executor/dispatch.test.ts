import { describe, it, expect, vi } from "vitest";
import { createDispatcher, effectiveExecutor, type RunDispatcher } from "./dispatch.js";
import type { AgentInput, AgentResult } from "../agent/types.js";
import * as fs from "fs/promises";

vi.mock("fs/promises");
const mockReadFile = vi.mocked(fs.readFile);

function agentJson(config: unknown) {
  mockReadFile.mockImplementation(async () => JSON.stringify(config));
}

function recorder(label: string): RunDispatcher & { calls: AgentInput[] } {
  const calls: AgentInput[] = [];
  return {
    calls,
    async launch(input: AgentInput): Promise<AgentResult> {
      calls.push(input);
      return {
        success: true,
        output: null,
        rawText: label,
        sessionId: "sess-1",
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
