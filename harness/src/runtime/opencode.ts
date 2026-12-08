/**
 * opencode Runtime — the harness for a compliant run
 *
 * Invokes `opencode run` against a model served by a provider cleared for
 * student data (Amazon Bedrock under Matilda's AWS account, or Fireworks),
 * rather than Claude Code against Anthropic's API. The allowance this exists
 * for is the provider's, not the tool's: see
 * `MatildaAI/matilda` → `docs/ENGINEERING.md#coding-agents-and-student-data`,
 * which `matilda/opencode.jsonc` and `scripts/opencode.sh` implement for a
 * developer's own session. This runtime is the same setup for an agent run.
 *
 * Four things that allowance rests on are enforced here rather than left to a
 * config file on disk, because the working directory of a run is the agent's
 * own workspace and the agent can write to it:
 *
 * 1. **The configuration is supplied through the environment**, as
 *    `OPENCODE_CONFIG_CONTENT`, which opencode layers above every config file
 *    it finds (`packages/core/src/config.ts`: `above = [...content, ...]`).
 * 2. **Config discovery is switched off** — `OPENCODE_CONFIG_PROJECT_DISABLE`
 *    for the workspace's own `opencode.json` / `.opencode` / `.claude`, and
 *    `OPENCODE_CONFIG_DIR` pointed at a harness-owned directory so the host
 *    user's `~/.config/opencode/opencode.json` can't add a provider or an MCP
 *    server either. Only a root-owned system directory still applies.
 * 3. **The run gets a private server** (`--standalone`). Without it
 *    `opencode run` attaches to an already-running background server when it
 *    finds one (`packages/cli/src/services/server-connection.ts`), and that
 *    server was started by somebody else with somebody else's config — the
 *    "compliant" run would then execute on whatever provider it was built for.
 * 4. **Tool access is default-deny**, built from the same permission policy
 *    Claude Code gets as `--tools ""` / `--disallowedTools`. See
 *    `buildPermissions`.
 *
 * Known gaps, deliberate rather than overlooked:
 *
 * - **No structured output.** opencode has no `--json-schema`. A run whose
 *   agent declares an `outputSchema` still executes, and returns `output:
 *   null` with a warning; nothing silently claims to have validated.
 * - **No Chrome.** There is no analogue of `--chrome`. A run that asks for it
 *   is refused rather than run without it, so a profile has to declare the
 *   browser capability off instead of discovering it missing.
 * - **No trace hooks and no turn-limit warning.** Both reach Claude Code
 *   through its settings file; the equivalent is opencode's plugin model and
 *   isn't implemented. A compliant run is therefore not traced the way an
 *   ordinary one is.
 */

import { spawn } from "child_process";
import { mkdirSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { isHttpServer } from "./types.js";
import type {
  AgentRuntime,
  AgentRuntimeInput,
  AgentRuntimeOutput,
  MCPServerConfig,
} from "./types.js";
import { agentBaseEnv, agentToolsPath } from "./claude-code.js";
import {
  commandPolicyFor,
  parseBashRule,
  type CommandPolicy,
} from "../policy/command-policy.js";
import { DEFAULT_GRANT } from "../agent/types.js";

const DEFAULT_OPENCODE_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes, as Claude Code's

/**
 * The name of the opencode agent this runtime defines and runs as. Its own,
 * rather than overriding a built-in one, so the step ceiling and permission
 * ruleset belong to the harness and not to whatever `build` happens to mean in
 * a future release.
 */
const AGENT_NAME = "caddie";

/**
 * Every built-in tool permission action in opencode's V2 core, which is what
 * "all built-in tools" means for `disableBuiltinTools`. Taken from
 * https://opencode.ai/docs/permissions — keep it in step with that list, since
 * an action missing here is an action the deny-all rule below still covers but
 * the allow pass would not re-grant.
 */
const BUILTIN_ACTIONS = [
  "read",
  "edit",
  "glob",
  "grep",
  "shell",
  "subagent",
  "skill",
  "question",
  "webfetch",
  "websearch",
  "generate_image",
  "external_directory",
  "execute",
  "opencode_list_mcp_resources",
  "opencode_read_mcp_resource",
] as const;

/**
 * Claude Code's built-in tool names, as a capability's `disallowedTools` spells
 * them, mapped onto the opencode action that governs the same thing. A name
 * absent from here cannot be enforced, and the runtime refuses the run rather
 * than mounting a tool the policy says is denied — see `opencodeToolAction`.
 *
 * `Write` maps onto `edit`: opencode has no separate action for creating a file,
 * so denying one denies both.
 */
const BUILTIN_TOOL_ACTIONS: Record<string, string> = {
  bash: "shell",
  read: "read",
  write: "edit",
  edit: "edit",
  multiedit: "edit",
  notebookedit: "edit",
  glob: "glob",
  grep: "grep",
  task: "subagent",
  agent: "subagent",
  skill: "skill",
  webfetch: "webfetch",
  websearch: "websearch",
};

/** opencode's action for the shell tool — what Claude Code calls Bash. */
const SHELL_ACTION = "shell";

/** A permission rule in opencode's `permissions` ruleset. */
export interface OpenCodePermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "deny" | "ask";
}

