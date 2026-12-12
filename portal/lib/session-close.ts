/**
 * Archiving a session's channel *after* its last word reaches it.
 *
 * A coding session closes itself (MAT-182): the agent calls `close_session`
 * mid-turn, which posts the closing report into the session's own Slack Code
 * channel. The archive cannot happen there and then, and the reason is the
 * ordering of a cloud turn:
 *
 *   agent calls close_session   ─┐  mid-turn
 *   agent writes its final text  │
 *   the run ends                 │
 *   the portal relays that text ─┘  into the session's channel
 *
 * The turn's own answer is delivered by this process once the run has finished
 * (./slack-handler for a message, ./github-handler for a review, a CI failure, a
 * merge or a conflict), so a channel archived during the turn is a channel the
 * session's last message cannot be posted into — Slack refuses
 * `chat.postMessage` on an archived conversation. The agent would have closed
 * its session and lost the report of the turn that closed it.
 *
 * So the brokered close posts the report, registers the archive here, and the
 * delivery sites flush it once the answer is in.
 *
 * **The register is durable: a column on the conversation (`pending_archive`).**
 * It used to be a Map in this process, and on 2026-12-09 that lost archives two
 * ways. A redeploy between the close and the delivery dropped the entry with
 * the process. And a turn orphaned by a redeploy — its handler gone with the
 * old process — closed its session from a steered message, so the entry was
 * written by a process with no delivery left to flush it, and the channel sat
 * open until an unrelated turn happened to finish there. Now an entry survives
 * the process, and one nothing flushes is picked up by `flushStaleArchives` on
 * the scheduler's tick (every 30 seconds, from startup on): once it is
 * `STALE_ARCHIVE_GRACE_MS` old **and** no turn is running in that conversation
 * by the run ledger. A turn orphaned by a restart stays "running" there until
 * its lease is reaped, which is exactly the "maybe its answer is still coming"
 * window — so the sweep never archives under a turn that could still answer.
 *
 * The guarantee is unchanged: never archive before the closing turn's answer
 * has been posted. The sweep is the floor for the one case where nobody is left
 * to post it.
 *
 * **A session archived here also loses its lane's saved disk state**
 * (./lane-discard), once the archive has succeeded: nothing will restore it.
 *
 * **A persistent session is not closed at all** without `force`
 * (`persistentCloseRefusal`): it is a standing session, so neither the
 * session's own close nor the orchestrator's sweep may archive it. It never
 * reaches the lane discard either, so its lane state simply keeps being
 * rewritten at the end of each turn — until a forced close, which discards it
 * like any other.
 *
 * **The orchestrator's `close_session` does not wait.** It is the override for a
 * session that died without closing itself, nothing is waiting to be
 * delivered, and it archives immediately (`archiveNow`) as it always has.
 */

import type { PendingArchive } from "./db.ts";
import { isPersistentTitle } from "./session-entry.ts";

/**
 * How long a pending archive waits for a delivery to flush it before the sweep
 * may. Long enough that an ordinary closing turn — close_session, then a final
 * line, then the relay — is flushed by its own delivery; short enough that a
 * channel whose deliverer died doesn't sit in the sidebar for an evening.
 */
export const STALE_ARCHIVE_GRACE_MS = 10 * 60 * 1000;

/** Where pending archives are kept. The default is the conversations table. */
export interface ArchiveStore {
  set: (channel: string, entry: PendingArchive) => Promise<boolean>;
  /** Remove and return the entry, atomically: one caller wins a race. */
  take: (channel: string) => Promise<PendingArchive | null>;
  has: (channel: string) => Promise<boolean>;
  list: () => Promise<{ channel: string; entry: PendingArchive }[]>;
}

type Archive = (channel: string, summaryTs?: string) => Promise<{ ok: boolean; code?: string }>;

export interface SessionCloseDeps {
  store?: ArchiveStore;
  /** Slack's archive. Injectable so the ordering rules test without Slack. */
  archive?: Archive;
  /**
   * Deletes the closed session's saved disk state (./lane-discard), once its
   * channel is archived. Best-effort: never throws, and nothing here waits on
   * what it says.
   */
  discardLaneState?: (channel: string, opts?: { override?: boolean }) => Promise<unknown>;
}

/**
 * The database and Slack, reached by dynamic import for the reason
 * ./github-handler gives: this module's rule — *when* a channel is archived —
 * is worth testing without standing up Postgres or a Slack client.
 */
const realArchive: Archive = async (channel, summaryTs) =>
  (await import("./slack.ts")).archiveCodeChannel(channel, summaryTs);

const realDiscardLaneState = async (channel: string, opts?: { override?: boolean }) =>
  (await import("./lane-discard.ts")).discardClosedSessionState(channel, opts);

