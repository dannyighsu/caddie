/**
 * Claude Code CLI Runtime
 *
 * Invokes `claude` CLI in non-interactive mode (`-p`) with structured output.
 * Authenticates via the locally configured Claude Code OAuth token.
 */

import { spawn } from "child_process";
import { writeFile, unlink } from "fs/promises";
import { existsSync } from "fs";
import { delimiter, join } from "path";
import { tmpdir } from "os";
import { v4 as uuid } from "uuid";
import { commandPolicyFor, type CommandPolicy } from "../policy/command-policy.js";
import { ClaudeCodeStreamSession, resultToOutput } from "./claude-code-session.js";
import { DEFAULT_GRANT } from "../agent/types.js";
import { isHttpServer } from "./types.js";
import type {
  AgentRuntime,
  AgentRuntimeInput,
  AgentRuntimeOutput,
  AgentRuntimeSession,
  AgentRuntimeSessionInput,
  MCPServerConfig,
  SessionExitReason,
} from "./types.js";

/**
 * The `--mcp-config` payload for a run: one entry per mounted capability, in
 * Claude Code's own `mcpServers` shape.
 *
 * `type` is written explicitly on both kinds. For a hosted server it is
 * mandatory — the CLI reads a typeless entry as stdio and skips an entry that
 * has a `url` but no `type` — and writing it on stdio too keeps the two
 * branches symmetrical rather than relying on the default.
 *
 * Values are already resolved by the capability resolver, so nothing here
 * depends on the CLI's own `${VAR}` expansion. That matters for a hosted
 * server: the CLI deliberately expands a denylisted credential variable to
 * empty inside a remote `url` or `headers`, which would mount the capability
 * with a blank bearer token. The harness skips an unresolvable capability
 * instead.
 */
export function mcpConfigFor(
  servers: Record<string, MCPServerConfig>
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(servers)) {
    config[name] = isHttpServer(server)
      ? { type: "http", url: server.url, headers: server.headers }
      : {
          type: "stdio",
          command: server.command,
          args: server.args,
          env: server.env,
        };
  }
  return config;
}

/**
 * What the agent's process inherits from the host. An allowlist, not a copy of
 * `process.env`: the portal's env holds the Postgres and Redis URLs, bot tokens
 * and API keys, and a run with Bash could otherwise use them — `psql` its way
 * onto the team roster, for one. Capability servers get their own secrets
 * through `${VAR}` substitution in their JSON (see capability/mcp-resolver.ts),
 * so nothing they need has to pass through here.
 *
 * Add a name only when something the agent runs reads it and it isn't a secret
 * the portal holds for itself.
 */
const AGENT_ENV_NAMES = new Set([
  // OS and shell basics
  "PATH", "HOME", "USER", "LOGNAME", "SHELL", "TERM", "LANG", "TZ", "TMPDIR",
  // Proxies and certificates, for hosts that need them to reach anything
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "NODE_EXTRA_CA_CERTS",
  // Read by the agent's own tools, hooks and skills
  "PORTAL_URL",   // the control API, called by every egress tool and the trace hooks
  // Where `reply` and `email_team` post when the control API is not reachable
  // from here: the broker inside the container, on loopback. Set by the
  // ephemeral runner, absent on the orchestrator, and an address rather than a
  // secret — which is why it travels here and not in the agent's `.env`, where
  // the run context would list it as a credential the run holds. See
  // executor/control-broker.ts.
  "CADDIE_CONTROL_URL",
  "GOG_ACCOUNT",  // the google-workspace skill's default account
]);
const AGENT_ENV_PREFIXES = ["LC_", "XDG_", "ANTHROPIC_", "CLAUDE_"];

