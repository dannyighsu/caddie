/**
 * Agent Runtime Interfaces
 *
 * Defines the contract for agent runtime implementations.
 * The runtime encapsulates the agent loop (LLM interaction, tool execution, response generation).
 * Execution services use this interface without knowledge of the underlying engine.
 */

import type { CommandPolicy } from "../policy/command-policy.js";

export interface MCPServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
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
}

/**
 * Agent Runtime interface.
 * Implementations wrap a specific agent engine (Claude Code CLI, Codex, etc.).
 */
export interface AgentRuntime {
  readonly name: string;
  execute(input: AgentRuntimeInput): Promise<AgentRuntimeOutput>;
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
