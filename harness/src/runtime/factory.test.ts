import { describe, it, expect, afterEach, vi } from "vitest";
import { createRuntime } from "./factory.js";
import { ClaudeCodeRuntime, DEFAULT_TIMEOUT_MS } from "./claude-code.js";
import { OpenCodeRuntime } from "./opencode.js";

describe("createRuntime", () => {
  afterEach(() => {
    delete process.env.AGENT_RUNTIME;
    delete process.env.HARNESS_RUN_TIMEOUT_MS;
  });

  it("returns ClaudeCodeRuntime by default", () => {
    const runtime = createRuntime();
    expect(runtime).toBeInstanceOf(ClaudeCodeRuntime);
    expect(runtime.name).toBe("claude-code");
  });

  it("returns ClaudeCodeRuntime when type is explicit", () => {
    const runtime = createRuntime({ type: "claude-code" });
    expect(runtime).toBeInstanceOf(ClaudeCodeRuntime);
  });

  it("falls back to ClaudeCodeRuntime for unknown type", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const runtime = createRuntime({ type: "nonexistent" });
    expect(runtime).toBeInstanceOf(ClaudeCodeRuntime);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Unknown runtime type "nonexistent"')
    );
    warn.mockRestore();
  });

  it("reads AGENT_RUNTIME from env when no type given", () => {
    process.env.AGENT_RUNTIME = "claude-code";
    const runtime = createRuntime();
    expect(runtime).toBeInstanceOf(ClaudeCodeRuntime);
  });

  it("passes options through to ClaudeCodeRuntime", () => {
    const runtime = createRuntime({
      type: "claude-code",
      options: { claudeBinary: "/usr/bin/claude", model: "opus", timeoutMs: 5000 },
    });
    // Verify via internal state (lightweight check)
    expect((runtime as any).binary).toBe("/usr/bin/claude");
    expect((runtime as any).model).toBe("opus");
    expect((runtime as any).timeoutMs).toBe(5000);
  });

  it("reads HARNESS_RUN_TIMEOUT_MS from env when no timeout option is given", () => {
    process.env.HARNESS_RUN_TIMEOUT_MS = "7200000";
    const runtime = createRuntime({ type: "claude-code" });
    expect((runtime as any).timeoutMs).toBe(7_200_000);
  });

  it("prefers an explicit timeoutMs option over the env var", () => {
    process.env.HARNESS_RUN_TIMEOUT_MS = "7200000";
    const runtime = createRuntime({ type: "claude-code", options: { timeoutMs: 5000 } });
    expect((runtime as any).timeoutMs).toBe(5000);
  });

  it("falls back to the runtime default when neither is set", () => {
    const runtime = createRuntime({ type: "claude-code" });
    expect((runtime as any).timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
  });

  describe("opencode", () => {
    it("returns OpenCodeRuntime when a profile names it", () => {
      const runtime = createRuntime({ type: "opencode" });
      expect(runtime).toBeInstanceOf(OpenCodeRuntime);
      expect(runtime.name).toBe("opencode");
    });

    it("passes the profile's model and provider settings through", () => {
      const runtime = createRuntime({
        type: "opencode",
        options: {
          model: "amazon-bedrock/us.anthropic.claude-sonnet-5-5",
          smallModel: "amazon-bedrock/us.zai.glm-5.3",
          enabledProviders: ["amazon-bedrock"],
          provider: { "amazon-bedrock": { options: { region: "us-east-1" } } },
        },
      });
      expect((runtime as any).model).toBe("amazon-bedrock/us.anthropic.claude-sonnet-5-5");
      expect((runtime as any).smallModel).toBe("amazon-bedrock/us.zai.glm-5.3");
      expect((runtime as any).enabledProviders).toEqual(["amazon-bedrock"]);
      expect((runtime as any).provider).toEqual({
        "amazon-bedrock": { options: { region: "us-east-1" } },
      });
    });

    it("takes no model from the environment — the profile has to name one", () => {
      // CLAUDE_MODEL is the install's default for the ordinary runtime. A
      // compliant run must not pick up a model nobody chose for it; execute()
      // refuses the run instead.
      process.env.CLAUDE_MODEL = "claude-opus-5";
      const runtime = createRuntime({ type: "opencode" });
      expect((runtime as any).model).toBeUndefined();
      delete process.env.CLAUDE_MODEL;
    });
  });
});
