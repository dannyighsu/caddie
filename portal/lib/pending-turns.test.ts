/**
 * The floor under a message that couldn't reach its run (MAT-177).
 *
 * Steering covers almost every case. These are the ones it doesn't — the turn
 * was finishing, the injection was refused, the container is on an older image
 * — and the claim being tested is the one that matters most in the whole
 * ticket: the message runs later rather than disappearing.
 *
 * Run: node --test --experimental-strip-types lib/pending-turns.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import {
  holdTurn,
  drainPendingTurns,
  heldTurnCount,
  forgetPendingTurns,
  HOLD_CEILING_MS,
} from "./pending-turns.ts";

const CONV = "slack:C1:1700000000.1";

const never = async () => {
  throw new Error("should not have expired");
};

test.beforeEach(() => forgetPendingTurns(CONV));
test.afterEach(() => forgetPendingTurns(CONV));

test("a held message runs when the conversation is drained", async () => {
  const ran: string[] = [];
  holdTurn(CONV, {
    label: "follow-up",
    run: async () => void ran.push("follow-up"),
    expired: never,
  });
  assert.equal(heldTurnCount(CONV), 1);

  await drainPendingTurns(CONV);
  assert.deepEqual(ran, ["follow-up"]);
  assert.equal(heldTurnCount(CONV), 0);
});

test("held messages run oldest first — they are turns of one conversation", async () => {
  const ran: string[] = [];
  for (const label of ["first", "second", "third"]) {
    holdTurn(CONV, { label, run: async () => void ran.push(label), expired: never });
  }
  await drainPendingTurns(CONV);
  assert.deepEqual(ran, ["first", "second", "third"]);
});

test("a held message that finds the lane busy again is held again, not lost", async () => {
  // What the real path does: the held run re-enters `handleInboundMessage`,
  // which holds it a second time if the lane is still mid-turn.
  let tries = 0;
  const run = async () => {
    tries++;
    if (tries === 1) holdTurn(CONV, { label: "retry", run, expired: never });
  };
  holdTurn(CONV, { label: "retry", run, expired: never });

  await drainPendingTurns(CONV);
  // Attempted once and still held — a drain that picked its own output back up
  // would retry in a tight loop for as long as the lane stayed busy. The next
  // drain (the backstop timer, or the turn ahead of it finishing) takes it.
  assert.equal(tries, 1);
  assert.equal(heldTurnCount(CONV), 1);

  await drainPendingTurns(CONV);
  assert.equal(tries, 2);
  assert.equal(heldTurnCount(CONV), 0);
});

test("a message held past the ceiling is reported, not run and not silently dropped", async () => {
  let ranIt = false;
  let toldAbout = 0;
  holdTurn(
    CONV,
    {
      label: "stale",
      run: async () => void (ranIt = true),
      expired: async () => void toldAbout++,
    },
    // Held a long time ago.
    Date.now() - HOLD_CEILING_MS - 1000
  );

  await drainPendingTurns(CONV);
  assert.equal(ranIt, false);
  // The one thing that must never happen is the message vanishing without
  // anybody being told.
  assert.equal(toldAbout, 1);
  assert.equal(heldTurnCount(CONV), 0);
});

test("a held message whose run throws doesn't strand the ones behind it", async () => {
  const ran: string[] = [];
  holdTurn(CONV, {
    label: "bad",
    run: async () => {
      throw new Error("boom");
    },
    expired: never,
  });
  holdTurn(CONV, { label: "good", run: async () => void ran.push("good"), expired: never });

  await drainPendingTurns(CONV);
  assert.deepEqual(ran, ["good"]);
});

test("a second drain while one is running is a no-op, not a double run", async () => {
  const ran: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  holdTurn(CONV, {
    label: "slow",
    run: async () => {
      ran.push("slow");
      await gate;
    },
    expired: never,
  });

  const first = drainPendingTurns(CONV);
  // The turn that held the lane finishing, and the backstop timer, can both
  // land on the same conversation.
  await drainPendingTurns(CONV);
  release();
  await first;

  assert.deepEqual(ran, ["slow"]);
});

test("draining a conversation with nothing held is harmless", async () => {
  await drainPendingTurns("slack:C9:nothing-here");
});
