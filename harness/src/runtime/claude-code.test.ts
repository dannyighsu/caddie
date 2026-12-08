import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, rmSync } from "fs";
import { tmpdir } from "os";
import { delimiter, join } from "path";
import { ClaudeCodeRuntime, DEFAULT_TIMEOUT_MS, agentBaseEnv, mcpConfigFor } from "./claude-code.js";
import { commandPolicyFor } from "../policy/command-policy.js";
import { DEFAULT_GRANT } from "../agent/types.js";

describe("ClaudeCodeRuntime", () => {
  describe("constructor defaults", () => {
    it("uses default binary, no model, and default timeout", () => {
      const rt = new ClaudeCodeRuntime();
      expect((rt as any).binary).toBe("claude");
      expect((rt as any).model).toBeUndefined();
      expect((rt as any).timeoutMs).toBe(DEFAULT_TIMEOUT_MS);
    });

    it("accepts custom options", () => {
      const rt = new ClaudeCodeRuntime({
        claudeBinary: "/opt/claude",
        model: "sonnet",
        timeoutMs: 1000,
      });
      expect((rt as any).binary).toBe("/opt/claude");
      expect((rt as any).model).toBe("sonnet");
      expect((rt as any).timeoutMs).toBe(1000);
    });
  });

  describe("runTimeoutMs", () => {
    const rt = new ClaudeCodeRuntime({ timeoutMs: 1000 });
    const runTimeoutMs = (rt as any).runTimeoutMs.bind(rt);

    it("uses the configured default when the run doesn't ask for one", () => {
      expect(runTimeoutMs({ prompt: "x", maxTurns: 5, workingDirectory: "/tmp" })).toBe(1000);
    });

    it("lets a run raise its own ceiling above the configured default", () => {
      expect(
        runTimeoutMs({ prompt: "x", maxTurns: 5, workingDirectory: "/tmp", timeoutMs: 7_200_000 })
      ).toBe(7_200_000);
    });
  });

  describe("buildArgs", () => {
    const rt = new ClaudeCodeRuntime({ model: "opus" });
    const buildArgs = (rt as any).buildArgs.bind(rt);

    it("produces base args for minimal input", () => {
      const args: string[] = buildArgs({
        prompt: "hello",
        maxTurns: 5,
        workingDirectory: "/tmp",
      });
      expect(args).toContain("-p");
      expect(args).toContain("hello");
      expect(args).toContain("--output-format");
      expect(args).toContain("json");
      expect(args).toContain("--max-turns");
      expect(args).toContain("5");
      expect(args).not.toContain("--dangerously-skip-permissions");
      expect(args).toContain("--permission-prompts");
      expect(args).toContain("none");
      expect(args[args.indexOf("--permission-mode") + 1]).toBe("auto");
      expect(args).toContain("--model");
      expect(args).toContain("opus");
    });

    it("always passes --strict-mcp-config so host/claude.ai MCP servers never load", () => {
      const args: string[] = buildArgs({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
      });
      expect(args).toContain("--strict-mcp-config");
    });

    it("disables all built-in tools with --tools \"\" when disableBuiltinTools is set", () => {
      const args: string[] = buildArgs({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
        disableBuiltinTools: true,
      });
      const idx = args.indexOf("--tools");
      expect(idx).toBeGreaterThan(-1);
      expect(args[idx + 1]).toBe("");
    });

    it("passes disallowed tools as one comma-separated --disallowedTools value", () => {
      const args: string[] = buildArgs({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
        disallowedTools: ["mcp__local-rag__ingest_file", "mcp__local-rag__delete_file"],
      });
      const idx = args.indexOf("--disallowedTools");
      expect(idx).toBeGreaterThan(-1);
      expect(args[idx + 1]).toBe("mcp__local-rag__ingest_file,mcp__local-rag__delete_file");
    });

    it("omits --disallowedTools when nothing is disallowed", () => {
      const args: string[] = buildArgs({ prompt: "hi", maxTurns: 5, workingDirectory: "/tmp", disallowedTools: [] });
      expect(args).not.toContain("--disallowedTools");
    });

    it("does not pass --tools when built-in tools are allowed", () => {
      const args: string[] = buildArgs({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
      });
      expect(args).not.toContain("--tools");
    });

    it("includes maxTurns as string in args", () => {
      const args: string[] = buildArgs({
        prompt: "test",
        maxTurns: 150,
        workingDirectory: "/tmp",
      });
      const idx = args.indexOf("--max-turns");
      expect(idx).toBeGreaterThan(-1);
      expect(args[idx + 1]).toBe("150");
    });

    it("adds --resume when sessionId is provided", () => {
      const args: string[] = buildArgs({
        prompt: "continue",
        maxTurns: 10,
        workingDirectory: "/tmp",
        sessionId: "sess-123",
      });
      expect(args).toContain("--resume");
      expect(args).toContain("sess-123");
    });

    it("adds --json-schema when outputSchema is provided", () => {
      const schema = { type: "object", properties: { answer: { type: "string" } } };
      const args: string[] = buildArgs({
        prompt: "test",
        maxTurns: 1,
        workingDirectory: "/tmp",
        outputSchema: schema,
      });
      expect(args).toContain("--json-schema");
      expect(args).toContain(JSON.stringify(schema));
    });

    it("adds --chrome when enableChrome is true", () => {
      const args: string[] = buildArgs({
        prompt: "test",
        maxTurns: 1,
        workingDirectory: "/tmp",
        enableChrome: true,
      });
      expect(args).toContain("--chrome");
    });

    it("appends additionalArgs", () => {
      const args: string[] = buildArgs({
        prompt: "test",
        maxTurns: 1,
        workingDirectory: "/tmp",
        additionalArgs: ["--verbose", "--debug"],
      });
      expect(args).toContain("--verbose");
      expect(args).toContain("--debug");
    });
  });

  describe("permission settings", () => {
    const rt = new ClaudeCodeRuntime();
    const buildArgs = (rt as any).buildArgs.bind(rt);
    const settings = (input: any) => {
      const args: string[] = buildArgs(input);
      return JSON.parse(args[args.indexOf("--settings") + 1]);
    };

    it("applies the default grant's policy when the run doesn't carry one", () => {
      const { permissions } = settings({ prompt: "hi", maxTurns: 5, workingDirectory: "/tmp" });
      // Never an unrestricted run: an absent policy means `user`, not "no rules".
      expect(permissions.deny).toEqual(commandPolicyFor(DEFAULT_GRANT).deny);
    });

    it("carries the run's own policy through to the ruleset", () => {
      const { permissions } = settings({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
        commandPolicy: commandPolicyFor("admin"),
      });
      expect(permissions.ask).toContain("Bash(tofu apply:*)");
      expect(permissions.allow).toContain("Bash(tofu plan:*)");
      expect(permissions.deny).toContain("Bash(aws iam create-access-key:*)");
    });

    it("auto-approves the built-in tools the policy already granted, but not Bash", () => {
      const { permissions } = settings({ prompt: "hi", maxTurns: 5, workingDirectory: "/tmp" });
      expect(permissions.allow).toContain("Read");
      expect(permissions.allow).toContain("Write");
      expect(permissions.allow).not.toContain("Bash");
    });

    it("auto-approves every mounted MCP server, so the classifier can't drop one", () => {
      const { permissions } = settings({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
        mcpServers: { reply: { command: "node", args: [] }, linear: { command: "node", args: [] } },
      });
      expect(permissions.allow).toContain("mcp__reply");
      expect(permissions.allow).toContain("mcp__linear");
    });

    it("allows no built-in tool when base-tools is denied", () => {
      const { permissions } = settings({
        prompt: "hi",
        maxTurns: 5,
        workingDirectory: "/tmp",
        disableBuiltinTools: true,
        mcpServers: { reply: { command: "node", args: [] } },
      });
      expect(permissions.allow).not.toContain("Read");
      expect(permissions.allow).toContain("mcp__reply");
    });
  });

  describe("buildEnv", () => {
    const rt = new ClaudeCodeRuntime();
    const buildEnv = (rt as any).buildEnv.bind(rt);

    it("sets HARNESS_MAX_TURNS from input maxTurns", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 150,
        workingDirectory: "/tmp",
      });
      expect(env.HARNESS_MAX_TURNS).toBe("150");
    });

    it("sets HARNESS_ROOT from input harnessRoot", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
        harnessRoot: "/path/to/harness",
      });
      expect(env.HARNESS_ROOT).toBe("/path/to/harness");
    });

    it("defaults HARNESS_ROOT to empty string when not provided", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
      });
      expect(env.HARNESS_ROOT).toBe("");
    });

    it("merges additionalEnv with harness vars", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 50,
        workingDirectory: "/tmp",
        additionalEnv: { CUSTOM_VAR: "hello" },
      });
      expect(env.CUSTOM_VAR).toBe("hello");
      expect(env.HARNESS_MAX_TURNS).toBe("50");
    });

    it("defaults CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS to the process timeout", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
      });
      expect(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe(
        String(DEFAULT_TIMEOUT_MS)
      );
    });

    it("tracks a per-run timeout in CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", () => {
      // The runtime is constructed once per process and shared by runs with
      // different ceilings, so a long run's background tasks must not be
      // reaped at the construction-time default.
      const env = buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
        timeoutMs: 7_200_000,
      });
      expect(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("7200000");
    });

    it("keeps an explicit bgWaitCeilingMs even when the run has its own timeout", () => {
      const explicit = new ClaudeCodeRuntime({ bgWaitCeilingMs: 0 });
      const env = (explicit as any).buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
        timeoutMs: 7_200_000,
      });
      expect(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
    });

    it("leaves PATH alone when the agent venv hasn't been built", () => {
      const env = buildEnv({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
        harnessRoot: "/nonexistent/harness",
      });
      expect(env.PATH).toBeUndefined();
    });

    it("puts the agent venv first on PATH when it exists", () => {
      const root = mkdtempSync(join(tmpdir(), "harness-"));
      mkdirSync(join(root, ".agent-venv", "bin"), { recursive: true });
      try {
        const env = buildEnv({
          prompt: "test",
          maxTurns: 100,
          workingDirectory: "/tmp",
          harnessRoot: root,
          additionalEnv: { PATH: "/usr/bin" },
        });
        expect(env.PATH).toBe(`${join(root, ".agent-venv", "bin")}${delimiter}/usr/bin`);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("uses an explicit bgWaitCeilingMs when provided", () => {
      const custom = new ClaudeCodeRuntime({ bgWaitCeilingMs: 0 });
      const env = (custom as any).buildEnv.bind(custom)({
        prompt: "test",
        maxTurns: 100,
        workingDirectory: "/tmp",
      });
      expect(env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS).toBe("0");
    });
  });

  describe("agentBaseEnv", () => {
    it("passes the basics and the agent's own vars through", () => {
      const env = agentBaseEnv({
        PATH: "/usr/bin",
        HOME: "/home/a",
        LC_ALL: "en_US.UTF-8",
        PORTAL_URL: "http://localhost:3000",
        GOG_ACCOUNT: "agent@example.com",
        CLAUDE_CONFIG_DIR: "/home/a/.claude",
      });
      expect(env).toEqual({
        PATH: "/usr/bin",
        HOME: "/home/a",
        LC_ALL: "en_US.UTF-8",
        PORTAL_URL: "http://localhost:3000",
        GOG_ACCOUNT: "agent@example.com",
        CLAUDE_CONFIG_DIR: "/home/a/.claude",
      });
    });

    it("drops the portal's infrastructure and secrets", () => {
      const env = agentBaseEnv({
        PATH: "/usr/bin",
        POSTGRES_URL: "postgres://x",
        REDIS_URL: "redis://x",
        SLACK_BOT_TOKEN: "xoxb",
        TELEGRAM_BOT_TOKEN: "t",
        NOTION_INTERNAL_TOKEN: "n",
        GOOGLE_CLIENT_SECRET: "g",
        LANGFUSE_SECRET_KEY: "l",
        CLAUDECODE: "1",
      });
      expect(env).toEqual({ PATH: "/usr/bin" });
    });

    it("refuses the cloud lane's subscription token, prefix match or not", () => {
      // CLAUDE_CODE_OAUTH_TOKEN outranks the machine's own stored login and is
      // a long-lived credential for the whole account. It exists for ephemeral
      // runs (harness/secrets.json); a local run uses the machine's login.
      const env = agentBaseEnv({
        PATH: "/usr/bin",
        CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x",
        CLAUDE_CODE_OAUTH_REFRESH_TOKEN: "sk-ant-ort-x",
        CLAUDE_CONFIG_DIR: "/home/a/.claude",
      });
      expect(env).toEqual({ PATH: "/usr/bin", CLAUDE_CONFIG_DIR: "/home/a/.claude" });
    });
  });

  describe("parseOutput", () => {
    const rt = new ClaudeCodeRuntime();
    const parseOutput = (rt as any).parseOutput.bind(rt);

    it("parses valid JSON output", () => {
      const json = JSON.stringify({
        result: "Hello world",
        session_id: "sess-abc",
        structured_output: { answer: 42 },
        is_error: false,
        usage: { input_tokens: 100, output_tokens: 50 },
        total_cost_usd: 0.01,
        duration_ms: 1500,
        num_turns: 3,
      });
      const out = parseOutput(json);
      expect(out.output).toEqual({ answer: 42 });
      expect(out.sessionId).toBe("sess-abc");
      expect(out.rawText).toBe("Hello world");
      expect(out.error).toBeUndefined();
      expect(out.usage).toMatchObject({
        input_tokens: 100,
        totalCostUsd: 0.01,
        durationMs: 1500,
        numTurns: 3,
      });
    });

    it("returns error when is_error is true", () => {
      const json = JSON.stringify({
        result: "Something went wrong",
        session_id: "sess-err",
        is_error: true,
      });
      const out = parseOutput(json);
      expect(out.error).toBe("Something went wrong");
    });

    it("handles invalid JSON gracefully", () => {
      const out = parseOutput("not json at all");
      expect(out.output).toBeNull();
      expect(out.rawText).toBe("not json at all");
      expect(out.error).toBe("Failed to parse structured output from runtime");
    });

    it("handles missing optional fields", () => {
      const json = JSON.stringify({ result: "ok" });
      const out = parseOutput(json);
      expect(out.output).toBeNull();
      expect(out.sessionId).toBe("");
      expect(out.rawText).toBe("ok");
      expect(out.error).toBeUndefined();
      expect(out.usage).toBeUndefined();
    });
  });
});

