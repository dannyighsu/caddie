import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import {
  OpenCodeRuntime,
  OpenCodePolicyError,
  DEFAULT_OPENCODE_TIMEOUT_MS,
  BUILTIN_ACTIONS,
  buildPermissions,
  opencodeToolAction,
  opencodeBaseEnv,
  parseOutput,
  type OpenCodePermissionRule,
} from "./opencode.js";
import type { AgentRuntimeInput } from "./types.js";
import { bashRule, commandPolicyFor } from "../policy/command-policy.js";

const BEDROCK_ENV = {
  BEDROCK_ACCESS_KEY_ID: "AKIAEXAMPLE",
  BEDROCK_SECRET_ACCESS_KEY: "secret",
  BEDROCK_REGION: "us-east-1",
};

const COMPLIANT_OPTIONS = {
  model: "amazon-bedrock/us.anthropic.claude-sonnet-5-5",
  smallModel: "amazon-bedrock/us.zai.glm-5.3",
  enabledProviders: ["amazon-bedrock"],
  provider: { "amazon-bedrock": { options: { region: "us-east-1" } } },
};

function input(overrides: Partial<AgentRuntimeInput> = {}): AgentRuntimeInput {
  return { prompt: "hello", maxTurns: 10, workingDirectory: "/tmp/ws", ...overrides };
}

