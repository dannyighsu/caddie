import { describe, it, expect, afterEach, vi } from "vitest";
import { createRuntime } from "./factory.js";
import { ClaudeCodeRuntime, DEFAULT_TIMEOUT_MS } from "./claude-code.js";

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
});
