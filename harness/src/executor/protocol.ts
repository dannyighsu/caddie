/**
 * Executor Wire Protocol
 *
 * What the orchestrator sends an ephemeral executor, and what comes back.
 * Shared by the dispatcher (./remote.ts) and the in-container runner
 * (./runner.ts) so the two can't drift.
 *
 * Two calls, not one:
 *
 *   POST /run          -> { runId }         accepted, work started
 *   GET  /run/{runId}  -> RunStatus         until status is "done"
 *
 * Three things travel, not one. The run itself (`input`), the environment it
 * may have (`env`), and the state the container cannot reconstruct: the session
 * transcript, and — for a coding session — the branch its work is on. The last
 * two are a **round trip**. They go out on every turn and come home in the
 * result, because the container is the thing that changes them and the
 * orchestrator is the only thing that keeps them. See `SerializedAgentInput`
 * (`branch` out) and `RunStatus.result.branch` (back).
 *
 * A single long-held request would be simpler, and wrong: a run can last half
 * an hour, and anything between here and the container — a Worker, a proxy, a
 * laptop lid — will drop a connection held that long. Polling means a dropped
 * connection costs one poll, and the container keeps working either way.
 *
 * Nothing here is public: the endpoint sits behind a bearer token the install
 * configures, and the only client is the dispatcher.
 */

import type { AgentInput, AgentResult } from "../agent/types.js";
import type { SessionTranscript } from "./transcript.js";

/**
 * `AgentInput` over the wire. `now` is a `Date` in process and an ISO string in
 * JSON; making that explicit keeps the revive step honest instead of leaving a
 * string masquerading as a Date on the far side.
 *
 * Everything else travels as-is, which is how `lane` and `branch` reach the
 * container: the one picks the instance, the other tells the turn which branch
 * its work is on. Neither is derivable inside the container — the lane is the
 * orchestrator's key and the branch is on a disk that may have died — so both
 * have to be sent rather than discovered.
 */
export type SerializedAgentInput = Omit<AgentInput, "now"> & { now?: string };

export function serializeInput(input: AgentInput): SerializedAgentInput {
  const { now, ...rest } = input;
  return { ...rest, ...(now ? { now: now.toISOString() } : {}) };
}

export function reviveInput(input: SerializedAgentInput): AgentInput {
  const { now, ...rest } = input;
  return { ...rest, ...(now ? { now: new Date(now) } : {}) };
}

/** The request body of `POST /run`. */
export interface RunRequest {
  /** The run to execute, exactly as the launcher would receive it locally. */
  input: SerializedAgentInput;
  /**
   * The environment this run gets, built by the dispatcher from the install's
   * export policy (./secrets.ts). The runner materializes it as the agent's
   * `.env` inside the container, so the launcher injects it and lists its names
   * in the run context the same way it does on the orchestrator.
   */
  env: Record<string, string>;
  /**
   * The session being continued, when `input.sessionId` is set. Carried because
   * the container that produced it is gone: without this, `--resume` has
   * nothing to resume from. See ./transcript.ts.
   */
  transcript?: SessionTranscript;
}

/** The response body of `POST /run`. */
export interface RunAccepted {
  /** Opaque id to poll. Not the agent's session id. */
  runId: string;
}

/** The response body of `GET /run/{runId}`. */
export interface RunStatus {
  status: "running" | "done";
  /** Present once `status` is "done". A failed *run* is still a completed one. */
  result?: AgentResult;
  /**
   * The session transcript as it stands at the end of the run, so the
   * orchestrator can answer "what happened in that run?" and resume the
   * conversation later. Absent if the CLI wrote none.
   */
  transcript?: SessionTranscript;
}

/**
 * The other half of the round trip is on the result, not here: `result.branch`
 * is the branch the run's work ended on, observed from the work tree by the
 * runner (./worktree.ts) rather than reported by the agent. The dispatcher
 * passes the whole `AgentResult` back to its caller unchanged, so the
 * orchestrator persists a fact about the container's disk without needing a
 * second call to ask for it.
 */