const externalIdOf = (channel: string) => `slack:${channel}`;

const dbStore: ArchiveStore = {
  set: async (channel, entry) =>
    (await import("./db.ts")).setPendingArchive(externalIdOf(channel), entry),
  take: async (channel) => (await import("./db.ts")).takePendingArchive(externalIdOf(channel)),
  has: async (channel) => (await import("./db.ts")).hasPendingArchive(externalIdOf(channel)),
  list: async () => {
    const { codeChannelFromExternalId } = await import("./session-sweep.ts");
    const rows = await (await import("./db.ts")).listPendingArchives();
    return rows.flatMap(({ externalId, entry }) => {
      const channel = codeChannelFromExternalId(externalId);
      return channel ? [{ channel, entry }] : [];
    });
  },
};

/** An in-memory store, for tests. */
export function memoryArchiveStore(): ArchiveStore & { entries: Map<string, PendingArchive> } {
  const entries = new Map<string, PendingArchive>();
  return {
    entries,
    set: async (channel, entry) => {
      entries.set(channel, entry);
      return true;
    },
    take: async (channel) => {
      const entry = entries.get(channel) ?? null;
      entries.delete(channel);
      return entry;
    },
    has: async (channel) => entries.has(channel),
    list: async () => [...entries].map(([channel, entry]) => ({ channel, entry })),
  };
}

/**
 * Archive `channel` as soon as something delivers into it. Called by the
 * control API when a session closes itself.
 *
 * Returns whether the archive was registered. A false is logged, not thrown:
 * the closing report is already in the channel, and a channel left open with
 * its report in it is visibly finished and listed by `list_sessions`.
 */
export async function deferArchive(
  channel: string,
  summaryTs?: string,
  deps: SessionCloseDeps & { now?: Date } = {}
): Promise<boolean> {
  const store = deps.store ?? dbStore;
  const entry: PendingArchive = {
    ...(summaryTs && { summaryTs }),
    at: (deps.now ?? new Date()).toISOString(),
  };
  try {
    if (!(await store.set(channel, entry))) {
      console.error(`[SessionClose] No conversation for ${channel}; its archive could not be registered`);
      return false;
    }
  } catch (err) {
    console.error(`[SessionClose] Could not register the archive of ${channel}:`, err);
    return false;
  }
  console.log(`[SessionClose] ${channel} archives once this turn's answer is delivered`);
  return true;
}

/**
 * Archive `channel` now — the orchestrator's `close_session`, the override for
 * a session that died without closing itself (./sessions `closeSlackSession`).
 * Answers Slack's result; once the archive succeeds, discards the lane's saved
 * state as `flushArchive` does, told it is the override so a session with a
 * turn still running keeps it. The discard never fails the close.
 */
export async function archiveNow(
  channel: string,
  summaryTs?: string,
  deps: SessionCloseDeps = {}
): Promise<{ ok: boolean; code?: string }> {
  const archived = await (deps.archive ?? realArchive)(channel, summaryTs);
  if (archived.ok) {
    await (deps.discardLaneState ?? realDiscardLaneState)(channel, { override: true }).catch((err: unknown) =>
      console.warn(`[SessionClose] Could not discard the lane state of ${channel}:`, err)
    );
  }
  return archived;
}

/** Whether this channel is waiting to be archived. */
export async function archivePendingFor(
  channel: string,
  deps: SessionCloseDeps = {}
): Promise<boolean> {
  return (deps.store ?? dbStore).has(channel);
}

/**
 * Archive the channel if its session asked to be closed, now that its answer
 * has been delivered. A no-op for every other channel, which is every channel
 * almost every time — so the delivery sites can call it unconditionally.
 *
 * Never throws: the turn is over and its answer is already out. A Slack refusal
 * leaves the channel open with the closing report in it, which `list_sessions`
 * surfaces, rather than taking down the handler that delivered.
 */
export async function flushArchive(channel: string, deps: SessionCloseDeps = {}): Promise<boolean> {
  const store = deps.store ?? dbStore;
  const archive = deps.archive ?? realArchive;
  let entry: PendingArchive | null;
  try {
    // Taken off the register before the call, so a Slack failure is one
    // failure rather than a channel that tries again on every later delivery.
    entry = await store.take(channel);
  } catch (err) {
    console.error(`[SessionClose] Could not read the pending archive of ${channel}:`, err);
    return false;
  }
  if (!entry) return false;
  try {
    const archived = await archive(channel, entry.summaryTs);
    if (!archived.ok) {
      console.error(
        `[SessionClose] Slack refused the archive of ${channel} with ` +
          `\`${archived.code ?? "no code"}\`; it stays open with its closing report`
      );
      return false;
    }
    console.log(`[SessionClose] Archived code channel ${channel} after its closing turn`);
    // The session is over, so its lane's saved disk is too. Never fatal: a
    // failure is logged there and the lifecycle rule is the backstop.
    await (deps.discardLaneState ?? realDiscardLaneState)(channel).catch((err: unknown) =>
      console.warn(`[SessionClose] Could not discard the lane state of ${channel}:`, err)
    );
    return true;
  } catch (err) {
    console.error(`[SessionClose] Could not archive ${channel} after its closing turn:`, err);
    return false;
  }
}

