/**
 * Live agent sessions
 *
 * One live session per conversation, held open between turns so that a second
 * message arriving for a conversation continues it instead of starting a second
 * concurrent agent (MAT-155).
 *
 * The bug this replaces: every inbound message launched its own `claude -p`
 * synchronously from the channel callback. Two mentions in a Slack thread
 * seconds apart ran the agent twice, at the same time, each copy seeing the
 * other's message only as rendered history — if at all. Nothing serialized
 * them, because the scheduler's active-run lock is keyed by profile and only
 * the scheduler takes it.
 *
 * What a live session gives instead:
 *
 *   - **Steering.** A message that arrives while a turn is in flight is
 *     injected into that turn. The agent picks it up at its next tool boundary
 *     and can change course, exactly as it does for someone typing in an
 *     interactive session.
 *   - **Continuation.** A message that arrives between turns is the next turn
 *     of the same Claude conversation — no system prompt re-sent, no history
 *     replayed as text, nothing lost to the 20-turn / 60k-char render budget.
 *   - **No concurrency.** There is one process per conversation, so two
 *     messages cannot run the agent twice over the same workspace.
 *
 * Scope: this registry is in-process memory. An install is one `next start`
 * process that owns every channel listener and the scheduler, so that is the
 * whole picture today. If the portal is ever run as more than one process, a
 * session becomes reachable only from the instance that opened it and this
 * needs a real address (a socket per session, or the CLI's own messaging
 * socket) rather than a Map.
 */

import type { LaunchedSession } from "@caddie/harness";

/**
 * The launcher is reached through a dynamic import rather than a top-level one
 * so this module stays loadable on its own — the routing rules below are worth
 * testing without pulling in the whole harness, a database pool and a Next
 * path alias.
 */
type Launcher = Awaited<typeof import("./harness")> extends { getLauncher: () => infer L }
  ? L
  : never;
type LaunchSessionArgs = Parameters<Launcher["launchSession"]>;

/**
 * What must match for a message to be allowed into an existing session.
 *
 * All three were baked into the session's process when it was spawned —
 * capabilities, secrets, the team directory and the delivery instructions are
 * all chosen from them and cannot be changed afterwards. A message whose key
 * differs therefore must NOT be injected: it would execute under a context
 * assembled for someone else. The trust tier is the one that matters most. A
 * guest's message injected into a team member's live session would run with the
 * team's capabilities, secrets and private directory mounted, which is the
 * whole boundary the auth gate exists to draw.
 */
export interface SessionKey {
  trustTier: "team" | "guest";
  profile?: string;
  deliveryMode: "auto" | "tool";
  /**
   * Where the conversation's runs are placed. Part of the key because the
   * executor decides what a run can reach — its credentials, its capabilities,
   * its filesystem — so a session opened on one is not a session another
   * message may continue, for the same reason the trust tier isn't.
   */
  executor?: "persistent" | "ephemeral";
}

export function sessionKeyOf(key: SessionKey): string {
  return [
    key.trustTier,
    key.profile ?? "(base)",
    key.deliveryMode,
    key.executor ?? "(unpinned)",
  ].join("|");
}

interface Entry {
  session: LaunchedSession;
  key: string;
  openedAt: number;
}

const sessions = new Map<string, Entry>();

/**
 * The last session a conversation had, remembered after its process exits so
 * the next message can resume the same Claude conversation rather than starting
 * a new one with history re-rendered as text.
 *
 * Why this matters: a session shuts down after a few idle minutes, but
 * conversations don't. Without this, a reply twenty minutes later was a fresh
 * agent that knew the thread only through a 20-turn, 60k-character render of
 * it. With it, the engine's own transcript continues — tool results, files
 * read, reasoning and all.
 *
 * The key is stored alongside, and resume requires it to match. Resuming a
 * session a team member started into a guest's turn would hand the guest the
 * team's conversation, which is the same boundary `SessionKey` draws for
 * injection.
 *
 * In-process, like the registry: after a portal restart a conversation starts a
 * fresh session with rendered history, which is what it did for every message
 * before any of this existed.
 */
const lastSession = new Map<string, { sessionId: string; key: string }>();
/** Serializes session *creation* per conversation; sending needs no lock. */
const opening = new Map<string, Promise<Entry | null>>();

/**
 * How long a session may sit idle before its process is shut down. Kept a touch
 * longer than a typical turn so a follow-up thought lands in the same session,
 * but short enough that an idle conversation isn't holding a subprocess with
 * the run's whole environment in it.
 */
export const SESSION_IDLE_MS = Number(process.env.CADDIE_SESSION_IDLE_MS ?? 5 * 60 * 1000);

export interface OpenedSession {
  /** Null when no session could be opened; the caller falls back to one-shot. */
  session: LaunchedSession | null;
  /** True when this call started the process (as opposed to reusing a live one). */
  opened: boolean;
  /**
   * True when the process that was started is continuing a previous session
   * (`--resume`). It already holds the conversation, so the turn must not
   * re-send history even though the process is new.
   */
  resumed: boolean;
}

export interface OpenSessionParams {
  externalId: string;
  key: SessionKey;
  /** Passed to the launcher; everything a run needs except the prompt. */
  launchInput: LaunchSessionArgs[0];
  /**
   * How to actually start the process. Defaults to the shared launcher; a test
   * passes its own so the registry's routing can be exercised without spawning
   * an agent.
   */
  open?: (input: LaunchSessionArgs[0], opts: LaunchSessionArgs[1]) => Promise<LaunchedSession>;
}