/**
 * Names never inherited from the host, even though a prefix above matches them.
 *
 * These are the install's *subscription* credential, minted with
 * `claude setup-token` so that a cloud run can bill the subscription rather
 * than the API (`harness/secrets.json`). The portal holds it for the ephemeral
 * lane; a run on the orchestrator authenticates with the machine's own login
 * instead. Two reasons it must not leak into a local run's environment:
 *
 * - It *outranks* the stored login, so inheriting it would quietly move every
 *   local run onto a token that expires in a year and refreshes itself never.
 * - It is a long-lived credential for the whole Claude account, and a local run
 *   has Bash.
 *
 * An install with no interactive login (a headless orchestrator) puts it in the
 * agent's own `.env`, which reaches the run as `additionalEnv` and is not
 * filtered here. That is the deliberate route; this only stops the accidental
 * one.
 */
const AGENT_ENV_DENY = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_OAUTH_REFRESH_TOKEN"]);

/** The subset of `env` a run inherits. Exported for tests. */
export function agentBaseEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    if (AGENT_ENV_DENY.has(key)) continue;
    if (AGENT_ENV_NAMES.has(key) || AGENT_ENV_PREFIXES.some((p) => key.startsWith(p))) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Built-in tools auto-approved on every run that is allowed built-in tools at
 * all (`base-tools`). Whether the run has them is the permission policy's call,
 * made in the launcher; the `auto` classifier should not get a second vote.
 *
 * Bash is not here, and must not be: the command policy narrows it, and a
 * blanket allow would undo that. Nor is any tool the harness strips with
 * `--disallowedTools` — a removed tool has nothing left to approve.
 */
const ALWAYS_ALLOWED_TOOLS = [
  "Read", "Write", "Edit", "NotebookEdit",
  "Glob", "Grep",
  "WebFetch", "WebSearch",
  "TodoWrite", "Task", "Skill",
  "BashOutput", "KillShell", "ExitPlanMode",
];

/**
 * Per-turn wall-clock ceiling. A turn that exceeds it has its process killed.
 *
 * An hour rather than half of one: a cloud coding turn clones the repo, reads
 * itself in and then does real work, and a refactor that is going fine at
 * minute 29 should not be killed for it. A turn's work is secured on its branch
 * either way (the runner pushes after every container turn), so the cost of a
 * kill is the answer, not the code — but an answer is what the person asked
 * for. Decided with Danny on 2026-12-07 on MAT-164.
 *
 * Three figures move together, and this is the smallest of them: the
 * dispatcher's polling ceiling (`DEFAULT_RUN_CEILING_MS` in
 * `executor/remote.ts`) has to outlast it so a run's own timeout is reported
 * rather than the poll giving up first, and the run ledger's lease
 * (`DEFAULT_LEASE_MS` in `portal/lib/job-ledger.ts`) has to outlast it so a
 * long-but-alive run isn't reaped as orphaned.
 */
const DEFAULT_TIMEOUT_MS = 60 * 60 * 1000; // 60 minutes

/**
 * How long a live session may sit idle before it is shut down.
 *
 * This is the window in which a follow-up message steers or continues the same
 * Claude conversation in the same process. Past it the process exits and the
 * next message re-opens the session with `--resume`, which costs a cold start
 * and a prompt re-read but loses no history.
 *
 * Five minutes covers "the user sends a correction right after their first
 * message", which is the case MAT-155 is about, without leaving a subprocess
 * holding the run's whole environment open for the rest of the day.
 */
const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

/**
 * Put the agent's Python venv (`make agent-tools` → harness/.agent-venv) first
 * on PATH, so `python3` in a run is the one with pypdf and friends installed.
 * System pip refuses installs under PEP 668, which is why it's a venv at all.
 * Returns nothing when the venv hasn't been built — the run just gets the
 * host's PATH, as before.
 */
export function agentToolsPath(
  harnessRoot: string | undefined,
  basePath: string | undefined,
): { PATH?: string } {
  if (!harnessRoot) return {};
  const venvBin = join(harnessRoot, ".agent-venv", "bin");
  if (!existsSync(venvBin)) return {};
  const rest = basePath ?? process.env.PATH ?? "";
  return { PATH: rest ? `${venvBin}${delimiter}${rest}` : venvBin };
}