/** Thrown when a run cannot be executed as the permission policy describes it. */
export class OpenCodePolicyError extends Error {}

/**
 * opencode's name for a tool, which is what a permission rule's `action`
 * matches. An MCP tool is `<server>_<tool>` with every character outside
 * `[A-Za-z0-9_-]` replaced by `_` (`packages/core/src/tool/runtime.ts`:
 * `effectiveName`), so `mcp__local-rag__delete_file` is `local-rag_delete_file`
 * — note the kept hyphen.
 *
 * Throws for a built-in tool it has no mapping for. The alternative is a run
 * that reports a denied tool and doesn't deny it, which is the failure this
 * whole runtime is supposed to make impossible.
 */
export function opencodeToolAction(claudeToolName: string): string {
  const sanitize = (part: string) => part.replace(/[^a-zA-Z0-9_-]/g, "_");
  const mcp = /^mcp__([^_].*?)__(.+)$/.exec(claudeToolName);
  if (mcp) return `${sanitize(mcp[1])}_${sanitize(mcp[2])}`;

  const builtin = BUILTIN_TOOL_ACTIONS[claudeToolName.toLowerCase()];
  if (builtin) return builtin;

  throw new OpenCodePolicyError(
    `No opencode permission action for tool "${claudeToolName}". The policy ` +
      `denies it and this runtime cannot enforce that, so the run is refused ` +
      `rather than executed with the tool available. Add it to ` +
      `BUILTIN_TOOL_ACTIONS in harness/src/runtime/opencode.ts.`
  );
}

/**
 * The run's permission ruleset: default-deny, then back on what the policy
 * actually granted.
 *
 * opencode takes the **last** matching rule (https://opencode.ai/docs/permissions),
 * so order is the mechanism:
 *
 * 1. deny everything — an MCP server or built-in tool this harness didn't put
 *    here gets no access merely by existing;
 * 2. allow the built-in tools, unless `disableBuiltinTools` (the `base-tools`
 *    permission) says otherwise;
 * 3. allow the tools of each server the launcher actually mounted;
 * 4. deny each individually disallowed tool, last, so it outranks its server's
 *    blanket allow;
 * 5. apply the run's command policy to `shell` (opencode's name for Bash),
 *    last of all, so a command-level rule outranks the blanket allow on the
 *    shell tool.
 *
 * This is the opencode counterpart of Claude Code's `--tools ""`,
 * `--disallowedTools` and `--settings` permission ruleset, and unlike the first
 * two it is default-deny rather than deny-by-subtraction.
 *
 * **`ask` becomes `deny` here.** This runtime launches with `--auto`, so there
 * is no prompt and no escalate/approve/resume loop to carry an `ask` back to a
 * human. Treating it as an allow would be the one outcome the policy never
 * intends, so it is refused instead — stricter than Claude Code, which can
 * report the denial and be resumed with an approval.
 */
