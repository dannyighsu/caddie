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
 *                                    -> RunBusy     409: the lane is mid-turn,
 *                                                   and which run holds it
 *   POST /run/{runId}/steer          -> SteerResult inject a message into the
 *                                                   turn already running
 *   GET  /run/{runId}                -> RunStatus   until status is "done"
 *   GET  /run/{runId}?awaitControl=1 -> RunStatus   the same, held open until
 *                                                   the run finishes or a
 *                                                   control call is queued
 *   GET  /run/{runId}?partial=1      -> RunStatus   the same, with the
 *                                                   transcript as it stands
 *                                                   mid-run (MAT-181)
 *   GET  /lane/stop-reason           -> LaneStop    why this lane's container
 *                                                   last stopped, if the
 *                                                   platform recorded it
 *   POST /run/{runId}/control-results              the answers to those calls
 *
 * `POST /run/{runId}/steer` is MAT-177. A lane runs one run at a time and that
 * has not changed — two runs in one clone corrupt each other. What changed is
 * what happens to the *second message*: it used to be refused and dropped, and
 * it now goes into the run that already owns the clone, as another message in
 * the turn in flight. The 409 carries the busy run's id so the dispatcher knows
 * where to send it without a second round trip.
 *
 * The last two are the control broker (MAT-161): a cloud run reaches the
 * orchestrator's control API — `reply`, `email_team` — by queueing a call that
 * the orchestrator's own poll collects, authorizes and executes, rather than by
 * the container dialling home to an API that would have to be public to be
 * reachable. See ./control-broker.ts.
 *
 * Three things travel, not one. The run itself (`input`), the environment it
 * may have (`env`), and the state the container cannot reconstruct: the session
 * transcript, the inbound files the prompt names (on a steer as well as on a
 * run — a mid-turn message carries uploads too), and — for a coding session —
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

/**
 * The 409 body of `POST /run`: this container is already running a turn.
 *
 * `runId` is that run — the one holding the lane's single workspace — so the
 * dispatcher can steer it rather than refusing the message. It is optional on
 * the type and must be treated as optional by the reader: a runner that
 * answered the 409 between runs has nothing to name, and that case takes the
 * caller's floor (hold the message, run it next) rather than a steer.
 */
export interface RunBusy {
  error: "busy";
  runId?: string;
}

/** The request body of `POST /run/{runId}/steer`. */
export interface SteerRequest {
  /** The message to inject into the turn in flight. */
  prompt: string;
  /**
   * The inbound files *this message* names, with their bytes — the same cargo
   * `RunRequest.attachments` carries, for the same reason.
   *
   * A steer is a message like any other and can arrive with a screenshot on
   * it. Its paths are the orchestrator's, so without this the run is handed a
   * path to a disk it cannot see — which is exactly the failure attachments on
   * `POST /run` were added to end, reappearing on the one route that happens to
   * be how a mid-turn message travels. The runner materializes them and
   * rewrites the injected text before it reaches the engine.
   */
  attachments?: WireAttachment[];
}

/**
 * The answer to a steer.
 *
 * `steered: false` is a refusal, not an error: the run is between turns, or
 * finishing, or never had a live session to inject into. The dispatcher turns
 * it into the floor — hold the message, run it as the conversation's next turn
 * — so `reason` is written to be read by a person in that notice.
 */
export type SteerResult =
  | { steered: true; runId: string }
  | { steered: false; reason: string };

/** The response body of `GET /run/{runId}`. */
export interface RunStatus {
  status: "running" | "done";
  /** Present once `status` is "done". A failed *run* is still a completed one. */
  result?: AgentResult;
  /**
   * The session transcript as it stands, so the orchestrator can answer "what
   * happened in that run?" and resume the conversation later. Absent if the
   * CLI wrote none.
   *
   * Always present on a `done` status that wrote one. Present on a `running`
   * one **only when the poll asked for it** (`?partial=1`), because it is the
   * whole conversation and sending it on every five-second poll would cost a
   * megabyte a minute for a snapshot nobody reads. The orchestrator asks
   * occasionally so that a run killed mid-turn leaves a partial record rather
   * than nothing at all, which is the third of MAT-181's compounding causes.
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

/**
 * The response body of `GET /lane/stop-reason`: why the container behind this
 * lane last stopped, as the platform reported it.
 *
 * Read by the orchestrator when a run is lost, and for that one purpose. The
 * container's own `onStop` reason is the only account of *why* an instance went
 * away — a deploy replacing it, the platform reclaiming it, the process exiting
 * — and until MAT-181 it existed solely in `wrangler tail`, which means the
 * next occurrence was diagnosable only by someone who happened to be tailing
 * at the time.
 *
 * Every field is optional and the whole call is best-effort: the record lives
 * in the lane's Durable Object storage, so a lane whose container has never
 * stopped, or a runner from before this route existed, answers with nothing.
 * Nothing about a lost run depends on it.
 */
export interface LaneStop {
  /** Whatever the platform handed `onStop`, as a string. */
  reason?: string;
  /** When it stopped, epoch milliseconds. */
  at?: number;
}

/**
 * How often the orchestrator asks a running container for its transcript so
 * far (`?partial=1`).
 *
 * A compromise with one side much more expensive than the other. The poll
 * itself is every five seconds; a transcript is the entire conversation and
 * grows through the run, so snapshotting on every poll would move the same
 * megabytes twelve times a minute to improve the recency of a record that is
 * only ever read when a run dies. A minute is the most work a lost run can
 * take with it, and it is work the retry redoes anyway — what the snapshot is
 * for is the partial answer and the diagnostic trail.
 */
export const PARTIAL_TRANSCRIPT_INTERVAL_MS = 60_000;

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
 * What a brokered code-channel session is told its channel is, in
 * `CADDIE_SESSION_CHANNEL`.
 *
 * The same move as `BROKERED_REPLY_TARGET`: the `post_update` tool lists itself
 * only for a run that is a code-channel session, so a container has to be told
 * that it is one — but not which channel, which stays on the orchestrator
 * (`BrokerScope.sessionChannel`). The tool sends no channel when it sees this,
 * and the broker would drop one if it did.
 */
export const BROKERED_SESSION_CHANNEL = "brokered";

/**
 * The other half of the round trip is on the result, not here: `result.branch`
 * is the branch the run's work ended on, observed from the work tree by the
 * runner (./worktree.ts) rather than reported by the agent. The dispatcher
 * passes the whole `AgentResult` back to its caller unchanged, so the
 * orchestrator persists a fact about the container's disk without needing a
 * second call to ask for it.
 */