export interface ClaudeCodeRuntimeOptions {
  /** Path to the `claude` binary. Defaults to "claude" (on PATH). */
  claudeBinary?: string;
  /** Model to use (e.g., "claude-opus-5-5"). If omitted, uses Claude Code default. */
  model?: string;
  /**
   * Reasoning effort level (low | medium | high | xhigh | max). If omitted,
   * uses the model's default effort. If the model doesn't support the given
   * level, Claude Code falls back to the highest supported level at or below it.
   */
  effort?: string;
  /**
   * Default wall-clock ceiling in ms for a run. Defaults to
   * `DEFAULT_TIMEOUT_MS` (60 minutes). A per-run `timeoutMs` on the execute
   * input overrides it, which is how a profile gets a longer ceiling than the
   * install's default.
   */
  timeoutMs?: number;
  /**
   * How long (ms) the CLI waits in print mode for still-running background
   * Bash tasks to finish before terminating them. Maps to the CLI's
   * CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS env var. `0` waits indefinitely.
   * Defaults to the run's effective timeout, so background tasks get the full
   * process budget instead of the CLI's built-in 600s ceiling.
   */
  bgWaitCeilingMs?: number;
}

export class ClaudeCodeRuntime implements AgentRuntime {
  readonly name = "claude-code";
  private binary: string;
  private model?: string;
  private effort?: string;
  private timeoutMs: number;
  private bgWaitCeilingMs?: number;

  constructor(options: ClaudeCodeRuntimeOptions = {}) {
    this.binary = options.claudeBinary ?? "claude";
    this.model = options.model;
    this.effort = options.effort;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    // Left undefined when not configured so it can track the *run's* timeout
    // rather than the construction-time default — the runtime is built once per
    // process and shared by runs with different ceilings.
    this.bgWaitCeilingMs = options.bgWaitCeilingMs;
  }

  /** This run's wall-clock ceiling: the per-run value if given, else the configured default. */
  private runTimeoutMs(input: AgentRuntimeInput | AgentRuntimeSessionInput): number {
    return input.timeoutMs ?? this.timeoutMs;
  }