export function buildPermissions(input: {
  disableBuiltinTools?: boolean;
  disallowedTools?: string[];
  mcpServers?: Record<string, MCPServerConfig>;
  commandPolicy?: CommandPolicy;
}): OpenCodePermissionRule[] {
  const rules: OpenCodePermissionRule[] = [{ action: "*", resource: "*", effect: "deny" }];

  if (!input.disableBuiltinTools) {
    for (const action of BUILTIN_ACTIONS) {
      rules.push({ action, resource: "*", effect: "allow" });
    }
  }

  for (const server of Object.keys(input.mcpServers ?? {})) {
    rules.push({
      action: `${server.replace(/[^a-zA-Z0-9_-]/g, "_")}_*`,
      resource: "*",
      effect: "allow",
    });
  }

  // Last, so a specific denial beats its server's allow above.
  for (const tool of input.disallowedTools ?? []) {
    rules.push({ action: opencodeToolAction(tool), resource: "*", effect: "deny" });
  }

  // Command-level rules, after the blanket allow on `shell`. Order within the
  // policy reproduces Claude Code's precedence, which is by effect rather than
  // by position: deny beats ask beats allow. Since opencode takes the *last*
  // matching rule, that means allow first, then ask-as-deny, then the hard
  // denials last of all, so nothing overrides them.
  if (!input.disableBuiltinTools) {
    const policy = input.commandPolicy ?? commandPolicyFor(DEFAULT_GRANT);
    for (const [effect, ruleStrings] of [
      ["allow", policy.allow],
      ["deny", policy.ask],
      ["deny", policy.deny],
    ] as const) {
      for (const rule of ruleStrings) {
        const command = parseBashRule(rule);
        if (command === null) {
          // A tool-level rule in the command policy. Claude Code applies these
          // alongside the command ones; expressing it here would mean guessing
          // at an opencode action, and guessing wrong on a deny is the failure
          // this runtime refuses to risk.
          throw new OpenCodePolicyError(
            `Command policy rule "${rule}" is not a Bash command rule, and this ` +
              `runtime has no way to express it. The run is refused rather than ` +
              `executed without it. See harness/src/policy/command-policy.ts.`
          );
        }
        rules.push({ action: SHELL_ACTION, resource: `${command}*`, effect });
      }
    }
  }

  return rules;
}

export interface OpenCodeRuntimeOptions {
  /** Path to the `opencode` binary. Defaults to "opencode" (on PATH). */
  opencodeBinary?: string;
  /**
   * The model, as `provider/model`. Required: there is no safe default, since
   * an unset model lets opencode pick one and the provider is the entire point.
   */
  model?: string;
  /**
   * The model opencode uses for titles and summaries, as `provider/model`. It
   * sees conversation text too, so the allowance covers it as much as the main
   * one — hence a declared value rather than opencode's own default.
   */
  smallModel?: string;
  /**
   * The only providers opencode may enable. Without this it enables every
   * provider it finds a key for in the environment, and its own free models
   * need no key at all.
   */
  enabledProviders?: string[];
  /**
   * Per-provider config, passed through verbatim — the region and the `us.`
   * inference-profile whitelist for `amazon-bedrock`, a `baseURL` for
   * Fireworks. Shaped as `matilda/opencode.jsonc`'s `provider` block.
   */
  provider?: Record<string, unknown>;
  /** Default wall-clock ceiling in ms. A per-run `timeoutMs` overrides it. */
  timeoutMs?: number;
  /**
   * The directory opencode treats as its global config directory
   * (`OPENCODE_CONFIG_DIR`). Defaults to a harness-owned directory under the
   * system temp dir, which exists to be *empty*: it displaces the host user's
   * `~/.config/opencode`, whose `opencode.json` would otherwise merge into
   * every run and could add a provider or an MCP server. Sessions live in
   * opencode's data directory, not this one, so resuming still works.
   */
  configDir?: string;
}

export class OpenCodeRuntime implements AgentRuntime {
  readonly name = "opencode";
  private binary: string;
  private model?: string;
  private smallModel?: string;
  private enabledProviders?: string[];
  private provider?: Record<string, unknown>;
  private timeoutMs: number;
  private configDir: string;

  constructor(options: OpenCodeRuntimeOptions = {}) {
    this.binary = options.opencodeBinary ?? "opencode";
    this.model = options.model;
    this.smallModel = options.smallModel;
    this.enabledProviders = options.enabledProviders;
    this.provider = options.provider;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENCODE_TIMEOUT_MS;
    this.configDir = options.configDir ?? join(tmpdir(), "caddie-opencode-config");
  }

