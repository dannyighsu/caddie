/**
 * What the agent needs to know to sweep its own finished code channels — the
 * pure part.
 *
 * Slack never archives a code channel, and `close_session` is a deliberate call
 * (see ./sessions and docs/SLACK-CODE.md). A review on a session's PR reaches
 * it (./github-handler), and so does the PR merging — which tells the session to
 * close itself — but a session that doesn't, or whose PR merged before the
 * webhook covered it, still sits in everybody's sidebar. And the
 * gap no PR-driven trigger will ever close is the opposite one: a channel that
 * produced **no** PR at all — an ad-hoc session that stalled, a brief that went
 * nowhere — because there is no event to hang a trigger on.
 *
 * So the plumbing here does not decide anything. It answers "which code-channel
 * sessions are still open, how long since each one was touched, which branch is
 * its work on, and is one of them executing a turn right now" — and the
 * judgment (read the PR, is this genuinely done, write the closing report) stays
 * with the agent, which is the part that needs reading comprehension rather than
 * a threshold.
 *
 * That last question is here because leaving it out made the report actively
 * misleading. `profile`, `executor` and `branch` are all written when a run
 * *finishes*, so a session part-way through a long first turn reported all three
 * null — identical to a session whose container never picked it up. Both states
 * were read off `branch: null`, and the two call for opposite actions. (`repo`
 * is the exception that doesn't help: it is written when the session opens, so
 * it is set in both cases.)
 *
 * Pure on purpose, as ./session-entry and ./session-branch are: the rules worth
 * testing are the external-id shape and the idle arithmetic, and they are
 * otherwise three lines buried in a function that also talks to Slack and
 * Postgres. ./sessions is the part that does the talking.
 */

/** As much of a conversation row as these rules need. */
export interface SessionRecord {
  id: string;
  external_id: string | null;
  title: string | null;
  profile: string | null;
  executor: string | null;
  branch: string | null;
  repo: string | null;
  /** Absent on a row read before the column existed; read as false. */
  persistent?: boolean;
  created_at: string;
  updated_at: string;
  messages: unknown[];
}

/** One open code-channel session, as the agent is told about it. */
export interface SessionSummary {
  /** The Slack channel id — what `close_session` takes. */
  channel: string;
  /** The conversation id, for looking the transcript up in the portal. */
  conversationId: string;
  /** The channel's name as Slack has it now, when we could read it. */
  channelName?: string;
  /** The ticket the channel is named for, when its name carries one. */
  ticket?: string;
  title: string | null;
  profile: string | null;
  executor: string | null;
  /**
   * The branch the session's work is on, as the last run observed it. Null is
   * the interesting case: a session that has never put work on a branch is one
   * no PR-driven trigger will ever close.
   */
  branch: string | null;
  /**
   * The `owner/name` the session's work is on, as recorded when it was opened.
   *
   * Reported so nothing downstream has to guess it. Without it the sweep job
   * had to try a hard-coded list of candidate repos to find a branch's PR, and
   * a branch name that exists in two of them made that a coin toss. Null for a
   * session whose brief named no repo.
   */
  repo: string | null;
  /**
   * A standing session (`[DO NOT CLOSE]`) that stays open across merged pull
   * requests. A sweep leaves it alone whatever its idle age or PR state, and
   * `close_session` refuses it without `force`. See `isPersistentSession` in
   * ./session-entry.
   */
  persistent: boolean;
  /** Turns recorded in the conversation, the seed post included. */
  turns: number;
  createdAt: string;
  /** When the conversation was last touched (`updated_at`). */
  lastActivityAt: string;
  /** Whole days since `lastActivityAt`, floored. */
  idleDays: number;
  /**
   * The turn executing right now, when one is.
   *
   * Present or absent is the distinction the rest of this summary cannot draw.
   * `profile`, `executor` and `branch` are all written when a run *finishes* —
   * `branch` by ./session-branch's rule, from the work tree the runner observed
   * — so a session in the middle of its first turn reports them null and reads
   * exactly like a session that never started. One of those wants reopening and
   * the other wants leaving alone, and guessing from `branch: null` gets it
   * wrong in whichever direction the reader was already leaning.
   */
  activeRun?: ActiveRun;
}

/**
 * The Slack channel a conversation's external id names, or null if the id isn't
 * a code channel's.
 *
 * A code channel *is* its conversation, so `codeChannelExternalId` keys it on
 * the channel alone (`slack:C123`); every other Slack conversation is a thread
 * and carries a third segment (`slack:C123:1700000000.1`). That two-versus-three
 * shape is the whole test, and it is exact rather than a prefix match: a thread
 * inside a code channel is a turn of the channel's conversation, never a second
 * session, so matching it here would report the same channel twice.
 */
export function codeChannelFromExternalId(externalId: string | null): string | null {
  if (!externalId) return null;
  const parts = externalId.split(":");
  if (parts.length !== 2) return null;
  if (parts[0] !== "slack") return null;
  const channel = parts[1];
  if (!channel) return null;
  // A DM is never a code channel and never gets this key shape anyway; refusing
  // it costs nothing and keeps a stray record out of a sweep that would then try
  // to archive somebody's DM.
  if (channel.startsWith("D")) return null;
  return channel;
}

