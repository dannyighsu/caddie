/**
 * Agent Runtime Factory
 *
 * Creates the configured Agent Runtime based on environment/config.
 * Extensible — add new runtime types here as they become available.
 */

import type { AgentRuntime, RuntimeConfig } from "./types.js";
import { ClaudeCodeRuntime, type ClaudeCodeRuntimeOptions } from "./claude-code.js";
import { OpenCodeRuntime } from "./opencode.js";

export type { RuntimeConfig } from "./types.js";

/**
 * Create a runtime from configuration.
 * Falls back to claude-code if type is unrecognized.
 */
export function createRuntime(config: RuntimeConfig = {}): AgentRuntime {
  const runtimeType = config.type ?? process.env.AGENT_RUNTIME ?? "claude-code";

  switch (runtimeType) {
    case "claude-code":
      return new ClaudeCodeRuntime({
        claudeBinary: (config.options?.claudeBinary as string) ?? process.env.CLAUDE_BINARY,
        model: (config.options?.model as string) ?? process.env.CLAUDE_MODEL,
        effort: (config.options?.effort as string) ?? process.env.CLAUDE_EFFORT,
        timeoutMs:
          (config.options?.timeoutMs as number | undefined) ??
          (process.env.HARNESS_RUN_TIMEOUT_MS
            ? Number(process.env.HARNESS_RUN_TIMEOUT_MS)
            : undefined),
        bgWaitCeilingMs:
          (config.options?.bgWaitCeilingMs as number | undefined) ??
          (process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS
            ? Number(process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS)
            : undefined),
      });
    // Compliant mode: a provider cleared for student data, via `opencode run`.
    // Everything the allowance rests on — the model ids, the enabled providers,
    // the Bedrock whitelist — is named by the profile rather than defaulted
    // here or read from the process environment, because a default that drifts
    // is a run executing somewhere nobody chose.
    case "opencode":
      return new OpenCodeRuntime({
        opencodeBinary: (config.options?.opencodeBinary as string) ?? process.env.OPENCODE_BINARY,
        model: config.options?.model as string | undefined,
        smallModel: config.options?.smallModel as string | undefined,
        enabledProviders: config.options?.enabledProviders as string[] | undefined,
        provider: config.options?.provider as Record<string, unknown> | undefined,
        timeoutMs:
          (config.options?.timeoutMs as number | undefined) ??
          (process.env.HARNESS_RUN_TIMEOUT_MS
            ? Number(process.env.HARNESS_RUN_TIMEOUT_MS)
            : undefined),
        configDir: config.options?.configDir as string | undefined,
      });
    default:
      console.warn(
        `[Runtime] Unknown runtime type "${runtimeType}", falling back to claude-code`
      );
      return new ClaudeCodeRuntime();
  }
}