  /** This run's wall-clock ceiling: the per-run value if given, else the configured default. */
  private runTimeoutMs(input: AgentRuntimeInput): number {
    return input.timeoutMs ?? this.timeoutMs;
  }

  async execute(input: AgentRuntimeInput): Promise<AgentRuntimeOutput> {
    try {
      this.assertRunnable(input);
      const config = this.buildConfig(input);
      const args = this.buildArgs(input);
      const env = this.buildEnv(input, config);

      mkdirSync(this.configDir, { recursive: true });

      if (input.outputSchema) {
        console.warn(
          "[OpenCodeRuntime] This runtime has no structured output; the run's " +
            "outputSchema is ignored and `output` will be null."
        );
      }

      const stdout = await this.spawn(
        args,
        input.workingDirectory,
        env,
        this.runTimeoutMs(input)
      );
      return parseOutput(stdout);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[OpenCodeRuntime] Execution failed: ${message}`);
      return { output: null, sessionId: "", rawText: "", error: message };
    }
  }

  /**
   * Refuse a run this runtime cannot execute as described, rather than running
   * a weaker version of it. Each of these is a property of the profile, so it
   * fails on the first run and not months later on the one that mattered.
   */
  private assertRunnable(input: AgentRuntimeInput): void {
    if (!this.model) {
      throw new OpenCodePolicyError(
        "No model configured. A compliant run has to name its model explicitly " +
          "(as provider/model) — an unset model lets opencode choose one, and " +
          "which provider serves the run is what the allowance rests on."
      );
    }
    if (input.enableChrome) {
      throw new OpenCodePolicyError(
        "This run asks for Chrome browser automation, which this runtime has no " +
          "analogue for. Declare the browser capability off in the profile " +
          "rather than running without it."
      );
    }
    if (!bedrockCredentials(process.env) && this.usesBedrock()) {
      throw new OpenCodePolicyError(
        "BEDROCK_ACCESS_KEY_ID, BEDROCK_SECRET_ACCESS_KEY and BEDROCK_REGION are " +
          "not all set. Without them opencode would sign Bedrock requests with " +
          "whatever ambient AWS credentials the host has, which is a different " +
          "account from the one the allowance covers."
      );
    }
  }

  private usesBedrock(): boolean {
    const providers = this.enabledProviders ?? [];
    return (
      providers.includes("amazon-bedrock") ||
      (this.model?.startsWith("amazon-bedrock/") ?? false)
    );
  }

  /**
   * The config for this one run. Passed to opencode as
   * `OPENCODE_CONFIG_CONTENT`, which layers above every config file, so none of
   * this can be widened by a file in the workspace or the host's home
   * directory. Arrays replace rather than merge (opencode's `mergeRecords`
   * treats a non-record as a value), so `permissions` and `enabled_providers`
   * here are the whole of each.
   */
  private buildConfig(input: AgentRuntimeInput): Record<string, unknown> {
    const mcp: Record<string, unknown> = {};
    for (const [name, server] of Object.entries(input.mcpServers ?? {})) {
      // Code Mode is opencode's default and reaches a server's tools through
      // one code-execution tool, which no per-tool permission rule can name.
      // Direct tools are what make `buildPermissions` enforceable — on both
      // transports.
      mcp[name] = isHttpServer(server)
        ? {
            type: "remote",
            url: server.url,
            headers: server.headers ?? {},
            // opencode auto-detects OAuth on a 401 and starts a dynamic
            // client registration flow. A headless run cannot finish one, so
            // a rejected token would hang instead of failing. These servers
            // authenticate by header; there is nothing to negotiate.
            oauth: false,
            enabled: true,
            codemode: false,
          }
        : {
            type: "local",
            command: [server.command, ...server.args],
            environment: server.env ?? {},
            codemode: false,
          };
    }

    const permissions = buildPermissions(input);

    return {
      $schema: "https://opencode.ai/config.json",
      model: this.model,
      ...(this.smallModel ? { small_model: this.smallModel } : {}),
      ...(this.enabledProviders ? { enabled_providers: this.enabledProviders } : {}),
      ...(this.provider ? { provider: this.provider } : {}),
      // `/share` uploads a transcript to opencode's servers, which is a
      // provider the allowance doesn't cover.
      share: "disabled",
      autoupdate: false,
      // Project config discovery is off (see buildEnv), which also takes the
      // workspace's `.claude/skills` with it, so name the path explicitly. A
      // skill is instructions; what the env vars keep out is *config*, which is
      // what decides the provider, the model and tool access.
      skills: [join(input.workingDirectory, ".claude", "skills")],
      ...(Object.keys(mcp).length > 0 ? { mcp: { servers: mcp } } : {}),
      permissions,
      agents: {
        [AGENT_NAME]: {
          mode: "primary",
          description: "A caddie harness run.",
          steps: input.maxTurns,
          permissions,
        },
      },
      default_agent: AGENT_NAME,
    };
  }

  private buildArgs(input: AgentRuntimeInput): string[] {
    const args: string[] = [
      "run",
      // A private server for this run alone. Without it `opencode run` uses an
      // already-running background server, whose config is not this one's.
      "--standalone",
      "--format", "json",
      // Honour every `deny` in the ruleset and auto-approve the rest, instead
      // of blocking on a prompt nobody is there to answer.
      "--auto",
      // Keep harness runs out of the session list a person browses.
      "--archived",
      "--agent", AGENT_NAME,
    ];

    if (this.model) args.push("--model", this.model);
    // `-s` continues the session with this id, or creates it if there is none.
    if (input.sessionId) args.push("--session", input.sessionId);
    if (input.additionalArgs) args.push(...input.additionalArgs);

    // The prompt is a positional argument, and last so a prompt that happens to
    // begin with a dash can't be read as a flag.
    args.push(input.prompt);
    return args;
  }

  /**
   * The subprocess environment. `agentBaseEnv`'s allowlist is the same one
   * Claude Code runs under, minus the two prefixes that would let opencode
   * reach a provider the allowance doesn't cover, plus this runtime's own
   * entries.
   */
  private buildEnv(
    input: AgentRuntimeInput,
    config: Record<string, unknown>
  ): Record<string, string> {
    const bedrock = bedrockCredentials(process.env);
    return {
      ...input.additionalEnv,
      ...agentToolsPath(input.harnessRoot, input.additionalEnv?.PATH),
      // Bedrock's credentials are the `inference-default` user's, whose policy
      // permits only `us.` inference profiles. They are set *after*
      // additionalEnv on purpose: the agent's own secrets include AWS keys for
      // its own commands, and those must not become the keys the run's model is
      // called with. AWS_PROFILE and AWS_SESSION_TOKEN are blanked for the same
      // reason — either would make the SDK sign as some other identity.
      ...(bedrock ?? {}),
      ...(bedrock ? { AWS_PROFILE: "", AWS_SESSION_TOKEN: "" } : {}),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      // No `opencode.json`, `.opencode`, `.agents` or `.claude` from the
      // working directory or any ancestor. The working directory is the agent's
      // own workspace: anything it could write there would otherwise configure
      // its next run.
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      // Displaces ~/.config/opencode, whose own opencode.json would merge in.
      OPENCODE_CONFIG_DIR: this.configDir,
      // The whole prompt is built by the launcher; a CLAUDE.md found on disk
      // would append instructions nothing in the harness reviewed. Skills are
      // kept, through the `skills` path in the config.
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: "1",
      HARNESS_MAX_TURNS: String(input.maxTurns),
      HARNESS_ROOT: input.harnessRoot ?? "",
    };
  }

  private spawn(
    args: string[],
    cwd: string,
    additionalEnv: Record<string, string>,
    timeoutMs: number
  ): Promise<string> {
    const logArgs = args.map((a) => (a.length > 100 ? `"${a.substring(0, 100)}..."` : a));
    console.log(`[OpenCodeRuntime] Spawning: ${this.binary} ${logArgs.join(" ")}`);
    console.log(`[OpenCodeRuntime] cwd: ${cwd}`);

    return new Promise((resolve, reject) => {
      let settled = false;
      const settle = (fn: typeof resolve | typeof reject, value: string | Error) => {
        if (!settled) {
          settled = true;
          (fn as (v: string | Error) => void)(value);
        }
      };

      const proc = spawn(this.binary, args, {
        cwd,
        env: { ...opencodeBaseEnv(process.env), ...additionalEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });

      proc.stdin.end();

      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      proc.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stderr += text;
        process.stderr.write(`[opencode] ${text}`);
      });

      const timer = setTimeout(() => {
        proc.kill();
        settle(reject, new Error(`opencode process timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const detail = stderr.trim().slice(-500) || stdout.trim().slice(-500) || "no output";
          settle(reject, new Error(`opencode process exited with code ${code}: ${detail}`));
        } else {
          settle(resolve, stdout);
        }
      });

      proc.on("error", (err) => {
        clearTimeout(timer);
        settle(reject, new Error(`Failed to spawn opencode: ${err.message}`));
      });
    });
  }
}

