/**
 * Conversation activity — whether a conversation has a turn running or held,
 * in one place, and the Slack Code channel status derived from it.
 *
 * A code channel shows a "processing" spinner while its session works. Until
 * 2026-12-10 two independent counters moved it: ./slack-handler counted the
 * messages it was handling, and `open_session` (./sessions) set the status
 * around the session's first turn and back to `active` when that turn ended,
 * whatever else was going on. Neither knew about the other, and neither knew
 * that a message handler can return while the turn it joined is still
 * running: a message steered into a running turn, or held behind it, settles
 * at once. So a second message in a channel whose opening turn was still
 * running cleared the spinner for the half hour that turn had left.
 *
 * The rule now: **the channel is busy while anything holds this
 * conversation's turn** — a handler that owns a run (it started one and is
 * waiting for it), or a message held to run as the next turn
 * (./pending-turns). `handleInboundMessage` takes a hold for its whole length,
 * whichever path called it (an inbound message, `open_session`'s first turn, a
 * held message being drained, `message_session`), and the place that holds a
 * message takes one for as long as it stays held. A message that steers into
 * the running turn releases its own hold when its handler returns, and that
 * changes nothing, because the handler that owns the run still holds one. The
 * status goes back to `active` only when the last hold goes.
 *
 * Status writes are serialized per channel and each writes what the state is
 * *when it runs*, not what it was when it was queued, so a begin and an end
 * that race can't leave the channel showing the stale one.
 *
 * Also the per-turn budget for `post_update` (./session-updates): a "turn" here
 * is one busy stretch — from the first hold to the last release — which is
 * what a person in the channel sees as one turn, steers included.
 *
 * On `globalThis`, as ./self-posts is: Next.js bundles instrumentation (which
 * owns the Slack listeners, and so the inbound path) separately from route
 * handlers (where `open_session` and the control API run). A module-scoped map
 * would be exactly the two independent counters this replaces.
 */

import { codeChannelFromExternalId } from "./session-sweep.ts";

/** What the channel-status side effects need. Injectable for tests. */
export interface ActivitySink {
  /** Set a code channel's session status. */
  setStatus: (channel: string, status: "processing" | "active") => Promise<void>;
  /** Archive a self-closed session's channel once its answer is in (./session-close). */
  flushArchive: (channel: string) => Promise<unknown>;
  /** The code channel a conversation is, if it is one. */
  channelOf: (externalId: string) => string | null;
}

interface Entry {
  /** Live holds, by token. */
  holds: Set<number>;
  /** `post_update` calls made during this busy stretch. */
  updates: number;
}

interface State {
  entries: Map<string, Entry>;
  /** Per-channel tail of the status-write chain. */
  writes: Map<string, Promise<void>>;
  nextToken: number;
  sink: ActivitySink | null;
}

function state(): State {
  const g = globalThis as { __caddieConversationActivity?: State };
  g.__caddieConversationActivity ??= {
    entries: new Map(),
    writes: new Map(),
    nextToken: 1,
    sink: null,
  };
  return g.__caddieConversationActivity;
}

/**
 * Slack and the archive register, reached by dynamic import for the reason
 * ./session-close gives: the rule here is worth testing without a Slack
 * client or Postgres.
 */
const defaultSink: ActivitySink = {
  setStatus: async (channel, status) => (await import("./slack.ts")).setCodeChannelStatus(channel, status),
  flushArchive: async (channel) => (await import("./session-close.ts")).flushArchive(channel),
  channelOf: codeChannelFromExternalId,
};

function sink(): ActivitySink {
  return state().sink ?? defaultSink;
}

/** Replace the Slack side. Tests only; `null` restores the real one. */
export function setActivitySink(next: ActivitySink | null): void {
  state().sink = next;
}

/** Forget everything. Tests only. */
export function resetActivity(): void {
  const s = state();
  s.entries.clear();
  s.writes.clear();
  s.sink = null;
}

