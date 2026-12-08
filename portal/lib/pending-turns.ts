/**
 * Pending turns — the floor under a message that could not reach its run.
 *
 * MAT-177's one unacceptable outcome is a dropped message. Steering removes
 * almost every reason for one: a message that arrives while the conversation's
 * container lane is mid-turn goes into that turn
 * (`harness/src/executor/remote.ts` § steer). But "almost" is not a guarantee,
 * and the cases left are real — the turn is finishing as the message lands, the
 * injection is refused, the lane's container is running an image from before
 * the steer endpoint existed. Before this module, each of those ended as a
 * failed run that delivered nothing: the person waited for a reply that was
 * never coming, which is exactly the bug.
 *
 * So: hold the message and run it as the conversation's **next** turn.
 *
 * The queue is per conversation and FIFO, because these are turns of one
 * conversation and a conversation has an order. Draining is serialized per
 * conversation for the same reason — and because a held message that finds the
 * lane busy again has to be held again rather than racing the turn that holds
 * it.
 *
 * Two things trigger a drain:
 *
 *   1. **The turn that held the lane finishing.** `handleInboundMessage` drains
 *      the conversation after its own run settles, which is the prompt, common
 *      case — the lane was busy with a turn in this very process.
 *   2. **A backstop timer.** The holder of the lane may not be a run this
 *      process is waiting on (a replay, a portal run, a process that restarted
 *      mid-turn). Without the timer, a message would sit held until the next
 *      inbound message happened to arrive, which is indistinguishable from
 *      dropping it.
 *
 * A message is held for at most `HOLD_CEILING_MS`. Past that the lane is not
 * merely busy — something is wrong with it — and the honest thing is to say so
 * in the conversation rather than keep a message in a queue nobody can see.
 *
 * In-process, like `./live-sessions` and `./lane-gate`: an install is one
 * `next start`. A portal restart loses what is held, which is why the ledger
 * row for a held message stays replayable from the Runs list.
 */

/** How often a backstop drain is attempted while anything is held. */
export const DRAIN_INTERVAL_MS = 30_000;

/**
 * How long a message may stay held before it is given up on and said so.
 *
 * Past the dispatcher's own run ceiling (70 minutes), so "the turn ahead of it
 * is still going" is never the reason this fires — by then that turn has been
 * failed for not finishing, and the lane is free.
 */
export const HOLD_CEILING_MS = 75 * 60 * 1000;

export interface HeldTurn {
  /**
   * Run the message. Normally `() => handleInboundMessage(params)` with the
   * very params the held message arrived with — including its `replyFn`, which
   * is a closure and so cannot be serialized or rebuilt later. That is why a
   * thunk is held rather than a record.
   */
  run: () => Promise<unknown>;
  /** What to tell the conversation when the message is given up on. */
  expired: (waitedMs: number) => Promise<unknown>;
  /** For logs: a short description of the message. */
  label: string;
  /** When it was held (ms epoch). */
  heldAt: number;
}

interface Queue {
  held: HeldTurn[];
  timer: NodeJS.Timeout | null;
  draining: boolean;
}

const queues = new Map<string, Queue>();

function queueFor(externalId: string): Queue {
  const existing = queues.get(externalId);
  if (existing) return existing;
  const created: Queue = { held: [], timer: null, draining: false };
  queues.set(externalId, created);
  return created;
}

function armBackstop(externalId: string): void {
  const queue = queueFor(externalId);
  if (queue.timer || queue.held.length === 0) return;
  queue.timer = setTimeout(() => {
    queue.timer = null;
    void drainPendingTurns(externalId);
  }, DRAIN_INTERVAL_MS);
  // A held message must not keep the process alive on its own account.
  queue.timer.unref?.();
}

/**
 * Hold a message to run as this conversation's next turn.
 *
 * `now` is injectable so the ceiling can be tested without waiting out
 * 75 minutes.
 */
export function holdTurn(
  externalId: string,
  turn: Omit<HeldTurn, "heldAt">,
  now: number = Date.now()
): void {
  const queue = queueFor(externalId);
  queue.held.push({ ...turn, heldAt: now });
  console.log(
    `[PendingTurns] ${externalId}: holding "${turn.label}" to run as the next ` +
      `turn (${queue.held.length} held)`
  );
  armBackstop(externalId);
}

/**
 * Run everything held for this conversation, oldest first.
 *
 * Takes the queue as a **batch**, and leaves anything held *during* the drain
 * for the next one. That matters more than it looks: a held message that finds
 * the lane busy again is held again by the same path that held it the first
 * time, and a drain that kept picking its own output back up would retry it in
 * a tight loop — hammering the executor for as long as the lane stayed busy.
 * Re-held messages wait for the backstop timer instead, which is the pause this
 * situation calls for.
 *
 * Serialized per conversation on top of that: a second call while a drain is
 * running returns immediately, since both of this module's triggers can land on
 * one conversation at once.
 *
 * Never throws. A held message whose run fails has already reported that
 * failure the way any other turn does.
 */
export async function drainPendingTurns(
  externalId: string,
  now: () => number = Date.now
): Promise<void> {
  const queue = queues.get(externalId);
  if (!queue || queue.draining) return;
  queue.draining = true;
  try {
    const batch = queue.held.splice(0);
    for (const next of batch) {
      const waited = now() - next.heldAt;
      if (waited > HOLD_CEILING_MS) {
        console.error(
          `[PendingTurns] ${externalId}: giving up on "${next.label}" after ` +
            `${Math.round(waited / 60_000)}m held — the lane never freed.`
        );
        await next.expired(waited).catch((err) => {
          console.error(`[PendingTurns] ${externalId}: could not report the expiry:`, err);
        });
        continue;
      }
      console.log(
        `[PendingTurns] ${externalId}: running held message "${next.label}" ` +
          `(held ${Math.round(waited / 1000)}s)`
      );
      await next.run().catch((err) => {
        // The run reports its own failure through the ledger and the channel;
        // this is only here so one bad held message doesn't strand the rest.
        console.error(
          `[PendingTurns] ${externalId}: held message "${next.label}" failed:`,
          err
        );
      });
    }
  } finally {
    queue.draining = false;
    if (queue.held.length === 0) {
      if (queue.timer) clearTimeout(queue.timer);
      queues.delete(externalId);
    } else {
      armBackstop(externalId);
    }
  }
}

/** How many messages are held for a conversation. For diagnostics and tests. */
export function heldTurnCount(externalId: string): number {
  return queues.get(externalId)?.held.length ?? 0;
}

/** Drop what's held for a conversation without running it. For tests. */
export function forgetPendingTurns(externalId: string): void {
  const queue = queues.get(externalId);
  if (queue?.timer) clearTimeout(queue.timer);
  queues.delete(externalId);
}