/**
 * What opencode inherits from the host: `agentBaseEnv`'s allowlist without
 * `ANTHROPIC_*` and `CLAUDE_*`.
 *
 * `enabled_providers` in the config is what actually confines the run to
 * cleared providers; dropping the keys as well means a misconfigured profile
 * fails to reach Anthropic rather than quietly reaching it.
 */
export function opencodeBaseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const base = agentBaseEnv(env);
  for (const key of Object.keys(base)) {
    if (key.startsWith("ANTHROPIC_") || key.startsWith("CLAUDE_")) delete base[key];
  }
  return base;
}

/**
 * The Bedrock credentials mapped onto the standard AWS names opencode reads,
 * as `matilda/scripts/opencode.sh` does for a developer's session. `undefined`
 * unless all three are set, so a partial setup is a refused run rather than a
 * request signed with something else.
 */
function bedrockCredentials(env: NodeJS.ProcessEnv): Record<string, string> | undefined {
  const id = env.BEDROCK_ACCESS_KEY_ID;
  const secret = env.BEDROCK_SECRET_ACCESS_KEY;
  const region = env.BEDROCK_REGION;
  if (!id || !secret || !region) return undefined;
  return {
    AWS_ACCESS_KEY_ID: id,
    AWS_SECRET_ACCESS_KEY: secret,
    AWS_REGION: region,
  };
}

