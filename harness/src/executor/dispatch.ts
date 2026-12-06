/**
 * Dispatch
 *
 * Chooses the executor for a run and hands the run to it. One chokepoint, so
 * every entry point (inbound channels, the console, the control API, the
 * scheduler) gets the same decision from the same place.
 *
 * The decision is small on purpose — `input.executor`, else the profile, else
 * the agent, else `persistent`. Everything that makes it safe lives elsewhere:
 * placement refuses a run whose capabilities can't survive the move
 * (./placement.ts), and the secret policy decides what travels (./secrets.ts).
 *
 * There is deliberately no fallback. A profile that asks for `ephemeral` on an
 * install with no executor endpoint configured *fails*, loudly, rather than
 * running on the orchestrator anyway: running cloud work locally is the one
 * outcome nobody asked for, and a silent substitution is how an install ends up
 * believing it has a cloud lane it has never actually used.
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import type { AgentConfig, AgentInput, AgentResult } from "../agent/types.js";
import { DEFAULT_EXECUTOR, type ExecutorClass } from "./types.js";

/** Anything that can run an `AgentInput`. The launcher is one; a remote is another. */
export interface RunDispatcher {
  launch(input: AgentInput): Promise<AgentResult>;
}

/**
 * The executor a run is placed on: the pin (stickiness) wins, then the
 * profile, then the agent, then the default.
 */
export function effectiveExecutor(
  agent: Pick<AgentConfig, "executor" | "profiles">,
  profileName?: string,
  pinned?: ExecutorClass
): ExecutorClass {
  if (pinned) return pinned;
  const profile = profileName ? agent.profiles?.[profileName] : undefined;
  return profile?.executor ?? agent.executor ?? DEFAULT_EXECUTOR;
}

export interface DispatchConfig {
  /** The agent definition directory, for reading agent.json. */
  agentDir: string;
  /** Runs placed on `persistent`: the in-process launcher. */
  persistent: RunDispatcher;
  /**
   * Runs placed on `ephemeral`. Omit on an install with no executor endpoint —
   * such runs then fail with a reason naming what's missing.
   */
  ephemeral?: RunDispatcher;
}

/** Why an ephemeral run can't go anywhere. Stated once, used in the result. */
const NO_EPHEMERAL_EXECUTOR =
  "This run asked for the \"ephemeral\" executor, but no ephemeral executor is " +
  "configured on this install. Set EXECUTOR_ENDPOINT (and EXECUTOR_TOKEN) to a " +
  "deployed runner — see containers/README.md — or change the profile's " +
  "executor to \"persistent\".";

/**
 * Create the dispatcher. `launch` has the same shape as the launcher's, so
 * callers don't know or care which machine their run went to.
 */
export function createDispatcher(config: DispatchConfig): RunDispatcher {
  const { agentDir, persistent, ephemeral } = config;

  async function launch(input: AgentInput): Promise<AgentResult> {
    let executor: ExecutorClass = input.executor ?? DEFAULT_EXECUTOR;
    if (!input.executor) {
      try {
        const agent = JSON.parse(
          await readFile(resolve(agentDir, "agent.json"), "utf-8")
        ) as AgentConfig;
        executor = effectiveExecutor(agent, input.profile);
      } catch (err) {
        // An unreadable agent.json fails the run inside the launcher a moment
        // later, with a better message than anything this could invent. Placing
        // it on the default executor keeps that the single failure.
        console.warn(
          `[Dispatch] Couldn't read agent.json to resolve the executor ` +
            `(${err instanceof Error ? err.message : err}) — assuming "${DEFAULT_EXECUTOR}".`
        );
      }
    }

    if (executor === "ephemeral") {
      if (!ephemeral) {
        console.error(`[Dispatch] ${NO_EPHEMERAL_EXECUTOR}`);
        return {
          success: false,
          output: null,
          rawText: "",
          sessionId: input.sessionId ?? "",
          error: NO_EPHEMERAL_EXECUTOR,
          executor,
        };
      }
      console.log(
        `[Dispatch] Profile "${input.profile ?? "(base)"}" -> ephemeral executor`
      );
      const result = await ephemeral.launch(input);
      return { ...result, executor };
    }

    const result = await persistent.launch(input);
    return { ...result, executor };
  }

  return { launch };
}
