/**
 * Tests for inbound poll health — the deadline wrapper, the stuck-poll rule and
 * the stall/throttle decisions that decide whether a dead inbound poller is
 * audible.
 *
 * The case that matters most is "a dispatch that never settles": that is the
 * shape of the 2026-11-20 outage, and before the deadline existed it stopped
 * inbound email for five days without throwing anything.
 *
 * The cases after it are the three ways the fix for that outage then cried
 * wolf: a queue snapshot taken before the dispatch loop and read after it, an
 * age measured from receipt rather than from first sighting, and a dispatch
 * deadline shorter than the run it awaits.
 *
 * Run: node --test --experimental-strip-types lib/gmail/poll-health.test.ts
 * (also wired as `pnpm test` in package.json)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  withTimeout,
  TimeoutError,
  initialStatus,
  isPollStuck,
  detectStall,
  reconcileQueue,
  shouldAlert,
  hasRecovered,
  formatStallAlert,
  describePollerHealth,
  errorSignature,
  NO_PROGRESS_MS,
  QUEUE_STALL_MS,
  RE_ALERT_MS,
  DISPATCH_TIMEOUT_MS,
  type PollerStatus,
} from "./poll-health.ts";
import { DEFAULT_AGENT_TIMEOUT_MS } from "@caddie/harness";

const T0 = Date.UTC(2026, 10, 20, 19, 14, 0); // the last good dispatch
const MIN = 60_000;

function status(overrides: Partial<PollerStatus> = {}): PollerStatus {
  return { ...initialStatus(true, T0), lastPollStartedAt: T0, lastProgressAt: T0, ...overrides };
}

// --- withTimeout ---

test("a promise that settles in time passes its value through", async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 1000, "fetch"), 7);
});

test("a promise that never settles rejects, so the caller is freed", async () => {
  const never = new Promise<number>(() => {});
  await assert.rejects(
    () => withTimeout(never, 10, "dispatch abc123"),
    (err: unknown) => {
      assert.ok(err instanceof TimeoutError);
      assert.equal((err as TimeoutError).label, "dispatch abc123");
      assert.match((err as Error).message, /did not settle within 10ms/);
      return true;
    },
  );
});

test("a rejection is passed through unchanged rather than masked as a timeout", async () => {
  const boom = new Error("Redis unreachable");
  await assert.rejects(() => withTimeout(Promise.reject(boom), 1000, "claim"), /Redis unreachable/);
});

// --- isPollStuck ---

test("a poll making progress is not stuck", () => {
  const s = status({ lastProgressAt: T0 + 5 * MIN });
  assert.equal(isPollStuck(s, T0 + 6 * MIN), false);
});

test("a poll whose steps have all overrun their own deadlines is stuck", () => {
  // Every step is bounded, so no progress past the bound means something
  // escaped its deadline — exactly the condition that wedged the latch.
  const s = status();
  assert.equal(isPollStuck(s, T0 + NO_PROGRESS_MS + 1), true);
});

test("a slow but legitimate dispatch is not abandoned mid-run", () => {
  // NO_PROGRESS_MS must exceed the dispatch deadline, or a long agent run
  // would be abandoned while still working normally.
  const s = status();
  assert.equal(isPollStuck(s, T0 + 15 * MIN), false);
});

test("a poller that has never polled cannot be stuck", () => {
  const s = initialStatus(true, T0);
  assert.equal(isPollStuck(s, T0 + 10 * NO_PROGRESS_MS), false);
});

// --- detectStall ---

test("mail sitting unhandled past the stall window is reported", () => {
  const s = status({ queueDepth: 4, oldestQueuedAt: T0 });
  const stall = detectStall(s, T0 + QUEUE_STALL_MS + MIN);
  assert.ok(stall);
  assert.equal(stall.kind, "queue-backlog");
  assert.match(stall.detail, /4 unread message\(s\)/);
});

test("the five-day outage would have been caught on the first tick after it began", () => {
  const s = status({ queueDepth: 1, oldestQueuedAt: T0, lastDispatchAt: T0 });
  // Not yet: a message a few minutes old is just a message in flight.
  assert.equal(detectStall(s, T0 + 5 * MIN), null);
  // Within the hour, it is a stall — not five days later via a human asking.
  assert.ok(detectStall(s, T0 + 20 * MIN));
});

test("an empty queue is not a stall, however long since the last dispatch", () => {
  // A quiet mailbox is the normal case and must never alert.
  const s = status({ queueDepth: 0, lastDispatchAt: T0, lastPollCompletedAt: T0 + 5 * 24 * 60 * MIN });
  assert.equal(detectStall(s, T0 + 5 * 24 * 60 * MIN), null);
});

test("one failed poll is noise; three in a row is news", () => {
  const one = status({ consecutivePollErrors: 1, lastPollError: "ETIMEDOUT" });
  assert.equal(detectStall(one, T0), null);
  const three = status({ consecutivePollErrors: 3, lastPollError: "ETIMEDOUT" });
  const stall = detectStall(three, T0);
  assert.ok(stall);
  assert.equal(stall.kind, "poll-errors");
});

test("a disabled poller never alerts", () => {
  const s = { ...initialStatus(false, T0), queueDepth: 9, oldestQueuedAt: T0 };
  assert.equal(detectStall(s, T0 + 10 * QUEUE_STALL_MS), null);
});

// --- deadline invariants ---

test("the dispatch deadline outlasts the run it awaits", () => {
  // Shorter, and the dispatcher releases the claim on a run that is still
  // going: the next tick re-dispatches it and the agent answers twice. This is
  // the 2026-11-28 duplicate-dispatch bug, as an invariant.
  assert.ok(DISPATCH_TIMEOUT_MS > DEFAULT_AGENT_TIMEOUT_MS);
  // ...and the no-progress bound outlasts the dispatch deadline, or a slow but
  // healthy dispatch would be abandoned mid-run.
  assert.ok(NO_PROGRESS_MS > DISPATCH_TIMEOUT_MS);
});

// --- reconcileQueue ---

const RECEIVED_OVERNIGHT = T0 - 10 * 60 * MIN; // landed ~10.5h before anything polled

test("mail that was old on arrival is not a stall on the poll that first sees it", () => {
  // The daily false alarm: one punctual overnight message, picked up on the
  // first poll after it landed, reported as a ten-hour backlog.
  const seen = new Map<string, number>();
  const q = reconcileQueue(seen, [{ id: "dmarc", receivedAt: RECEIVED_OVERNIGHT }], T0);
  assert.equal(q.queueDepth, 1);
  assert.equal(q.oldestQueuedAt, T0);
  assert.equal(detectStall(status({ ...q }), T0 + 2 * MIN), null);
});

test("the receipt time is still reported, so an overnight pickup lag stays visible", () => {
  const q = reconcileQueue(new Map(), [{ id: "dmarc", receivedAt: RECEIVED_OVERNIGHT }], T0);
  assert.equal(q.oldestReceivedAt, RECEIVED_OVERNIGHT);
  const backlog = { kind: "queue-backlog" as const, detail: "1 unread", signature: "queue-backlog" };
  const body = formatStallAlert("the agent", backlog, status({ ...q, lastDispatchAt: T0 }));
  assert.ok(body.includes(`Oldest queued message was received: ${new Date(RECEIVED_OVERNIGHT).toISOString()}`));
});

test("a message seen and still undispatched past the window is a stall", () => {
  const seen = new Map<string, number>();
  reconcileQueue(seen, [{ id: "m1", receivedAt: T0 }], T0);
  // Two more polls, each finding it still queued: the stamp must not be reset.
  const q = reconcileQueue(seen, [{ id: "m1", receivedAt: T0 }], T0 + QUEUE_STALL_MS + MIN);
  assert.equal(q.oldestQueuedAt, T0);
  const stalled = detectStall(status({ ...q }), T0 + QUEUE_STALL_MS + MIN);
  assert.ok(stalled);
  assert.equal(stalled.kind, "queue-backlog");
  assert.match(stalled.detail, /since it was first seen/);
});

test("a queue emptied by the dispatch loop reports empty, not the queue it was found with", () => {
  // The other half of the false alarm: the stall check ran against the
  // pre-dispatch snapshot, so mail the poll had just delivered looked like
  // a backlog. Re-reconciling with what is left is what fixes it.
  const seen = new Map<string, number>();
  reconcileQueue(seen, [{ id: "dmarc", receivedAt: RECEIVED_OVERNIGHT }], T0);
  const after = reconcileQueue(seen, [], T0 + 25_000);
  assert.deepEqual(after, { queueDepth: 0 });
  assert.equal(seen.size, 0); // and the handled message is forgotten
  assert.equal(detectStall(status({ ...after }), T0 + 25_000), null);
});

test("a message that leaves the queue and returns is timed from when it returned", () => {
  const seen = new Map<string, number>();
  reconcileQueue(seen, [{ id: "m1" }], T0);
  reconcileQueue(seen, [], T0 + MIN);
  const q = reconcileQueue(seen, [{ id: "m1" }], T0 + 2 * MIN);
  assert.equal(q.oldestQueuedAt, T0 + 2 * MIN);
});

test("the oldest queued message sets the age, not the newest", () => {
  const seen = new Map<string, number>();
  reconcileQueue(seen, [{ id: "old", receivedAt: T0 }], T0);
  const q = reconcileQueue(
    seen,
    [{ id: "old", receivedAt: T0 }, { id: "new", receivedAt: T0 + 10 * MIN }],
    T0 + 10 * MIN,
  );
  assert.equal(q.queueDepth, 2);
  assert.equal(q.oldestQueuedAt, T0);
  assert.equal(q.oldestReceivedAt, T0);
});

test("a queue with no usable receipt dates still reports a depth and an age", () => {
  const q = reconcileQueue(new Map(), [{ id: "m1" }, { id: "m2", receivedAt: 0 }], T0);
  assert.equal(q.queueDepth, 2);
  assert.equal(q.oldestQueuedAt, T0);
  assert.equal(q.oldestReceivedAt, undefined);
});

// --- shouldAlert ---

const stall = { kind: "queue-backlog" as const, detail: "4 unread", signature: "queue-backlog" };

test("the first sighting of a problem alerts", () => {
  assert.equal(shouldAlert({}, stall, T0), true);
});

test("the same problem stays quiet until the re-alert window passes", () => {
  const state = { lastAlertAt: T0, lastSignature: "queue-backlog" };
  assert.equal(shouldAlert(state, stall, T0 + MIN), false);
  assert.equal(shouldAlert(state, stall, T0 + RE_ALERT_MS), true);
});

test("a different problem alerts immediately — different news", () => {
  const state = { lastAlertAt: T0, lastSignature: "poll-errors:ETIMEDOUT" };
  assert.equal(shouldAlert(state, stall, T0 + MIN), true);
});

// --- hasRecovered ---
//
// The 2026-12-08 flap: a DNS outage on the host made every poll fail, and
// because the failing call is the one that lists the queue, the queue read
// empty and detectStall saw nothing wrong. Recovery was announced off that
// silence, which also cleared the throttle, so the next failed poll alerted
// again. Recovery now needs a clean poll to point at.

const alerted = { lastAlertAt: T0, lastSignature: "poll-errors:ETIMEDOUT" };

test("an unreadable queue is not a recovery — a clean poll is", () => {
  // Mid-outage: polls are failing but the counter has not yet reached the
  // alert threshold, so no stall is *detectable*. Nothing has recovered.
  const blind = status({ consecutivePollErrors: 2, lastPollError: "EAI_AGAIN", queueDepth: 0 });
  assert.equal(detectStall(blind, T0 + MIN), null);
  assert.equal(hasRecovered(blind, alerted, T0 + MIN), false);

  // A poll that completed cleanly after the alert is the evidence required.
  const clean = status({ queueDepth: 0, lastPollCompletedAt: T0 + MIN });
  assert.equal(hasRecovered(clean, alerted, T0 + 2 * MIN), true);
});

test("a poll that completed before the alert does not count as recovery", () => {
  const stale = status({ queueDepth: 0, lastPollCompletedAt: T0 - MIN });
  assert.equal(hasRecovered(stale, alerted, T0 + MIN), false);
});

test("recovery is never announced while a stall is still detectable", () => {
  const stalled = status({ consecutivePollErrors: 7, lastPollError: "EAI_AGAIN", lastPollCompletedAt: T0 + MIN });
  assert.notEqual(detectStall(stalled, T0 + 2 * MIN), null);
  assert.equal(hasRecovered(stalled, alerted, T0 + 2 * MIN), false);
});

test("a healthy poller that never alerted has nothing to recover from", () => {
  const healthy = status({ queueDepth: 0, lastPollCompletedAt: T0 + MIN });
  assert.equal(hasRecovered(healthy, {}, T0 + 2 * MIN), false);
});

test("a problem that clears and returns stays throttled — the flap case", () => {
  // The poller keeps alertState across a recovery, so the same signature
  // coming straight back is collapsed rather than re-alerting every cycle.
  const same = { kind: "poll-errors" as const, detail: "7 consecutive", signature: "poll-errors:ETIMEDOUT" };
  assert.equal(shouldAlert(alerted, same, T0 + MIN), false);
  assert.equal(shouldAlert(alerted, same, T0 + RE_ALERT_MS), true);
});

// --- signatures ---

test("the signature ignores digits so repeats of one error collapse", () => {
  assert.equal(
    errorSignature("dispatch 18f2 did not settle within 900000ms at 19:14:02"),
    errorSignature("dispatch 18f2 did not settle within 900000ms at 20:15:41"),
  );
  assert.notEqual(errorSignature("Redis unreachable"), errorSignature("Gmail 403"));
});

// --- message text ---

test("the alert says mail is not lost, and that Slack still works", () => {
  const body = formatStallAlert("the agent", stall, status({ lastDispatchAt: T0, queueDepth: 4 }));
  assert.match(body, /still in the mailbox/);
  assert.match(body, /Slack is unaffected/);
  assert.match(body, /2026-11-20T19:14:00/); // last successful dispatch, so the gap is visible
});

test("health reports a stall as an error and a quiet mailbox as ok", () => {
  const stalled = describePollerHealth(
    status({ queueDepth: 2, oldestQueuedAt: T0 }),
    T0 + QUEUE_STALL_MS + MIN,
  );
  assert.equal(stalled.status, "error");

  const quiet = describePollerHealth(status({ queueDepth: 0, lastPollCompletedAt: T0 }), T0 + MIN);
  assert.equal(quiet.status, "ok");

  assert.equal(describePollerHealth(initialStatus(false, T0), T0).status, "skipped");
});
