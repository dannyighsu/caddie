/**
 * Executor Wire Protocol
 *
 * What the orchestrator sends an ephemeral executor, and what comes back.
 * Shared by the dispatcher (./remote.ts) and the in-container runner
 * (./runner.ts) so the two can't drift.
 *
 * The calls:
 *
 *   POST /run                        -> { runId }   accepted, work started
 *   GET  /run/{runId}                -> RunStatus   until status is "done"
 *   GET  /run/{runId}?awaitControl=1 -> RunStatus   the same, held open until
 *                                                   the run finishes or a
 *                                                   control call is queued
 *   POST /run/{runId}/control-results              the answers to those calls
 *
 * The last two are the control broker (MAT-161): a cloud run reaches the
 * orchestrator's control API — `reply`, `email_team` — by queueing a call that
 * the orchestrator's own poll collects, authorizes and executes, rather than by
 * the container dialling home to an API that would have to be public to be
 * reachable. See ./control-broker.ts.
 *
 * Three things travel, not one. The run itself (`input`), the environment it
 * may have (`env`), and the state the container cannot reconstruct: the session
 * transcript, the inbound files the prompt names, and — for a coding session —
 * the branch its work is on. The last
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
import type { WireAttachment } from "./attachments.js";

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
  /**
   * The inbound files this turn's prompt names, with their bytes. Carried for
   * the same reason the transcript is: they were downloaded on the
   * orchestrator and the container has no way to reach them. The runner writes
   * them into its own workspace and repoints the prompt at them. See
   * ./attachments.ts.
   */
  attachments?: WireAttachment[];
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
  /**
   * Control-API calls the run has queued and is blocked on, handed over by the
   * poll that collected them. The orchestrator executes each one and answers
   * with `POST /run/{runId}/control-results`; until it does, the tool inside
   * the container is waiting. Present on a `running` status as well as a
   * `done` one — a run that queued a call and then finished anyway (a crash, a
   * deadline) still has a tool waiting for an answer that should be a failure
   * rather than a hang.
   */
  pending?: ControlCall[];
}

/**
 * One control-API call a run inside the container is waiting on.
 *
 * `action` is a control-API action name and `payload` is whatever the tool
 * sent. Neither is trusted: the orchestrator allowlists both before anything
 * reaches the control API (./control-broker.ts). `callId` is the container's,
 * and is how the answer finds the tool that is blocked on it.
 */
export interface ControlCall {
  callId: string;
  action: string;
  payload: Record<string, unknown>;
}

/**
 * The control API's answer to one call, on its way back into the container.
 *
 * Carries the HTTP status and the parsed body rather than a success flag,
 * because the tools read the body: `email_team` reports which members it
 * reached from `{ sent, missing, failed }`. A refusal by the broker itself
 * looks the same — a status and an `{ error }` — so a tool needs no special
 * case for "the orchestrator wouldn't do that".
 */
export interface ControlResult {
  callId: string;
  status: number;
  body: unknown;
}

/** The request body of `POST /run/{runId}/control-results`. */
export interface ControlResultsRequest {
  results: ControlResult[];
}

/**
 * How long `?awaitControl=1` is held open before answering with whatever it
 * has. Short enough that no proxy between here and the container considers the
 * request stalled, long enough that a queued `reply` is collected in
 * milliseconds rather than on the next tick of the poll interval.
 */
export const CONTROL_POLL_HOLD_MS = 25_000;

/**
 * What a brokered run is told its reply target is.
 *
 * The real destination stays on the orchestrator (that is the point — see
 * ./control-broker.ts), but the `reply` tool refuses to run at all when
 * `CADDIE_REPLY_TARGET` is unset, since on the orchestrator that means a
 * scheduled or portal run with nowhere to answer. So a brokered run gets this
 * placeholder: enough for the tool to know a reply is possible, and no
 * information about who it reaches. The broker overwrites whatever comes back
 * regardless, so nothing depends on the container leaving it alone.
 */
export const BROKERED_REPLY_TARGET = { brokered: true };

/**
 * The other half of the round trip is on the result, not here: `result.branch`
 * is the branch the run's work ended on, observed from the work tree by the
 * runner (./worktree.ts) rather than reported by the agent. The dispatcher
 * passes the whole `AgentResult` back to its caller unchanged, so the
 * orchestrator persists a fact about the container's disk without needing a
 * second call to ask for it.
 */