/** The live session for a conversation, if there is one and it still matches. */
export function liveSessionFor(externalId: string, key: SessionKey): LaunchedSession | null {
  const entry = sessions.get(externalId);
  if (!entry) return null;
  if (entry.session.closed) {
    sessions.delete(externalId);
    return null;
  }
  if (entry.key !== sessionKeyOf(key)) {
    // Deliberately does NOT reuse or displace the session. The mismatched
    // message runs isolated (the caller falls back to a one-shot launch), which
    // is the conservative answer when the difference is a trust boundary.
    console.log(
      `[LiveSessions] ${externalId}: live session is ${entry.key}, message is ` +
        `${sessionKeyOf(key)} — not reusing it`
    );
    return null;
  }
  return entry.session;
}

/**
 * Get the conversation's live session, opening one if there isn't a matching
 * one. `opened` is true when this call created it, which is how the caller
 * knows whether to send the full inbound prompt (history and all) or just the
 * new message — a session that already exists has the history for real.
 *
 * Returns `{ session: null }` when a session can't be opened at all — a runtime without
 * streaming support, a placement refusal, an engine that won't start — and the
 * caller falls back to a one-shot launch rather than failing the message.
 *
 * Creation is serialized per conversation: two messages arriving together must
 * not each spawn a process, which would be the very bug this fixes.
 */
export async function getOrOpenSession(
  params: OpenSessionParams
): Promise<OpenedSession> {
  const { externalId, key } = params;
  const existing = liveSessionFor(externalId, key);
  if (existing) return { session: existing, opened: false, resumed: false };

  const inFlight = opening.get(externalId);
  if (inFlight) {
    await inFlight;
    // Re-check the key: the session we waited on was opened for whoever got
    // here first, and may not be ours to use.
    return { session: liveSessionFor(externalId, key), opened: false, resumed: false };
  }

  // Resume the conversation's previous session when there was one and it was
  // the same tier/profile/delivery mode.
  const previous = lastSession.get(externalId);
  const resumeId = previous?.key === sessionKeyOf(key) ? previous.sessionId : undefined;
  if (previous && !resumeId) {
    console.log(
      `[LiveSessions] ${externalId}: not resuming session ${previous.sessionId} — ` +
        `it was ${previous.key}, this message is ${sessionKeyOf(key)}`
    );
  }

  const promise = (async (): Promise<Entry | null> => {
    try {
      const open =
        params.open ??
        (async (input, opts) => {
          const { getLauncher } = await import("./harness");
          return getLauncher().launchSession(input, opts);
        });
      const session = await open(
        { ...params.launchInput, sessionId: resumeId },
        {
          idleTimeoutMs: SESSION_IDLE_MS,
          onExit: (reason) => {
            console.log(`[LiveSessions] ${externalId}: session ended (${reason})`);
            const entry = sessions.get(externalId);
            if (entry && entry.session.closed) {
              // Remember it for resume before dropping it: the process is gone
              // but the conversation isn't.
              if (entry.session.sessionId) {
                lastSession.set(externalId, {
                  sessionId: entry.session.sessionId,
                  key: entry.key,
                });
              }
              sessions.delete(externalId);
            }
          },
        }
      );
      const entry: Entry = { session, key: sessionKeyOf(key), openedAt: Date.now() };
      sessions.set(externalId, entry);
      console.log(
        `[LiveSessions] ${externalId}: ${resumeId ? "resumed" : "opened"} session ` +
          `${session.sessionId} (${entry.key})`
      );
      return entry;
    } catch (err) {
      // Not fatal: the message still gets handled, just without steering.
      console.warn(
        `[LiveSessions] ${externalId}: couldn't open a live session, falling back to a ` +
          `one-shot run: ${err instanceof Error ? err.message : err}`
      );
      return null;
    } finally {
      opening.delete(externalId);
    }
  })();
  opening.set(externalId, promise);
  const entry = await promise;
  return {
    session: entry?.session ?? null,
    opened: Boolean(entry),
    resumed: Boolean(entry && resumeId),
  };
}

/** Close a conversation's session, if it has one. */
export async function closeSession(externalId: string): Promise<void> {
  const entry = sessions.get(externalId);
  if (!entry) return;
  sessions.delete(externalId);
  if (entry.session.sessionId) {
    lastSession.set(externalId, { sessionId: entry.session.sessionId, key: entry.key });
  }
  await entry.session.close().catch(() => {});
}

/** Close every live session. For shutdown and for tests. */
export async function closeAllSessions(): Promise<void> {
  const entries = [...sessions.values()];
  sessions.clear();
  await Promise.all(entries.map((e) => e.session.close().catch(() => {})));
}

/** Forget a conversation's sessions entirely, live and remembered. For tests. */
export function forgetSessions(externalId: string): void {
  sessions.delete(externalId);
  lastSession.delete(externalId);
}

/** What's live right now — for the portal's diagnostics. */
export function liveSessionSummary(): Array<{
  externalId: string;
  sessionId: string;
  key: string;
  busy: boolean;
  openedAt: number;
}> {
  return [...sessions.entries()].map(([externalId, e]) => ({
    externalId,
    sessionId: e.session.sessionId,
    key: e.key,
    busy: e.session.busy,
    openedAt: e.openedAt,
  }));
}
