/**
 * Whether an inbound turn continues the conversation's previous Claude session,
 * and what it is therefore sent.
 *
 * The persistent executor holds a process open between turns, so continuing a
 * conversation is simply the next turn of a session that never ended
 * (./live-sessions). The ephemeral executor cannot: a container may sleep, and
 * what survives instead is the transcript the dispatcher brought home. Picking
 * it back up is `--resume`, and that is a one-shot launch — so the decision has
 * to be made here, on the orchestrator, before the run is dispatched.
 *
 * It is one decision with two consequences, which is the whole reason this is a
 * module and not two lines in ./messaging:
 *
 *   - **the session id** the run is launched with, and
 *   - **which prompt** it carries — the full one with the thread rendered into
 *     it, or just the new message.
 *
 * Those must never be decided separately. Sending rendered history to a process
 * whose transcript already holds it replays the thread at the agent twice, and
 * is worse than not resuming at all; sending only the new message to a run that
 * turned out to have no transcript hands the agent a reply to a conversation it
 * has never seen. So `resumptionFor` returns both, derived from the same
 * answer, and ./messaging spreads them into the launch rather than re-deciding
 * either.
 *
 * Pure except for the transcript probe, which is injected — the same shape as
 * ./session-branch and ./session-entry, for the same reason: the rules are what
 * is worth testing and they are otherwise buried in a function that also talks
 * to Slack, Postgres and the launcher.
 */

import { sessionKeyOf, type SessionKey } from "./live-sessions.ts";

/** As much of a conversation as these rules need. */
export interface ResumeRecord {
  /** The Claude session its last run left behind, or null if it has had none. */
  session_id: string | null;
  /**
   * The `sessionKeyOf` string that session ran under, stored with it.
   *
   * Null for a conversation whose last run predates this column. That is not a
   * resumable state: the key is what proves the session was not someone
   * else's, and an unprovable key is refused like a mismatched one.
   */
  session_key: string | null;
}

/** As much of a run's result as these rules need. */
export interface ResumeResult {
  /** The session the run actually used. Empty when no engine ever started. */
  sessionId?: string;
  /** The executor it actually landed on, which is what the pin now records. */
  executor?: "persistent" | "ephemeral";
}

/** The launch overrides a turn's resumption decides, plus why it was refused. */
export interface Resumption {
  /**
   * The session to continue, or undefined to start a fresh one. Spread into the
   * launch input as-is.
   */
  sessionId?: string;
  /**
   * The prompt that goes with that choice — one of the two the caller handed
   * in. Not a second decision: it is the same branch that set `sessionId`.
   */
  prompt: string;
  /**
   * Why a session on the record was not resumed, for the log, or null when
   * there was nothing to refuse (a first turn) or nothing was refused.
   */
  refusal: string | null;
}

export interface ResumptionParams {
  conversation: ResumeRecord;
  /**
   * What this message's context is. Resume requires it to equal the key the
   * session was recorded under — see `SessionKey` for why a trust tier, a
   * profile, a delivery mode or an executor that differs is a boundary and not
   * a detail.
   */
  key: SessionKey;
  /** The two prompts ./messaging has already built. */
  prompts: {
    /** The thread rendered into the prompt, for an engine that knows nothing. */
    full: string;
    /** The new message and its envelope only, for one that holds the history. */
    continuing: string;
  };
  /**
   * Whether this machine actually has the transcript for a session id. The
   * dispatcher reads the same file moments later (`hasTranscript` and
   * `exportSession` are the same question), so asking here is what keeps the
   * prompt and the resume from disagreeing.
   */
  hasTranscript: (sessionId: string) => Promise<boolean>;
}

/**
 * Does this turn continue the conversation's last session, and what does it
 * carry?
 *
 * Three ways to come back cold, and each is an ordinary outcome rather than a
 * failure — the turn always runs:
 *
 *   - **No session on the record.** A first turn, or a conversation whose runs
 *     never got as far as an engine. Nothing to resume.
 *   - **A key that doesn't match.** The session ran under a different trust
 *     tier, profile, delivery mode or executor, so it is not this message's to
 *     continue. Logged by the caller with both keys, the way
 *     ./live-sessions does for the same refusal.
 *   - **No transcript here.** The orchestrator's copy is gone — a cleaned
 *     workspace, a different machine, a run whose transcript never came home.
 *     The conversation still has to be answered, so it is answered the way it
 *     was before any of this: a fresh session with the thread rendered in.
 */
export async function resumptionFor(params: ResumptionParams): Promise<Resumption> {
  const { conversation, key, prompts } = params;
  const cold = (refusal: string | null): Resumption => ({
    prompt: prompts.full,
    refusal,
  });

  const sessionId = conversation.session_id;
  if (!sessionId) return cold(null);

  const wanted = sessionKeyOf(key);
  if (conversation.session_key !== wanted) {
    return cold(
      `it was ${conversation.session_key ?? "recorded without a key"}, ` +
        `this message is ${wanted}`
    );
  }

  if (!(await params.hasTranscript(sessionId))) {
    return cold("this machine has no transcript for it");
  }

  return { sessionId, prompt: prompts.continuing, refusal: null };
}

/**
 * The key to store alongside a finished run's session id.
 *
 * Not simply the key the turn was launched with, and the difference is a bug
 * that would otherwise bite on turn two of every coding session. A
 * conversation's first turn has no executor pinned yet, so its key carries
 * `(unpinned)`; the run pins the executor it landed on, and the *next* turn's
 * key therefore carries `ephemeral`. Storing the launch key would make those
 * two strings differ and refuse the resume this whole module exists to allow.
 *
 * So the record describes the context the session actually ran in, from the
 * same field `updateConversationExecutor` writes the pin from — which is
 * exactly what the next turn will compute.
 */
export function sessionKeyForRecord(key: SessionKey, result: ResumeResult): string {
  return sessionKeyOf({ ...key, executor: result.executor ?? key.executor });
}