describe("mcpConfigFor", () => {
  it("writes a local server as an explicitly typed stdio entry", () => {
    const config = mcpConfigFor({
      reply: { command: "node", args: ["reply.js"], env: { CADDIE_WORKSPACE: "/ws" } },
    });
    expect(config.reply).toEqual({
      type: "stdio",
      command: "node",
      args: ["reply.js"],
      env: { CADDIE_WORKSPACE: "/ws" },
    });
  });

  it("writes a hosted server as an http entry with its url and headers", () => {
    const config = mcpConfigFor({
      linear: {
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer tok" },
      },
    });
    // `type` is not optional here: the CLI reads a typeless entry as stdio and
    // skips one that has a url but no type.
    expect(config.linear).toEqual({
      type: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: "Bearer tok" },
    });
  });

  it("gives a hosted server no command, args or env to spawn with", () => {
    const entry = mcpConfigFor({
      linear: { transport: "http", url: "https://mcp.linear.app/mcp" },
    }).linear as Record<string, unknown>;
    expect(entry.command).toBeUndefined();
    expect(entry.args).toBeUndefined();
    expect(entry.env).toBeUndefined();
  });

  it("carries the credential resolved rather than as a ${VAR} for the CLI to expand", () => {
    // Claude Code expands denylisted credential variables to empty inside a
    // remote url or headers, which would mount the capability with a blank
    // bearer token. The resolver substitutes first; an unresolvable capability
    // is skipped instead.
    const entry = mcpConfigFor({
      linear: {
        transport: "http",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer real-token" },
      },
    }).linear as { headers: Record<string, string> };
    expect(entry.headers.Authorization).not.toContain("${");
  });

  it("mixes both transports in one config", () => {
    const config = mcpConfigFor({
      reply: { command: "node", args: [] },
      linear: { transport: "http", url: "https://mcp.linear.app/mcp" },
    });
    expect((config.reply as any).type).toBe("stdio");
    expect((config.linear as any).type).toBe("http");
  });
});
