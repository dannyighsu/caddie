/**
 * Freshest reply handle per conversation
 *
 * `CADDIE_REPLY_TARGET` is injected into a run's environment when its process
 * is spawned, and a process's environment can't be changed afterwards. That was
 * fine when every inbound message got its own process. It isn't once a process
 * handles several messages (see ./live-sessions): a run started by one email and
 * then steered by a second one would still reply to the first, because the
 * handle in its environment is the one it was born with.
 *
 * The staleness is per channel:
 *   - **email** — the handle is a specific message id. A stale one sets
 *     In-Reply-To to an earlier message and derives the recipient list from
 *     *its* headers, so anyone added to the thread since would be dropped.
 *   - **telegram** — the handle quotes a specific message; a stale one quotes
 *     the wrong one.
 *   - **slack** — the thread half of the handle doesn't change within a
 *     conversation, but `messageTs` does: it names the message itself, which is
 *     what `react` marks. A stale one puts the emoji on an earlier message.
 *   - **linear** — the conversation is keyed by the agent session, so the
 *     handle can't be stale by construction.
 *
 * Recording the latest handle here and preferring it at send time fixes all
 * four with one rule: a reply answers the most recent message in the
 * conversation it is replying to. In-process memory, same scope as the session
 * registry — if there's no record (a fresh portal process), the environment's
 * handle is used, which is also the only message that process has seen.
 */

import type { ReplyTarget } from "./messaging";

const latest = new Map<string, ReplyTarget>();

/** Record the handle for the message just received. Called per inbound message. */
export function recordReplyTarget(target: ReplyTarget | undefined): void {
  if (!target?.externalId) return;
  latest.set(target.externalId, target);
}

/**
 * The handle a reply should actually use: the freshest one recorded for this
 * conversation, or the caller's own if nothing newer is known.
 *
 * The channel must match. A recorded handle for a different channel is not a
 * newer version of this one, and using it would deliver somewhere else
 * entirely.
 */
export function freshestReplyTarget(target: ReplyTarget): ReplyTarget {
  const known = latest.get(target.externalId);
  if (!known || known.channel !== target.channel) return target;
  return known;
}

/** For tests. */
export function clearReplyTargets(): void {
  latest.clear();
}
