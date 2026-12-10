/**
 * Tests for conversation-activity: a code channel shows `processing` while its
 * conversation has a turn running or held, and `active` only once it has none
 * — whichever path started the turn.
 *
 * The scenario these exist for (2026-12-10): a session's opening turn was
 * running, a second message arrived and was folded into it (or held behind
 * it), that message's handler returned at once — and the channel showed idle
 * for the half hour the real turn still had to run. Each test drives the holds
 * the way ./messaging takes them: one per `handleInboundMessage` for its whole
 * length, and one per held message until it has run.
 *
 * Run: node --test --experimental-strip-types lib/conversation-activity.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  beginActivity,
  forceIdle,
  isConversationBusy,
  resetActivity,
  setActivitySink,
  statusSettled,
  takeUpdateBudget,
} from "./conversation-activity.ts";

const CHANNEL = "C0SESSION";
const EXTERNAL_ID = `slack:${CHANNEL}`;

/** Records every status write and archive flush, in order. */
function recorder() {
  const log: string[] = [];
  setActivitySink({
    setStatus: async (channel, status) => {
      log.push(`${channel}:${status}`);
    },
    flushArchive: async (channel) => {
      log.push(`${channel}:flush`);
    },
    channelOf: (externalId) => (externalId.startsWith("slack:") && externalId.split(":").length === 2 ? externalId.slice(6) : null),
  });
  return {
    log,
    /** The status the channel shows now. */
    status: async () => {
      await statusSettled(CHANNEL);
      const last = [...log].reverse().find((l) => !l.endsWith(":flush"));
      return last?.split(":")[1];
    },
  };
}

beforeEach(() => resetActivity());

test("a message folded into the running turn returns, and the channel stays processing until the turn ends", async () => {
  const r = recorder();
  // open_session's first turn: its handleInboundMessage holds the turn.
  const firstTurn = beginActivity(EXTERNAL_ID);
  assert.equal(await r.status(), "processing");

  // A second message in the channel is steered into that turn; its handler
  // returns at once and lets go.
  const steered = beginActivity(EXTERNAL_ID);
  steered();
  assert.equal(await r.status(), "processing");
  assert.equal(isConversationBusy(EXTERNAL_ID), true);
  assert.ok(!r.log.includes(`${CHANNEL}:active`), "never showed idle while the turn ran");

  // The real turn ends.
  firstTurn();
  assert.equal(await r.status(), "active");
  assert.equal(isConversationBusy(EXTERNAL_ID), false);
});

test("a held message keeps the channel processing past the turn it waited behind, until it has run", async () => {
  const r = recorder();
  const firstTurn = beginActivity(EXTERNAL_ID);

  // The second message can't be steered: it is held, and its handler returns.
  const secondHandler = beginActivity(EXTERNAL_ID);
  const held = beginActivity(EXTERNAL_ID);
  secondHandler();
  assert.equal(await r.status(), "processing");

  // The first turn ends; the held message is drained. Its run takes a hold
  // before the held one is released (`run` in ./messaging), so there is no gap.
  firstTurn();
  const heldRun = beginActivity(EXTERNAL_ID);
  held();
  assert.equal(await r.status(), "processing");
  assert.ok(!r.log.includes(`${CHANNEL}:active`), "no idle flicker between the two turns");

  heldRun();
  assert.equal(await r.status(), "active");
});

test("a held message whose holder is not in this process still keeps the channel busy", async () => {
  // The turn ahead of it belongs to a handler that died with a redeploy: the
  // only thing saying the conversation is busy is the held message itself.
  const r = recorder();
  const handler = beginActivity(EXTERNAL_ID);
  const held = beginActivity(EXTERNAL_ID);
  handler();
  assert.equal(await r.status(), "processing");
  held(); // given up on, or run
  assert.equal(await r.status(), "active");
});

test("a pending self-close archive is flushed only when the conversation goes idle, after the status write", async () => {
  const r = recorder();
  const a = beginActivity(EXTERNAL_ID);
  const b = beginActivity(EXTERNAL_ID);
  a();
  await statusSettled(CHANNEL);
  assert.ok(!r.log.includes(`${CHANNEL}:flush`));
  b();
  await statusSettled(CHANNEL);
  const active = r.log.lastIndexOf(`${CHANNEL}:active`);
  const flush = r.log.lastIndexOf(`${CHANNEL}:flush`);
  assert.ok(active !== -1 && flush > active, `flush after the ready write: ${r.log.join(", ")}`);
});

test("release is idempotent", async () => {
  const r = recorder();
  const a = beginActivity(EXTERNAL_ID);
  const b = beginActivity(EXTERNAL_ID);
  a();
  a();
  assert.equal(isConversationBusy(EXTERNAL_ID), true);
  b();
  assert.equal(await r.status(), "active");
});

test("forceIdle settles an orphaned turn, without flushing an archive, and a late release is a no-op", async () => {
  const r = recorder();
  const stuck = beginActivity(EXTERNAL_ID);
  forceIdle(EXTERNAL_ID);
  assert.equal(await r.status(), "active");
  assert.ok(!r.log.includes(`${CHANNEL}:flush`), "the stale-archive sweep owns that case");

  const next = beginActivity(EXTERNAL_ID);
  stuck(); // the stuck handler settles after all
  assert.equal(isConversationBusy(EXTERNAL_ID), true, "doesn't release somebody else's hold");
  next();
  assert.equal(await r.status(), "active");
});

test("a conversation that isn't a code channel is tracked but sets no status", async () => {
  const r = recorder();
  const thread = "slack:C0OTHER:1700000000.1";
  const done = beginActivity(thread);
  assert.equal(isConversationBusy(thread), true);
  done();
  await statusSettled("C0OTHER");
  assert.deepEqual(r.log, []);
});

test("the update budget is per busy stretch", () => {
  recorder();
  const turn = beginActivity(EXTERNAL_ID);
  assert.deepEqual(takeUpdateBudget(EXTERNAL_ID, 2), { ok: true, used: 1 });
  // A steered message joins the same turn and shares its budget.
  const steered = beginActivity(EXTERNAL_ID);
  steered();
  assert.deepEqual(takeUpdateBudget(EXTERNAL_ID, 2), { ok: true, used: 2 });
  assert.equal(takeUpdateBudget(EXTERNAL_ID, 2).ok, false);
  turn();

  // The next turn starts with a fresh one.
  const next = beginActivity(EXTERNAL_ID);
  assert.deepEqual(takeUpdateBudget(EXTERNAL_ID, 2), { ok: true, used: 1 });
  next();
});
