/**
 * Agent Runtime Interfaces
 *
 * Defines the contract for agent runtime implementations.
 * The runtime encapsulates the agent loop (LLM interaction, tool execution, response generation).
 * Execution services use this interface without knowledge of the underlying engine.
 */

import type { CommandPolicy } from "../policy/command-policy.js";

/**
 * A capability's MCP server as the runtime mounts it. Two transports, because
 * servers come in two kinds and wrapping one in the other is what MAT-169 was:
 *
 * - **stdio** — a local process the runtime spawns and speaks to over its pipes.
 * - **http** — a hosted server the runtime dials directly over streamable HTTP,
 *   authenticating with a header.
 *
 * Both runtimes speak remote MCP natively, so a hosted server is never wrapped
 * in a local proxy process (`mcp-remote` and the like). A proxy whose job is to
 * negotiate OAuth cannot complete that negotiation in a headless run: it sits
 * in it until the connect timeout and takes the capability down with it, and a
 * capability that fails to connect is indistinguishable from one that was never
 * configured. Dial the endpoint instead.
 */
export type MCPServerConfig = MCPStdioServerConfig | MCPHttpServerConfig;

/** A local server process, spoken to over stdio. */
export interface MCPStdioServerConfig {
  transport?: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * A hosted server, dialed over streamable HTTP. `headers` carries the
 * credential already resolved — the harness substitutes `${VAR}` itself rather
 * than leaving it to the runtime, so a missing credential skips the capability
 * instead of mounting it with a literal `${VAR}` as its bearer token.
 */
export interface MCPHttpServerConfig {
  transport: "http";
  url: string;
  headers?: Record<string, string>;
}

/** Narrow a server config to the hosted kind. */
export function isHttpServer(server: MCPServerConfig): server is MCPHttpServerConfig {
  return server.transport === "http";
}

export interface AgentRuntimeInput {
  /** The full task prompt including persona, context, and instructions. */
  prompt: string;
  /** JSON Schema for the expected structured output. Optional for conversational mode. */
  outputSchema?: Record<string, unknown>;
  /** Maximum agent loop iterations before forced termination. */
  maxTurns: number;
  /**
   * Wall-clock ceiling in ms for this run. Omit to use the runtime's own
   * default. This is a hard kill, not a graceful wind-down: a run that hits it
   * dies mid-turn with no reply sent and no state written, so it has to be at
   * least as long as the slowest work the agent is asked to do inline.
   */
  timeoutMs?: number;
  /** The directory the agent operates in. */
  workingDirectory: string;
  /** If provided, resume a previous session instead of starting a new one. */
  sessionId?: string;
  /** MCP server configurations for capabilities. */
  mcpServers?: Record<string, MCPServerConfig>;
  /** Whether to enable Chrome browser automation. */
  enableChrome?: boolean;
  /**
   * If true, disable ALL built-in Claude Code tools (Bash, Read, Write, Edit,
   * WebFetch, ...) for this run. MCP tools (mounted via mcpServers) are
   * unaffected. Driven by the `base-tools` permission for the run's trust tier.
   */
  disableBuiltinTools?: boolean;
  /**
   * Fully qualified tool names (e.g. `mcp__local-rag__delete_file`) removed from
   * this run entirely. Comes from capabilities' `disallowedTools`.
   */
  disallowedTools?: string[];
  /**
   * Which commands this run may issue with the Bash tool it was given, derived
   * from the run's grant (`commandPolicyFor`). Tool-level permissions can't
   * distinguish an `admin` run from a `user` one, because Bash can reach
   * anything on the box; this is what narrows it.
   *
   * Omit and the runtime applies the default grant's policy — never an
   * unrestricted run. Each runtime enforces it in its own terms, and a runtime
   * that cannot express a denial refuses the run rather than dropping it; see
   * docs/PERMISSIONS.md and docs/RUNTIMES.md.
   */
  commandPolicy?: CommandPolicy;
  /** Absolute path to the harness root directory (for hook scripts). */
  harnessRoot?: string;
  /** Runtime-specific additional arguments (escape hatch). */
  additionalArgs?: string[];
  /** Additional environment variables for the subprocess. */
  additionalEnv?: Record<string, string>;
}

export interface AgentRuntimeOutput {
  /** Structured output matching the provided schema, or null on failure. */
  output: Record<string, unknown> | null;
  /** Session identifier for this execution, usable for resumption. */
  sessionId: string;
  /** The agent's full text response. */
  rawText: string;
  /** Error description if the execution failed. */
  error?: string;
  /** Token usage and cost metadata from the runtime, if available. */
  usage?: Record<string, unknown>;
  /**
   * MCP servers the engine itself reported it could not connect, by the name
   * the harness mounted them under. Only a runtime that exposes its own connect
   * status fills this — the Claude Code live session reads it from the CLI's
   * `init` event — so absence means "not reported", not "all connected".
   */
  mcpFailures?: MCPServerFailure[];
}

/** One MCP server the engine was given but did not connect. */
export interface MCPServerFailure {
  /** The server's name in the mount config, which is the capability name. */
  name: string;
  /** The engine's own status word for it (`failed`, `needs-auth`, ...). */
  status: string;
}

/**
 * Agent Runtime interface.
 * Implementations wrap a specific agent engine (Claude Code CLI, Codex, etc.).
 */
export interface AgentRuntime {
  readonly name: string;
  execute(input: AgentRuntimeInput): Promise<AgentRuntimeOutput>;
  /**
   * Open a live, multi-turn session instead of running one prompt to
   * completion. The process stays up between turns, so a message that arrives
   * while a turn is in flight *steers that turn* rather than starting a second
   * run of the agent (MAT-155).
   *
   * Optional: a runtime whose engine has no streaming input omits it, and the
   * caller falls back to `execute`. Check for it before calling — don't assume
   * every runtime can hold a session open.
   */
  openSession?(input: AgentRuntimeSessionInput): Promise<AgentRuntimeSession>;
}

/** Opening a session takes everything a run takes, minus the first prompt. */
export type AgentRuntimeSessionInput = Omit<AgentRuntimeInput, "prompt"> & {
  /**
   * How long (ms) the process may sit with no turn in flight before it is shut
   * down. A session is a held-open subprocess with the run's whole environment
   * in it, so this is the knob that stops one lingering indefinitely. Omit for
   * the runtime's default.
   */
  idleTimeoutMs?: number;
  /** Called once the process has exited, however it exited. */
  onExit?: (reason: SessionExitReason) => void;
};

export type SessionExitReason =
  /** `close()` was called, or the idle timeout elapsed. */
  | "closed"
  /** A turn exceeded the wall-clock ceiling and the process was killed. */
  | "turn-timeout"
  /** The process died on its own — crash, OOM, the engine giving up. */
  | "died"
  /**
   * `close({ interrupt: true })`: the owner stopped the process mid-turn because
   * its host is shutting down. Any turn in flight rejects rather than finishing.
   */
  | "interrupted";

/** How to close a session. */
export interface SessionCloseOpts {
  /**
   * Stop *now*, mid-turn if need be. A plain `close()` ends stdin and lets the
   * engine finish what it is doing, which is right between turns and useless
   * when the host is going away: a turn in flight can run for many minutes
   * more. With this set the process is signalled immediately (`SIGTERM`, then
   * `SIGKILL` if it lingers) and a turn in flight rejects.
   */
  interrupt?: boolean;
}

/**
 * A live agent session. One subprocess, many turns.
 *
 * The contract that makes steering work: `send()` while `busy` is true does
 * **not** queue a second run. The text is injected into the turn already in
 * flight, and both callers' promises settle on that turn's result. The engine
 * picks the message up at its next tool boundary, which is exactly how
 * interactive steering behaves.
 */
export interface AgentRuntimeSession {
  /** The engine's session id, available once the session has initialized. */
  readonly sessionId: string;
  /** True while a turn is in flight. A `send()` now is a steer, not a new turn. */
  readonly busy: boolean;
  /** True once the process has exited; every later `send()` rejects. */
  readonly closed: boolean;
  /**
   * Deliver a user message. Resolves with the result of the turn it lands in:
   * a new turn when idle, the in-flight turn when `busy`.
   */
  send(prompt: string): Promise<AgentRuntimeOutput>;
  /** Shut the session down. Idempotent. */
  close(opts?: SessionCloseOpts): Promise<void>;
}

/**
 * How to build a runtime. Lives here rather than in the factory so an agent
 * profile can name one (`AgentProfile.runtime`) without importing the factory.
 */
export interface RuntimeConfig {
  /** Runtime type identifier. Defaults to "claude-code". */
  type?: string;
  /** Runtime-specific options. */
  options?: Record<string, unknown>;
}

/**
 * Builds a runtime from config. `createRuntime` is the implementation; the
 * launcher takes one so a run whose profile names a runtime gets that one
 * instead of the process-wide default.
 */
export type RuntimeFactory = (config: RuntimeConfig) => AgentRuntime;
