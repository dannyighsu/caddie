/**
 * Lane gate — ordering the messages that race for a container lane.
 *
 * A lane is one container instance with one workspace, and it runs one run at a
 * time (docs/EXECUTORS.md § Lanes). That is not what this module is about. This
 * is about which message gets to the lane *first* when two of them arrive in
 * the same second, because until MAT-177 the answer was "whichever handler won
 * the event loop", and the loser was discarded.
 *
 * On 2026-12-08 the loser was a session's own opening brief. `open_session`
 * creates the code channel, posts the seed message, registers the conversation
 * and only then kicks off the first turn in the background — and a message said
 * in that channel meanwhile travels a shorter path. It reached the lane first,
 * so the brief got the 409 and was dropped: the session ran a turn that had
 * never been told what it was for.
 *
 * The fix is a queue, not a lock. A claim is taken **synchronously**, so the
 * caller that is first in wall-clock order is first in line even though
 * everything it does next is asynchronous — that is the whole point, and it is
 * why `claimLane` is not an `async` function. The claim is held only until the
 * run has been dispatched (the executor accepted it, or finally refused), not
 * for the length of the turn: once the brief's run owns the lane, the next
 * message should reach the runner and be *steered into* that turn, which is the
 * behaviour this release adds. Holding the gate for the whole turn would
 * serialize the conversation and take that away again.
 *
 * In-process, like `./live-sessions`: an install is one `next start` that owns
 * every channel listener. If the portal is ever more than one process this
 * needs a real lock, and the symptom of not having one is exactly the race
 * above.
 */

/** A place in a lane's queue. Opaque; hand it back to `awaitLane`/`releaseLane`. */
export interface LaneTicket {
  lane: string;
  id: number;
}

interface Waiter {
  id: number;
  /** Resolved when this waiter reaches the head of the queue. */
  wake: () => void;
}

const queues = new Map<string, Waiter[]>();
let nextId = 1;

/**
 * How long a waiter will hold off before going anyway.
 *
 * A gate whose release is lost must degrade to the old behaviour — a race —
 * rather than to silence. Generous enough to cover a cold container's dispatch
 * (secrets, transcript export, attachment upload, the POST itself) and far
 * short of a turn.
 */
export const LANE_WAIT_CEILING_MS = 60_000;

/**
 * Take a place in the lane's queue, synchronously.
 *
 * Call this at the moment the message exists, before any `await` — the
 * ordering it establishes is only as honest as the point you take it from.
 */
export function claimLane(lane: string): LaneTicket {
  const id = nextId++;
  const queue = queues.get(lane) ?? [];
  queue.push({ id, wake: () => {} });
  queues.set(lane, queue);
  return { lane, id };
}

/**
 * Wait until this ticket is at the head of its lane's queue — i.e. until every
 * message that claimed before it has dispatched.
 *
 * Resolves immediately for the first claim, which is the common case: a
 * conversation with one message in flight pays nothing for this.
 */
export function awaitLane(
  ticket: LaneTicket,
  timeoutMs: number = LANE_WAIT_CEILING_MS
): Promise<void> {
  const queue = queues.get(ticket.lane);
  const waiter = queue?.find((w) => w.id === ticket.id);
  // Not in the queue at all (already released, or never claimed): nothing to
  // wait for. Also the "it's our turn" case.
  if (!queue || !waiter || queue[0].id === ticket.id) return Promise.resolve();

  return new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      console.warn(
        `[LaneGate] ${ticket.lane}: waited ${timeoutMs}ms for the lane and is ` +
          `going ahead — a dispatch ahead of it never reported in.`
      );
      // Drop the stalled holder so the queue doesn't stay wedged behind it —
      // but only if it is still somebody else. Releasing our own ticket here
      // would lose the place of everyone behind us.
      const head = queues.get(ticket.lane)?.[0];
      if (head && head.id !== ticket.id) releaseLane({ lane: ticket.lane, id: head.id });
      done();
    }, timeoutMs);
    timer.unref?.();
    waiter.wake = done;
  });
}

/**
 * Give up this ticket's place, waking whoever is next.
 *
 * Idempotent, and safe to call for a ticket that is no longer the head: a
 * caller releases in a `finally` as a backstop even when the dispatch hook
 * already released it.
 */
export function releaseLane(ticket: LaneTicket): void {
  const queue = queues.get(ticket.lane);
  if (!queue) return;
  const at = queue.findIndex((w) => w.id === ticket.id);
  if (at === -1) return;
  queue.splice(at, 1);
  if (queue.length === 0) {
    queues.delete(ticket.lane);
    return;
  }
  // Only the head may proceed, and only the removal of a *previous* head can
  // have promoted one.
  if (at === 0) queue[0].wake();
}

/**
 * Release whatever currently holds the lane. This is what the dispatcher's
 * `onDispatched` hook calls: it knows a run on this lane has been accepted (or
 * finally refused) but not which ticket was waiting on that.
 */
export function releaseLaneHead(lane: string): void {
  const queue = queues.get(lane);
  if (!queue || queue.length === 0) return;
  releaseLane({ lane, id: queue[0].id });
}

/** How many messages are queued for a lane. For diagnostics and tests. */
export function laneQueueLength(lane: string): number {
  return queues.get(lane)?.length ?? 0;
}

/** Forget a lane's queue entirely. For tests. */
export function forgetLane(lane: string): void {
  queues.delete(lane);
}
