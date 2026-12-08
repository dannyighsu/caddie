/**
 * The lane gate's ordering rules (MAT-177).
 *
 * What is under test is not mutual exclusion — the lane's one-run-at-a-time
 * invariant lives in the runner — but *order*. Two messages that arrive in the
 * same second used to race to the container, and the loser was discarded. On
 * 2026-12-08 the loser was a session's own opening brief, so the session ran a
 * first turn that had never been told what it was for.
 *
 * Run: node --test --experimental-strip-types lib/lane-gate.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  claimLane,
  awaitLane,
  releaseLane,
  releaseLaneHead,
  laneQueueLength,
  forgetLane,
} from "./lane-gate.ts";

const LANE = "conv-test";

test.beforeEach(() => forgetLane(LANE));

test("the first claim doesn't wait", async () => {
  const ticket = claimLane(LANE);
  // Must resolve without anything releasing: a conversation with one message
  // in flight pays nothing for this.
  await awaitLane(ticket);
  releaseLane(ticket);
  assert.equal(laneQueueLength(LANE), 0);
});

test("a later claim waits for the earlier one, however it is released", async () => {
  const brief = claimLane(LANE);
  const reply = claimLane(LANE);

  let replyWent = false;
  const waiting = awaitLane(reply).then(() => {
    replyWent = true;
  });

  // Still behind the brief.
  await Promise.resolve();
  assert.equal(replyWent, false);
  assert.equal(laneQueueLength(LANE), 2);

  // The dispatcher's hook releases whoever holds the lane — it knows a run was
  // accepted, not which ticket was waiting on that.
  releaseLaneHead(LANE);
  await waiting;
  assert.equal(replyWent, true);
});

test("order is the order the claims were taken, not the order of the waits", async () => {
  // This is the whole point: `claimLane` is synchronous, so the caller that was
  // first in wall-clock order is first in line even though everything it does
  // next is asynchronous. The brief claims at `open_session` time and then goes
  // off to post, invite and write to the database.
  const brief = claimLane(LANE);
  const first = claimLane(LANE);
  const second = claimLane(LANE);

  const order: string[] = [];
  // Deliberately awaited in reverse, as the handlers would be if they raced.
  const waits = [
    awaitLane(second).then(() => order.push("second")),
    awaitLane(first).then(() => order.push("first")),
  ];

  releaseLane(brief);
  await waits[1];
  releaseLane(first);
  await waits[0];

  assert.deepEqual(order, ["first", "second"]);
});

test("releasing out of turn doesn't let the queue jump", async () => {
  const brief = claimLane(LANE);
  const middle = claimLane(LANE);
  const last = claimLane(LANE);

  let lastWent = false;
  const waiting = awaitLane(last).then(() => {
    lastWent = true;
  });

  // The middle message gave up (its handler threw before dispatching). The
  // brief still holds the lane, so nobody moves.
  releaseLane(middle);
  await Promise.resolve();
  assert.equal(lastWent, false);

  releaseLane(brief);
  await waiting;
  assert.equal(lastWent, true);
});

test("a release is idempotent, so a backstop `finally` is safe", () => {
  const ticket = claimLane(LANE);
  releaseLane(ticket);
  releaseLane(ticket);
  releaseLaneHead(LANE);
  assert.equal(laneQueueLength(LANE), 0);
});

test("a lost release degrades to a race rather than to silence", async () => {
  const stalled = claimLane(LANE);
  const waiting = claimLane(LANE);

  // Nothing ever releases `stalled`. After the ceiling the next message goes
  // anyway: an unordered message is bad, a message that never runs is the bug.
  await awaitLane(waiting, 5);
  assert.equal(laneQueueLength(LANE), 1);
  assert.equal(stalled.id < waiting.id, true);
});

test("a ticket whose claim was already released doesn't wait at all", async () => {
  const ticket = claimLane(LANE);
  releaseLane(ticket);
  // Not in the queue: nothing to wait for, and certainly not forever.
  await awaitLane(ticket);
});

test("lanes are independent", async () => {
  const a = claimLane("conv-a");
  const b = claimLane("conv-b");
  // Neither is behind the other; two conversations are two containers.
  await awaitLane(b);
  releaseLane(a);
  releaseLane(b);
  forgetLane("conv-a");
  forgetLane("conv-b");
});