  async execute(input: AgentRuntimeInput): Promise<AgentRuntimeOutput> {
    const args = this.buildArgs(input);
    let mcpConfigPath: string | null = null;

    try {
      // If MCP servers are configured, write a temp config file
      if (input.mcpServers && Object.keys(input.mcpServers).length > 0) {
        mcpConfigPath = join(tmpdir(), `harness-mcp-${uuid()}.json`);
        await writeFile(
          mcpConfigPath,
          JSON.stringify({ mcpServers: mcpConfigFor(input.mcpServers) })
        );
        args.push("--mcp-config", mcpConfigPath);
      }

      const env = this.buildEnv(input);
      const stdout = await this.spawn(
        args,
        input.workingDirectory,
        env,
        this.runTimeoutMs(input)
      );
      return this.parseOutput(stdout);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[ClaudeCodeRuntime] Execution failed: ${message}`);
      return {
        output: null,
        sessionId: "",
        rawText: "",
        error: message,
      };
    } finally {
      if (mcpConfigPath) {
        await unlink(mcpConfigPath).catch(() => {});
      }
    }
  }

  /**
   * The CLI invocation for a run.
   *
   * `mode: "stream"` is the live-session form: the prompt is not an argument
   * (it arrives on stdin as JSON), output is a newline-delimited event stream
   * instead of one JSON blob, and `--replay-user-messages` echoes each message
   * back so the caller can see its injection was accepted. Everything else —
   * permissions, settings, tools, MCP — is identical, deliberately: a steered
   * turn must not be able to reach further than a one-shot run.
   */
  /**
   * Open a live session: the same run configuration as `execute`, but with the
   * process held open so later messages become later turns — or steer the turn
   * in flight — instead of starting a second agent.
   *
   * The MCP config file is kept for the whole session rather than unlinked
   * after one turn, since the CLI re-reads it when a server restarts; it is
   * removed when the session exits.
   */
  async openSession(input: AgentRuntimeSessionInput): Promise<AgentRuntimeSession> {
    const args = this.buildArgs(input, "stream");
    let mcpConfigPath: string | null = null;

    if (input.mcpServers && Object.keys(input.mcpServers).length > 0) {
      mcpConfigPath = join(tmpdir(), `harness-mcp-${uuid()}.json`);
      await writeFile(
        mcpConfigPath,
        JSON.stringify({ mcpServers: mcpConfigFor(input.mcpServers) })
      );
      args.push("--mcp-config", mcpConfigPath);
    }

    const session = new ClaudeCodeStreamSession({
      binary: this.binary,
      args,
      cwd: input.workingDirectory,
      env: { ...agentBaseEnv(process.env), ...this.buildEnv(input) },
      turnTimeoutMs: this.runTimeoutMs(input),
      idleTimeoutMs: input.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      onExit: (reason) => {
        if (mcpConfigPath) void unlink(mcpConfigPath).catch(() => {});
        input.onExit?.(reason);
      },
    });

    try {
      // A session that never reports a session id never started; fail here
      // rather than handing back an object whose every `send()` will reject.
      await session.ready();
    } catch (err) {
      if (mcpConfigPath) await unlink(mcpConfigPath).catch(() => {});
      throw err;
    }
    return session;
  }

  private buildArgs(
    input: AgentRuntimeInput | AgentRuntimeSessionInput,
    mode: "once" | "stream" = "once"
  ): string[] {
    const args: string[] = mode === "stream"
      ? [
          "-p",
          "--input-format", "stream-json",
          "--output-format", "stream-json",
          // Required by the CLI for stream-json output in print mode.
          "--verbose",
          // Echo injected messages back on stdout, so a steer that was
          // accepted is observable rather than inferred.
          "--replay-user-messages",
        ]
      : [
          "-p", (input as AgentRuntimeInput).prompt,
          "--output-format", "json",
        ];
    args.push(
      "--max-turns", String(input.maxTurns),
      // Only the servers the harness mounts via --mcp-config. Without this the
      // CLI also loads the host's own MCP servers — including claude.ai
      // connectors (e.g. Google Drive) tied to the logged-in account — which
      // bypass the capability/permission policy entirely.
      "--strict-mcp-config",
      // Nobody is at a terminal, so nobody can answer a prompt: anything the
      // ruleset or the classifier won't auto-approve is denied and reported
      // back to the agent, which is what makes the escalate/approve/resume loop
      // possible. This replaced --dangerously-skip-permissions (MAT-151) — with
      // that flag the declarative rules below were ignored entirely.
      "--permission-prompts", "none"
    );

    const policy = input.commandPolicy ?? commandPolicyFor(DEFAULT_GRANT);
    args.push("--permission-mode", policy.mode);
    args.push("--settings", JSON.stringify(this.settingsFor(policy, input)));

    if (input.outputSchema) {
      args.push("--json-schema", JSON.stringify(input.outputSchema));
    }

    if (input.sessionId) {
      args.push("--resume", input.sessionId);
    }

    if (this.model) {
      args.push("--model", this.model);
    }

    if (this.effort) {
      args.push("--effort", this.effort);
    }

    if (input.enableChrome) {
      args.push("--chrome");
    }

    if (input.disableBuiltinTools) {
      // Empty tool list disables all built-in tools; MCP tools (mounted via
      // --mcp-config) are governed separately and unaffected.
      args.push("--tools", "");
    }

    if (input.disallowedTools?.length) {
      // Removes the tools from the run outright, rather than only from
      // auto-approval. A settings.json deny rule would also bite now that runs
      // are no longer launched with --dangerously-skip-permissions, but
      // removing the tool is the stronger statement and leaves nothing for the
      // classifier to adjudicate.
      args.push("--disallowedTools", input.disallowedTools.join(","));
    }

    if (input.additionalArgs) {
      args.push(...input.additionalArgs);
    }

    return args;
  }

  /**
   * The `--settings` payload for a run: its command ruleset, plus blanket
   * allows for everything the *capability* policy already decided this run may
   * have.
   *
   * Those allows matter. `auto` mode would otherwise send the built-in file
   * tools and every mounted MCP tool back through the classifier, which has no
   * view of the permission grid and would re-adjudicate decisions the launcher
   * already made — a run losing `reply` to a classifier judgement is a run that
   * executes and then says nothing. Bash is deliberately absent: narrowing it
   * is the entire point of the command policy.
   *
   * Passed as a JSON string rather than a temp file so there is no file to
   * clean up and nothing on disk for the run itself to edit.
   */
  private settingsFor(
    policy: CommandPolicy,
    input: AgentRuntimeInput | AgentRuntimeSessionInput
  ): Record<string, unknown> {
    const allow = [...policy.allow];
    if (!input.disableBuiltinTools) allow.push(...ALWAYS_ALLOWED_TOOLS);
    for (const server of Object.keys(input.mcpServers ?? {})) {
      allow.push(`mcp__${server}`);
    }
    return {
      permissions: { allow, ask: policy.ask, deny: policy.deny },
    };
  }

  private buildEnv(input: AgentRuntimeInput | AgentRuntimeSessionInput): Record<string, string> {
    return {
      ...input.additionalEnv,
      ...agentToolsPath(input.harnessRoot, input.additionalEnv?.PATH),
      // Let background Bash tasks run for the full process budget instead of
      // the CLI's built-in 600s ceiling before print mode terminates them.
      CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(
        this.bgWaitCeilingMs ?? this.runTimeoutMs(input)
      ),
      HARNESS_MAX_TURNS: String(input.maxTurns),
      HARNESS_ROOT: input.harnessRoot ?? "",
    };
  }

  private spawn(
    args: string[],
    cwd: string,
    additionalEnv: Record<string, string> | undefined,
    timeoutMs: number
  ): Promise<string> {
    // Log the command being run (redact prompt content for brevity)
    const logArgs = args.map((a, i) =>
      args[i - 1] === "-p" && a.length > 100 ? `"${a.substring(0, 100)}..."` : a
    );
    console.log(`[ClaudeCodeRuntime] Spawning: ${this.binary} ${logArgs.join(" ")}`);
    console.log(`[ClaudeCodeRuntime] cwd: ${cwd}`);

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
        env: { ...agentBaseEnv(process.env), ...additionalEnv },
        stdio: ["pipe", "pipe", "pipe"],
      });

      // Close stdin immediately to prevent "no stdin data" warning
      proc.stdin.end();

      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });

      proc.stderr.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        stderr += text;
        process.stderr.write(`[claude] ${text}`);
      });

      // Timeout
      const timer = setTimeout(() => {
        proc.kill();
        settle(reject, new Error(`claude process timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      proc.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) {
          const detail = stderr.trim().slice(-500) || stdout.trim().slice(-500) || "no output";
          settle(reject, new Error(`claude process exited with code ${code}: ${detail}`));
        } else {
          settle(resolve, stdout);
        }
      });

      proc.on("error", (err) => {
        clearTimeout(timer);
        settle(reject, new Error(`Failed to spawn claude: ${err.message}`));
      });
    });
  }

  private parseOutput(stdout: string): AgentRuntimeOutput {
    try {
      return resultToOutput(JSON.parse(stdout));
    } catch {
      console.warn("[ClaudeCodeRuntime] Failed to parse JSON output, treating as raw text");
      return {
        output: null,
        sessionId: "",
        rawText: stdout,
        error: "Failed to parse structured output from runtime",
      };
    }
  }
}

export { DEFAULT_TIMEOUT_MS, DEFAULT_IDLE_TIMEOUT_MS };