const matchesPattern = (pattern: string, value: string) =>
  new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, (c) => (c === "*" ? ".*" : `\\${c}`))}$`).test(
    value
  );

/**
 * What opencode would actually decide for a tool, given a ruleset: the *last*
 * matching rule wins (https://opencode.ai/docs/permissions), and nothing
 * matching means `ask`. Tests assert through this rather than against rule
 * positions, so they pin the decision and not the shape of the array.
 *
 * Rules with a narrower resource than `*` are skipped — this answers "what may
 * this tool do in general", and a command-level rule on `shell` is not an
 * answer to that. `decideCommand` is the one that walks those.
 */
function decide(rules: OpenCodePermissionRule[], action: string): string {
  let effect = "ask";
  for (const rule of rules) {
    if (rule.resource === "*" && matchesPattern(rule.action, action)) effect = rule.effect;
  }
  return effect;
}

describe("opencodeToolAction", () => {
  it("renames an MCP tool the way opencode does, keeping hyphens", () => {
    expect(opencodeToolAction("mcp__local-rag__delete_file")).toBe("local-rag_delete_file");
    expect(opencodeToolAction("mcp__google-gmail__get_email")).toBe("google-gmail_get_email");
  });

  it("replaces characters opencode does not allow in a tool name", () => {
    expect(opencodeToolAction("mcp__my.server__do.thing")).toBe("my_server_do_thing");
  });

  it("maps Claude Code's built-in tools onto the action that governs them", () => {
    expect(opencodeToolAction("Bash")).toBe("shell");
    expect(opencodeToolAction("Task")).toBe("subagent");
    expect(opencodeToolAction("WebFetch")).toBe("webfetch");
    // opencode has no separate action for creating a file.
    expect(opencodeToolAction("Write")).toBe("edit");
  });

  it("refuses a tool it cannot express, rather than silently not enforcing it", () => {
    expect(() => opencodeToolAction("SomeFutureTool")).toThrow(OpenCodePolicyError);
  });
});

describe("buildPermissions", () => {
  it("denies by default, so a tool the harness never mounted gets no access", () => {
    const rules = buildPermissions({});
    expect(decide(rules, "some_unmounted_server_do_thing")).toBe("deny");
  });

  it("allows the built-in tools when base-tools is granted", () => {
    const rules = buildPermissions({ disableBuiltinTools: false });
    for (const action of BUILTIN_ACTIONS) {
      expect(decide(rules, action)).toBe("allow");
    }
  });

  it("denies every built-in tool when base-tools is not granted", () => {
    const rules = buildPermissions({ disableBuiltinTools: true });
    for (const action of BUILTIN_ACTIONS) {
      expect(decide(rules, action)).toBe("deny");
    }
  });

  it("leaves MCP tools reachable when base-tools is not granted", () => {
    // The Claude Code counterpart of this: `--tools ""` disables built-ins and
    // leaves --mcp-config servers alone.
    const rules = buildPermissions({
      disableBuiltinTools: true,
      mcpServers: { reply: { command: "node", args: ["reply.js"] } },
    });
    expect(decide(rules, "shell")).toBe("deny");
    expect(decide(rules, "reply_reply")).toBe("allow");
  });

  it("allows the tools of each server the launcher mounted, and no others", () => {
    const rules = buildPermissions({
      mcpServers: {
        notion: { command: "node", args: [] },
        "local-rag": { command: "node", args: [] },
      },
    });
    expect(decide(rules, "notion_API_post_search")).toBe("allow");
    expect(decide(rules, "local-rag_query_documents")).toBe("allow");
    expect(decide(rules, "linear_save_issue")).toBe("deny");
  });

  it("denies an individually disallowed tool even though its server is mounted", () => {
    const rules = buildPermissions({
      mcpServers: { "local-rag": { command: "node", args: [] } },
      disallowedTools: ["mcp__local-rag__delete_file"],
    });
    expect(decide(rules, "local-rag_query_documents")).toBe("allow");
    expect(decide(rules, "local-rag_delete_file")).toBe("deny");
  });

  it("propagates the refusal when a disallowed tool cannot be expressed", () => {
    expect(() => buildPermissions({ disallowedTools: ["SomeFutureTool"] })).toThrow(
      OpenCodePolicyError
    );
  });
});

describe("OpenCodeRuntime", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    Object.assign(process.env, BEDROCK_ENV);
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("constructor defaults", () => {
    it("uses the default binary and timeout", () => {
      const rt = new OpenCodeRuntime();
      expect(rt.name).toBe("opencode");
      expect((rt as any).binary).toBe("opencode");
      expect((rt as any).timeoutMs).toBe(DEFAULT_OPENCODE_TIMEOUT_MS);
    });
  });

  describe("buildArgs", () => {
    const rt = new OpenCodeRuntime(COMPLIANT_OPTIONS);
    const buildArgs = (i: AgentRuntimeInput): string[] => (rt as any).buildArgs(i);

    it("always runs on a private server, so it cannot inherit another server's config", () => {
      expect(buildArgs(input())).toContain("--standalone");
    });

    it("asks for the event stream, auto-approval and an archived session", () => {
      const args = buildArgs(input());
      expect(args.slice(0, 2)).toEqual(["run", "--standalone"]);
      expect(args).toContain("--format");
      expect(args).toContain("json");
      expect(args).toContain("--auto");
      expect(args).toContain("--archived");
      expect(args).toContain("--agent");
    });

    it("names the model explicitly", () => {
      const args = buildArgs(input());
      expect(args).toContain("--model");
      expect(args).toContain("amazon-bedrock/us.anthropic.claude-sonnet-5-5");
    });

    it("continues a session with --session when one is given", () => {
      const args = buildArgs(input({ sessionId: "ses_abc" }));
      expect(args).toContain("--session");
      expect(args).toContain("ses_abc");
    });

    it("omits --session for a fresh run", () => {
      expect(buildArgs(input())).not.toContain("--session");
    });

    it("puts the prompt last, so one beginning with a dash is not read as a flag", () => {
      const args = buildArgs(input({ prompt: "--not-a-flag" }));
      expect(args[args.length - 1]).toBe("--not-a-flag");
    });
  });

  describe("buildConfig", () => {
    const rt = new OpenCodeRuntime(COMPLIANT_OPTIONS);
    const buildConfig = (i: AgentRuntimeInput): any => (rt as any).buildConfig(i);

    it("pins the model, the small model and the enabled providers", () => {
      const config = buildConfig(input());
      expect(config.model).toBe("amazon-bedrock/us.anthropic.claude-sonnet-5-5");
      // The small model sees conversation text too, so the allowance covers it.
      expect(config.small_model).toBe("amazon-bedrock/us.zai.glm-5.3");
      expect(config.enabled_providers).toEqual(["amazon-bedrock"]);
      expect(config.provider).toEqual(COMPLIANT_OPTIONS.provider);
    });

    it("disables sharing, which would upload the transcript to opencode", () => {
      expect(buildConfig(input()).share).toBe("disabled");
    });

    it("mounts MCP servers as local commands with their environment", () => {
      const config = buildConfig(
        input({
          mcpServers: {
            reply: { command: "node", args: ["reply.js", "--flag"], env: { TOKEN: "x" } },
          },
        })
      );
      expect(config.mcp.servers.reply).toMatchObject({
        type: "local",
        command: ["node", "reply.js", "--flag"],
        environment: { TOKEN: "x" },
      });
    });

    it("exposes MCP tools directly, since Code Mode is not per-tool addressable", () => {
      const config = buildConfig(
        input({ mcpServers: { reply: { command: "node", args: [] } } })
      );
      expect(config.mcp.servers.reply.codemode).toBe(false);
    });

    it("mounts a hosted MCP server as a remote server with its headers", () => {
      const config = buildConfig(
        input({
          mcpServers: {
            linear: {
              transport: "http",
              url: "https://mcp.linear.app/mcp",
              headers: { Authorization: "Bearer tok" },
            },
          },
        })
      );
      expect(config.mcp.servers.linear).toMatchObject({
        type: "remote",
        url: "https://mcp.linear.app/mcp",
        headers: { Authorization: "Bearer tok" },
        enabled: true,
        codemode: false,
      });
      expect(config.mcp.servers.linear.command).toBeUndefined();
      expect(config.mcp.servers.linear.environment).toBeUndefined();
    });

    it("turns OAuth auto-detection off on a hosted server, which a headless run cannot finish", () => {
      const config = buildConfig(
        input({
          mcpServers: {
            linear: { transport: "http", url: "https://mcp.linear.app/mcp" },
          },
        })
      );
      // opencode starts a dynamic client registration flow on a 401. There is
      // nobody to complete it, so a rejected token must fail rather than hang
      // — which is the whole of MAT-169.
      expect(config.mcp.servers.linear.oauth).toBe(false);
    });

    it("omits the mcp block entirely when nothing is mounted", () => {
      expect(buildConfig(input()).mcp).toBeUndefined();
    });

    it("names the workspace's skills directory, which discovery no longer finds", () => {
      const config = buildConfig(input({ workingDirectory: "/tmp/ws" }));
      expect(config.skills).toEqual(["/tmp/ws/.claude/skills"]);
    });

    it("carries the run's turn ceiling as the agent's step ceiling", () => {
      const config = buildConfig(input({ maxTurns: 42 }));
      expect(config.agents[config.default_agent].steps).toBe(42);
    });

    it("puts the same ruleset on the run and on its agent", () => {
      const config = buildConfig(
        input({ disallowedTools: ["mcp__local-rag__delete_file"] })
      );
      expect(config.agents[config.default_agent].permissions).toEqual(config.permissions);
    });

    // The test MAT-148 asks for: the policy's two levers have to produce no
    // such tool access, not just a comment saying they would.
    describe("the permission policy is actually enforced", () => {
      it("gives a run without base-tools no built-in tool access", () => {
        const config = buildConfig(input({ disableBuiltinTools: true }));
        for (const action of BUILTIN_ACTIONS) {
          expect(decide(config.permissions, action)).toBe("deny");
        }
      });

      it("gives a run no access to a denied capability's tools", () => {
        // `notion` is granted this run; `linear` was dropped by the policy, so
        // the launcher never mounts it.
        const config = buildConfig(
          input({ mcpServers: { notion: { command: "node", args: [] } } })
        );
        expect(decide(config.permissions, "notion_API_post_search")).toBe("allow");
        expect(decide(config.permissions, "linear_save_issue")).toBe("deny");
        expect(decide(config.permissions, "google-gmail_send_email")).toBe("deny");
      });
    });
  });

  describe("buildEnv", () => {
    const rt = new OpenCodeRuntime(COMPLIANT_OPTIONS);
    const buildEnv = (i: AgentRuntimeInput, config: object = {}): Record<string, string> =>
      (rt as any).buildEnv(i, config);

    it("passes the config through the environment, above any file on disk", () => {
      const env = buildEnv(input(), { model: "x" });
      expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT)).toEqual({ model: "x" });
    });

    it("switches off discovery of the workspace's own config", () => {
      // The working directory is the agent's workspace; it can write there.
      expect(buildEnv(input()).OPENCODE_CONFIG_PROJECT_DISABLE).toBe("1");
    });

    it("displaces the host user's global opencode config directory", () => {
      const env = buildEnv(input());
      expect(env.OPENCODE_CONFIG_DIR).toBeTruthy();
      expect(env.OPENCODE_CONFIG_DIR).not.toContain(".config/opencode");
    });

    it("keeps a CLAUDE.md on disk out of the prompt the launcher built", () => {
      expect(buildEnv(input()).OPENCODE_DISABLE_CLAUDE_CODE_PROMPT).toBe("1");
    });

    it("maps the Bedrock credentials onto the names opencode reads", () => {
      const env = buildEnv(input());
      expect(env.AWS_ACCESS_KEY_ID).toBe("AKIAEXAMPLE");
      expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
      expect(env.AWS_REGION).toBe("us-east-1");
    });

    it("blanks AWS_PROFILE and AWS_SESSION_TOKEN, which would sign as another identity", () => {
      const env = buildEnv(input());
      expect(env.AWS_PROFILE).toBe("");
      expect(env.AWS_SESSION_TOKEN).toBe("");
    });

    it("does not let the agent's own AWS secrets become the model's credentials", () => {
      // The agent's .env holds AWS keys for its own commands. Those must not
      // decide which account the run's inference is billed to and logged in.
      const env = buildEnv(
        input({
          additionalEnv: {
            AWS_ACCESS_KEY_ID: "AKIA_AGENTS_OWN",
            AWS_SECRET_ACCESS_KEY: "agents-own",
            AWS_REGION: "eu-west-1",
          },
        })
      );
      expect(env.AWS_ACCESS_KEY_ID).toBe("AKIAEXAMPLE");
      expect(env.AWS_SECRET_ACCESS_KEY).toBe("secret");
      expect(env.AWS_REGION).toBe("us-east-1");
    });

    it("still passes the agent's other secrets through for its own commands", () => {
      const env = buildEnv(input({ additionalEnv: { POSTHOG_API_KEY: "phk" } }));
      expect(env.POSTHOG_API_KEY).toBe("phk");
    });

    it("carries the harness vars a run's hooks and skills read", () => {
      const env = buildEnv(input({ maxTurns: 7, harnessRoot: "/srv/harness" }));
      expect(env.HARNESS_MAX_TURNS).toBe("7");
      expect(env.HARNESS_ROOT).toBe("/srv/harness");
    });
  });

  describe("opencodeBaseEnv", () => {
    it("drops the keys that would let opencode reach an uncleared provider", () => {
      const env = opencodeBaseEnv({
        PATH: "/usr/bin",
        HOME: "/home/a",
        ANTHROPIC_API_KEY: "sk-ant",
        ANTHROPIC_BASE_URL: "https://api.anthropic.com",
        CLAUDE_CODE_USE_BEDROCK: "1",
      });
      expect(env.PATH).toBe("/usr/bin");
      expect(env.HOME).toBe("/home/a");
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
    });

    it("still withholds the portal's own infrastructure secrets", () => {
      const env = opencodeBaseEnv({ PATH: "/usr/bin", DATABASE_URL: "postgres://x" });
      expect(env.DATABASE_URL).toBeUndefined();
    });
  });

  describe("execute refuses a run it cannot carry out as described", () => {
    const run = async (rt: OpenCodeRuntime, i: AgentRuntimeInput = input()) => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = await rt.execute(i);
      spy.mockRestore();
      return result;
    };

    it("refuses when no model is named", async () => {
      const result = await run(new OpenCodeRuntime({ enabledProviders: ["amazon-bedrock"] }));
      expect(result.error).toContain("No model configured");
      expect(result.rawText).toBe("");
    });

    it("refuses a run that asks for Chrome, which it has no analogue for", async () => {
      const result = await run(
        new OpenCodeRuntime(COMPLIANT_OPTIONS),
        input({ enableChrome: true })
      );
      expect(result.error).toContain("Chrome");
    });

    it("refuses a Bedrock run whose credentials are not all set", async () => {
      delete process.env.BEDROCK_SECRET_ACCESS_KEY;
      const result = await run(new OpenCodeRuntime(COMPLIANT_OPTIONS));
      expect(result.error).toContain("BEDROCK_ACCESS_KEY_ID");
    });

    it("refuses when a denied tool cannot be expressed as an opencode action", async () => {
      const result = await run(
        new OpenCodeRuntime(COMPLIANT_OPTIONS),
        input({ disallowedTools: ["SomeFutureTool"] })
      );
      expect(result.error).toContain("SomeFutureTool");
    });
  });
});

describe("parseOutput", () => {
  const event = (o: object) => JSON.stringify(o);

  it("joins the text deltas into the reply and reads the session id", () => {
    const stdout = [
      event({ type: "step_start", sessionID: "ses_1", part: {} }),
      event({ type: "text", sessionID: "ses_1", part: { text: "Hello" } }),
      event({ type: "text", sessionID: "ses_1", part: { text: ", world" } }),
      event({
        type: "step_finish",
        sessionID: "ses_1",
        part: { reason: "stop", cost: 0.12, tokens: { input: 10, output: 4 } },
      }),
    ].join("\n");

    expect(parseOutput(stdout)).toEqual({
      output: null,
      sessionId: "ses_1",
      rawText: "Hello, world",
      error: undefined,
      usage: { input: 10, output: 4, totalCostUsd: 0.12, finishReason: "stop" },
    });
  });

  it("surfaces an error event", () => {
    const stdout = event({ type: "error", sessionID: "ses_2", error: { message: "boom" } });
    expect(parseOutput(stdout).error).toBe("boom");
  });

  it("ignores reasoning and tool events", () => {
    const stdout = [
      event({ type: "reasoning", sessionID: "ses_3", part: { text: "thinking" } }),
      event({ type: "tool_use", sessionID: "ses_3", part: { tool: "shell" } }),
      event({ type: "text", sessionID: "ses_3", part: { text: "done" } }),
    ].join("\n");
    expect(parseOutput(stdout).rawText).toBe("done");
  });

  it("skips non-JSON chatter between events", () => {
    const stdout = ["opencode starting…", event({ type: "text", sessionID: "s", part: { text: "ok" } })].join(
      "\n"
    );
    expect(parseOutput(stdout).rawText).toBe("ok");
  });

  it("reports a parse failure rather than an empty reply when nothing is an event", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const result = parseOutput("not json at all\nnor this");
    warn.mockRestore();
    expect(result.error).toContain("Failed to parse event stream");
    expect(result.rawText).toBe("not json at all\nnor this");
  });

  it("returns no structured output, since the runtime has none", () => {
    const stdout = event({ type: "text", sessionID: "s", part: { text: "{\"a\":1}" } });
    expect(parseOutput(stdout).output).toBeNull();
  });
});

/**
 * What opencode would decide for a *command*, not just a tool: the same
 * last-match-wins walk, but matching the rule's resource against the command
 * string as well as its action against `shell`.
 */
function decideCommand(rules: OpenCodePermissionRule[], command: string): string {
  let effect = "ask";
  for (const rule of rules) {
    if (matchesPattern(rule.action, "shell") && matchesPattern(rule.resource, command)) {
      effect = rule.effect;
    }
  }
  return effect;
}

describe("buildPermissions — command policy", () => {
  it("applies the default grant's policy when the run doesn't carry one", () => {
    const rules = buildPermissions({});
    expect(decideCommand(rules, "tofu apply -auto-approve")).toBe("deny");
  });

  it("denies credential minting on an admin run", () => {
    const rules = buildPermissions({ commandPolicy: commandPolicyFor("admin") });
    expect(decideCommand(rules, "aws iam create-access-key --user-name bot")).toBe("deny");
  });

  it("lets an ordinary command through to the blanket shell allow", () => {
    const rules = buildPermissions({ commandPolicy: commandPolicyFor("admin") });
    expect(decideCommand(rules, "pnpm test")).toBe("allow");
  });

  it("turns `ask` into `deny`, since nothing here can carry a prompt to a human", () => {
    // Claude Code reports the denial and can be resumed with an approval; this
    // runtime has no such loop, so the stricter reading is the only safe one.
    const policy = commandPolicyFor("admin");
    expect(policy.ask).toContain(bashRule("tofu apply"));
    const rules = buildPermissions({ commandPolicy: policy });
    expect(decideCommand(rules, "tofu apply")).toBe("deny");
  });

  it("honours an approved command on an admin run", () => {
    const rules = buildPermissions({
      commandPolicy: commandPolicyFor("admin", [bashRule("tofu apply")]),
    });
    expect(decideCommand(rules, "tofu apply")).toBe("allow");
  });

  it("still refuses an approved command the grant denies", () => {
    const rules = buildPermissions({
      commandPolicy: commandPolicyFor("user", [bashRule("tofu apply")]),
    });
    expect(decideCommand(rules, "tofu apply")).toBe("deny");
  });

  it("applies no command rules when the run has no shell at all", () => {
    const rules = buildPermissions({
      disableBuiltinTools: true,
      commandPolicy: commandPolicyFor("admin"),
    });
    expect(rules.every((r) => r.action !== "shell" || r.resource === "*")).toBe(true);
  });

  it("refuses the run rather than dropping a rule it cannot express", () => {
    expect(() =>
      buildPermissions({ commandPolicy: { mode: "auto", allow: [], ask: [], deny: ["Read"] } })
    ).toThrow(OpenCodePolicyError);
  });
});
