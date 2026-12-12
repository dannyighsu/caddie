/**
 * Discarding a closed coding session's saved disk state.
 *
 * A cloud lane's disk is saved to R2 at the end of every turn and restored on
 * the next cold start (MAT-194; harness/src/executor/lane-state.ts). An archive
 * is hundreds of megabytes to over a gigabyte, and once the session is closed
 * nothing will ever restore it — its channel is archived, and work that starts
 * again on the ticket opens a new session in a new lane. So when a session's
 * channel is archived, its lane's archive is deleted, rather than left for the
 * bucket's three-day lifecycle rule.
 *
 * **Where it is called.** Both ways a session's channel is archived:
 * `flushArchive` (./session-close), when a session that closed itself has had
 * its closing turn's answer delivered (or the sweep finishes that for it), and
 * `closeSlackSession` (./sessions) without `deferArchive`, the orchestrator's
 * override. Not from `closeSession` in ./live-sessions: that is the stop button
 * and the idle shutdown of a held-open process, after which the conversation
 * carries on — deleting its lane's state there would cost its next turn a
 * re-clone for nothing.
 *
 * **Never while the lane may still be used.** The lane is the conversation id
 * (`AgentInput.lane`, set in ./messaging and ./portal-run). Nothing is
 * discarded while a message is queued for the lane or held to run as its next
 * turn; and on the override — which can archive a session whatever it is doing
 * — nothing while a turn is running in it either. The self-close path does not
 * wait for the closing turn itself: that turn's answer has just been delivered
 * and it is the turn that asked to close. Its container is still uploading its
 * last save when this runs, which is why the Worker leaves a closed marker that
 * refuses that save rather than relying on the order of the two.
 *
 * **Best-effort, never fatal.** The close has already happened by the time this
 * runs. A discard that fails, or an install without an ephemeral executor, is
 * logged and the caller carries on; the lifecycle rule still removes the
 * archive within about three days. Sessions opened as threads
 * (`codeChannel: false`) never close and rely on that rule entirely.
 */

import type { DiscardLaneStateOutcome } from "@caddie/harness";

export type LaneDiscardResult = "discarded" | "skipped" | "failed";

export interface LaneDiscardDeps {
  /** The executor to ask, or null on an install without one. Defaults to the env. */
  executor?: () => { endpoint: string; token: string } | null;
  /** The conversation id — which is the lane — of a code channel, or null. */
  laneOf?: (externalId: string) => Promise<string | null>;
  /** Whether anything may still run in this lane: a queued or held turn. */
  pendingIn?: (externalId: string, lane: string) => Promise<boolean>;
  /** Whether a turn is running in this conversation now. Asked only on the override. */
  runningIn?: (externalId: string) => Promise<boolean>;
  /** The Worker call. */
  discard?: (endpoint: string, token: string, lane: string) => Promise<DiscardLaneStateOutcome>;
}

const realExecutor = () => {
  const endpoint = process.env.EXECUTOR_ENDPOINT;
  const token = process.env.EXECUTOR_TOKEN;
  return endpoint && token ? { endpoint, token } : null;
};

const realLaneOf = async (externalId: string) =>
  (await (await import("./db.ts")).getConversationByExternalId(externalId))?.id ?? null;

const realPendingIn = async (externalId: string, lane: string) => {
  const { laneQueueLength } = await import("./lane-gate.ts");
  const { heldTurnCount } = await import("./pending-turns.ts");
  return laneQueueLength(lane) > 0 || heldTurnCount(externalId) > 0;
};

const realRunningIn = async (externalId: string) => {
  const { isConversationBusy } = await import("./conversation-activity.ts");
  if (isConversationBusy(externalId)) return true;
  const { runningRunsByExternalId } = await import("./job-ledger.ts");
  return (await runningRunsByExternalId([externalId])).has(externalId);
};

const realDiscard = async (endpoint: string, token: string, lane: string) =>
  (await import("@caddie/harness")).discardLaneState({ endpoint, token, lane });

/**
 * Delete the saved disk state of the session in `channel`, which has just been
 * archived. `override` is the orchestrator's immediate close, which also waits
 * for no turn to be running. Never throws.
 */
export async function discardClosedSessionState(
  channel: string,
  opts: { override?: boolean } = {},
  deps: LaneDiscardDeps = {}
): Promise<LaneDiscardResult> {
  // Asked first and synchronously: an install with no executor has no lane
  // state, and nothing below — a database read included — should happen there.
  const executor = (deps.executor ?? realExecutor)();
  if (!executor) return "skipped";

  const externalId = `slack:${channel}`;
  try {
    const lane = await (deps.laneOf ?? realLaneOf)(externalId);
    if (!lane) {
      console.log(`[LaneDiscard] No conversation for ${channel}; no lane state to discard`);
      return "skipped";
    }
    if (await (deps.pendingIn ?? realPendingIn)(externalId, lane)) {
      console.log(`[LaneDiscard] ${channel} has a turn waiting to run; keeping its lane state`);
      return "skipped";
    }
    if (opts.override && (await (deps.runningIn ?? realRunningIn)(externalId))) {
      console.log(`[LaneDiscard] ${channel} has a turn running; keeping its lane state for the lifecycle rule`);
      return "skipped";
    }
    const outcome = await (deps.discard ?? realDiscard)(executor.endpoint, executor.token, lane);
    if (!outcome.discarded) {
      console.warn(
        `[LaneDiscard] Could not discard the lane state of ${channel} (${outcome.reason}); ` +
          `the bucket's lifecycle rule removes it within a few days`
      );
      return "failed";
    }
    console.log(
      `[LaneDiscard] ${channel} closed; ` +
        (outcome.deleted ? "deleted its lane's saved state" : "its lane had no saved state")
    );
    return "discarded";
  } catch (err) {
    console.warn(`[LaneDiscard] Could not discard the lane state of ${channel}:`, err);
    return "failed";
  }
}