/**
 * Queue a status write for the channel. It writes the state as it is when it
 * runs; when that is idle it then flushes a pending self-close archive, after
 * the write, which an archived channel would refuse.
 */
function scheduleStatus(externalId: string, channel: string, flush: boolean): Promise<void> {
  const s = state();
  const out = sink();
  const prev = s.writes.get(channel) ?? Promise.resolve();
  const next = prev.then(async () => {
    const busy = isConversationBusy(externalId);
    try {
      await out.setStatus(channel, busy ? "processing" : "active");
    } catch (err) {
      console.warn(`[Activity] Could not set ${channel} to ${busy ? "processing" : "active"}:`, err);
    }
    if (!busy && flush) {
      try {
        await out.flushArchive(channel);
      } catch (err) {
        console.warn(`[Activity] Could not flush ${channel}'s pending archive:`, err);
      }
    }
  });
  s.writes.set(channel, next);
  // Drop the tail once it is the last write, so the map doesn't grow.
  void next.then(() => {
    if (s.writes.get(channel) === next) s.writes.delete(channel);
  });
  return next;
}

/**
 * Take a hold on the conversation's turn. **Synchronous**, so a caller that
 * takes one before its first `await` is counted before anything else can
 * observe the conversation idle. Returns the release, which is idempotent.
 *
 * Every hold (re)asserts `processing` on a code channel, as every message used
 * to: a steer that lands after the stop button cleared the spinner shows the
 * channel working again, which it is.
 */
export function beginActivity(externalId: string): () => void {
  const s = state();
  const entry = s.entries.get(externalId) ?? { holds: new Set<number>(), updates: 0 };
  s.entries.set(externalId, entry);
  const token = s.nextToken++;
  entry.holds.add(token);
  const channel = sink().channelOf(externalId);
  if (channel) void scheduleStatus(externalId, channel, false);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = s.entries.get(externalId);
    // Gone already: `forceIdle` settled this conversation, and this release
    // is a handler that outlived it.
    if (!current || !current.holds.delete(token)) return;
    if (current.holds.size > 0) return;
    goIdle(externalId, true);
  };
}

function goIdle(externalId: string, flush: boolean): void {
  const s = state();
  s.entries.delete(externalId);
  const channel = sink().channelOf(externalId);
  if (channel) void scheduleStatus(externalId, channel, flush);
}

/** Whether anything holds this conversation's turn right now. */
export function isConversationBusy(externalId: string): boolean {
  return (state().entries.get(externalId)?.holds.size ?? 0) > 0;
}

/**
 * Settle a conversation as idle whatever holds it — for a turn reaped as
 * orphaned, whose handler will never release (./scheduler via
 * ./slack-handler `settleOrphanedTurn`). A hold released afterwards is a
 * no-op.
 *
 * Marks the channel ready but does not flush a pending self-close archive:
 * nobody delivered this turn's answer, and `flushStaleArchives` is what waits
 * out the grace period for that case (./session-close).
 */
export function forceIdle(externalId: string): void {
  goIdle(externalId, false);
}

/**
 * Count one `post_update` against the conversation's current busy stretch and
 * say whether it is within `cap`. A call when nothing holds the conversation
 * (it can't normally happen — the tool runs inside a turn) is counted against
 * a fresh budget that is dropped at once.
 */
export function takeUpdateBudget(externalId: string, cap: number): { ok: boolean; used: number } {
  const entry = state().entries.get(externalId);
  if (!entry) return { ok: cap > 0, used: 1 };
  if (entry.updates >= cap) return { ok: false, used: entry.updates };
  entry.updates += 1;
  return { ok: true, used: entry.updates };
}

/** Resolves once every status write queued so far for `channel` has run. Tests. */
export function statusSettled(channel: string): Promise<void> {
  return state().writes.get(channel) ?? Promise.resolve();
}