/**
 * `opencode run --format json` writes one JSON event per line
 * (`packages/cli/src/run/noninteractive.ts`): `text` and `reasoning` parts,
 * `tool_use`, `step_start` / `step_finish` (which carry `cost` and `tokens`),
 * `error`, `retry` and `background_wait`. There is no closing summary object,
 * so the reply is the concatenation of the `text` parts — they arrive as
 * deltas — and usage is the last `step_finish`.
 *
 * Exported for tests.
 */
export function parseOutput(stdout: string): AgentRuntimeOutput {
  const lines = stdout.split("\n").filter((line) => line.trim().length > 0);
  let sessionId = "";
  let text = "";
  let error: string | undefined;
  let usage: Record<string, unknown> | undefined;
  let parsedAny = false;

  for (const line of lines) {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      continue; // A non-JSON line is opencode's own chatter, not an event.
    }
    parsedAny = true;
    if (typeof event.sessionID === "string" && event.sessionID) sessionId = event.sessionID;

    if (event.type === "text" && typeof event.part?.text === "string") {
      text += event.part.text;
    } else if (event.type === "error") {
      error = event.error?.message ?? "Unknown error";
    } else if (event.type === "step_finish") {
      usage = {
        ...(event.part?.tokens ?? {}),
        totalCostUsd: event.part?.cost,
        finishReason: event.part?.reason,
      };
    }
  }

  if (!parsedAny) {
    console.warn("[OpenCodeRuntime] No JSON events in output, treating as raw text");
    return {
      output: null,
      sessionId: "",
      rawText: stdout,
      error: "Failed to parse event stream from runtime",
    };
  }

  return { output: null, sessionId, rawText: text, error, usage };
}

export { DEFAULT_OPENCODE_TIMEOUT_MS, BUILTIN_ACTIONS };