/**
 * Archive what a delivery should have archived and didn't: entries older than
 * the grace period whose conversation has no turn running. Returns the channels
 * archived.
 *
 * `runningIn` answers "which of these channels has a turn in flight" — the run
 * ledger in production. If it can't be asked, nothing is archived this tick:
 * an archive a little late is the failure worth having.
 */
export async function flushStaleArchives(
  deps: SessionCloseDeps & {
    now?: Date;
    graceMs?: number;
    runningIn?: (channels: string[]) => Promise<Set<string>>;
  } = {}
): Promise<string[]> {
  const store = deps.store ?? dbStore;
  const now = (deps.now ?? new Date()).getTime();
  const grace = deps.graceMs ?? STALE_ARCHIVE_GRACE_MS;
  const stale = (await store.list()).filter(({ entry }) => {
    const at = new Date(entry.at).getTime();
    // An entry with no readable time is as stale as it will ever get.
    return !Number.isFinite(at) || now - at >= grace;
  });
  if (stale.length === 0) return [];

  const runningIn = deps.runningIn ?? realRunningIn;
  let busy: Set<string>;
  try {
    busy = await runningIn(stale.map((s) => s.channel));
  } catch (err) {
    console.error(`[SessionClose] Could not read in-flight turns; leaving pending archives for now:`, err);
    return [];
  }

  const archived: string[] = [];
  for (const { channel } of stale) {
    if (busy.has(channel)) continue;
    console.log(`[SessionClose] ${channel} closed itself and nothing delivered after it; archiving`);
    if (await flushArchive(channel, deps)) archived.push(channel);
  }
  return archived;
}

const realRunningIn = async (channels: string[]): Promise<Set<string>> => {
  const { runningRunsByExternalId } = await import("./job-ledger.ts");
  const running = await runningRunsByExternalId(channels.map(externalIdOf));
  return new Set(channels.filter((c) => running.has(externalIdOf(c))));
};

/**
 * Why `channel` must not be closed, or null when it may be.
 *
 * `persistent` says which of the two refusals it is, and is true only when the
 * row says so: a failed lookup is not evidence about the session, and a caller
 * told "persistent" would keep a finished one-task session open for good
 * instead of retrying.
 *
 * A persistent session (a `[PERSISTENT]` title, see `isPersistentTitle` in
 * ./session-entry) is a standing session for a recurring job: each run
 * lands as a turn and opens its own pull request, so a merged PR — the cue
 * every other session closes on — is not its end. Both closers are refused:
 * the session's own `close_session` (the merge-turn habit) and the
 * orchestrator's (an idle sweep). `force` is the override for a close a person
 * deliberately asked for.
 *
 * A channel with no conversation row is not a registered session and is let
 * through, as it always was. A lookup that fails refuses: archiving can't be
 * undone, so a close that can't be shown to be safe waits, and `force` is
 * still there for the person who means it.
 */
export async function persistentCloseRefusal(
  channel: string,
  opts: {
    force?: boolean;
    lookup?: (channel: string) => Promise<{ title: string | null } | null>;
  } = {}
): Promise<{ error: string; persistent: boolean } | null> {
  if (opts.force === true) return null;
  let row: { title: string | null } | null;
  try {
    row = await (opts.lookup ?? realLookupPersistence)(channel);
  } catch (err) {
    console.error(`[SessionClose] Could not read whether ${channel} is persistent; refusing the close:`, err);
    return {
      persistent: false,
      error:
        `Could not check whether ${channel} is a persistent session, so it was not closed and ` +
        "nothing was posted. This is a transient failure, not a finding about the session: try " +
        "the close again. Pass `force: true` only if a person asked for this session to be closed.",
    };
  }
  if (!isPersistentTitle(row?.title)) return null;
  console.log(`[SessionClose] Refused to close ${channel}: it is a persistent session`);
  return {
    persistent: true,
    error:
      `${channel} is a persistent session (its title starts [PERSISTENT]) — a standing session for recurring work, ` +
      "which stays open for its next task when a pull request merges. It was not closed and nothing was posted. " +
      "Close it only when a person has explicitly asked for this session to be closed, by passing `force: true`.",
  };
}

const realLookupPersistence = async (channel: string) =>
  (await import("./db.ts")).getConversationByExternalId(externalIdOf(channel));