/**
 * The ticket a code channel's name is titled after, or undefined.
 *
 * `open_session` names a ticketed channel `MAT-161: <what the work is>`
 * (`sessionTitle` in ./session-entry), and Slack lowercases and hyphenates it,
 * so the name comes back as `mat-161-broker-the-control-api`. Both shapes are
 * read, because the sweep sees whichever Slack chose to store.
 *
 * Deliberately narrow: 2–10 letters, a separator, 1–6 digits, anchored at the
 * start. The ticket is only a convenience for the report — nothing is closed or
 * kept open on the strength of it — so a name this doesn't match simply has no
 * ticket attached rather than being guessed at.
 */
export function ticketFromChannelName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const match = /^([a-z]{2,10})[-_ ]?(\d{1,6})(?:[^0-9]|$)/i.exec(name.trim());
  if (!match) return undefined;
  return `${match[1].toUpperCase()}-${match[2]}`;
}

/**
 * Whole days between two instants, floored, and never negative.
 *
 * Floored because the agent reads this against a threshold in days ("no PR and
 * nothing said for 7 days"), and 6.9 days is not 7. Clamped at zero because a
 * conversation touched while the sweep was running would otherwise report a
 * negative idle age, which reads as a bug in the report rather than as the
 * harmless race it is.
 */
export function idleDays(lastActivityAt: string, now: Date): number {
  const last = new Date(lastActivityAt).getTime();
  if (!Number.isFinite(last)) return 0;
  const ms = now.getTime() - last;
  if (ms <= 0) return 0;
  return Math.floor(ms / 86_400_000);
}

/** As much of a ledger row as these rules need. */
export interface ActiveRunRecord {
  /** The ledger run id — what `view_run` takes once there is a transcript. */
  id: string;
  /** When the run opened its ledger row, i.e. when the turn started. */
  created_at: string;
}

/** A turn still executing, as the agent is told about it. */
export interface ActiveRun {
  /** The ledger run id. */
  runId: string;
  /** When the turn started. */
  startedAt: string;
  /**
   * Whole minutes the turn has been executing, floored.
   *
   * Minutes rather than the days `idleDays` uses: a stalled channel is read
   * against a threshold in days, but a turn in flight is read against how long
   * a comparable turn takes, which is minutes. A cloud run sends no progress
   * home, so this is elapsed time and nothing more — it is not evidence the
   * turn is wedged, however large it gets.
   */
  runningForMinutes: number;
}

/**
 * What to report about a session's in-flight turn, or undefined when there
 * isn't one.
 *
 * Floored and clamped at zero for the same reasons `idleDays` is: a run begun
 * while the sweep was running would otherwise report negative elapsed time,
 * which reads as a broken report rather than the harmless race it is.
 */
export function activeRunFor(
  record: ActiveRunRecord | undefined,
  now: Date
): ActiveRun | undefined {
  if (!record) return undefined;
  const started = new Date(record.created_at).getTime();
  const ms = Number.isFinite(started) ? now.getTime() - started : 0;
  return {
    runId: record.id,
    startedAt: record.created_at,
    runningForMinutes: ms > 0 ? Math.floor(ms / 60_000) : 0,
  };
}

/**
 * One conversation row as a session summary, or null when the row is not a code
 * channel's.
 *
 * `channelName` is passed in rather than derived: only Slack knows the channel's
 * current name, and the sweep may not have been able to ask (an archived channel,
 * a failed lookup). Everything else is on the row.
 */
export function summarizeSession(
  row: SessionRecord,
  now: Date,
  channelName?: string
): SessionSummary | null {
  const channel = codeChannelFromExternalId(row.external_id);
  if (!channel) return null;
  const ticket = ticketFromChannelName(channelName) ?? ticketFromChannelName(row.title ?? undefined);
  return {
    channel,
    conversationId: row.id,
    ...(channelName && { channelName }),
    ...(ticket && { ticket }),
    title: row.title,
    profile: row.profile,
    executor: row.executor,
    branch: row.branch,
    repo: row.repo,
    persistent: row.persistent === true,
    turns: Array.isArray(row.messages) ? row.messages.length : 0,
    createdAt: row.created_at,
    lastActivityAt: row.updated_at,
    idleDays: idleDays(row.updated_at, now),
  };
}

/**
 * Sessions worth reporting, most idle first.
 *
 * `minIdleDays` filters rather than decides: a sweep asks for the ones nothing
 * has touched in a week, and an active session is noise in that report. The
 * ordering puts the longest-stalled first because that is the one a person
 * reading a digest should see.
 */
export function sortByIdle(sessions: SessionSummary[], minIdleDays = 0): SessionSummary[] {
  return sessions
    .filter((s) => s.idleDays >= minIdleDays)
    .sort((a, b) => b.idleDays - a.idleDays || a.channel.localeCompare(b.channel));
}
