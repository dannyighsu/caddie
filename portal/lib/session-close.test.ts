/**
 * Tests for session-close: *when* a self-closed session's channel is archived.
 *
 * The rule is the whole point — the archive waits for the turn's answer to be
 * delivered into the channel, because a cloud session's last message is
 * relayed after its run ends and Slack refuses a post into an archived
 * channel. Slack itself is injected, so these are the ordering rules rather
 * than the plumbing.
 *
 * Run: node --test --experimental-strip-types lib/session-close.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  archivePendingFor,
  clearPendingArchives,
  deferArchive,
  flushArchive,
} from "./session-close.ts";

/** Records what Slack was asked to archive. */
function recorder(result: { ok: boolean; code?: string } = { ok: true }) {
  const calls: Array<{ channel: string; summaryTs?: string }> = [];
  return {
    calls,
    archive: async (channel: string, summaryTs?: string) => {
      calls.push({ channel, summaryTs });
      return result;
    },
  };
}

beforeEach(() => {
  clearPendingArchives();
});

test("a channel nobody closed is never archived by a delivery", async () => {
  // Every ordinary turn in every code channel takes this path, so it has to be
  // a no-op rather than a lookup that goes wrong quietly.
  const slack = recorder();
  assert.equal(archivePendingFor("C1"), false);
  assert.equal(await flushArchive("C1", slack.archive), false);
  assert.deepEqual(slack.calls, []);
});

test("a session that closed itself is archived once its answer is delivered", async () => {
  const slack = recorder();
  deferArchive("C1", "1733.0001");
  // Still open while the turn finishes: this is the window the session's own
  // final message is posted in.
  assert.equal(archivePendingFor("C1"), true);
  assert.deepEqual(slack.calls, []);

  assert.equal(await flushArchive("C1", slack.archive), true);
  // The closing report's ts travels, so Slack shares it back on the message
  // that asked for the session.
  assert.deepEqual(slack.calls, [{ channel: "C1", summaryTs: "1733.0001" }]);
});

test("the archive happens once, not on every later delivery", async () => {
  const slack = recorder();
  deferArchive("C1");
  assert.equal(await flushArchive("C1", slack.archive), true);
  assert.equal(await flushArchive("C1", slack.archive), false);
  assert.equal(slack.calls.length, 1);
});

test("only the channel that closed itself is archived", async () => {
  const slack = recorder();
  deferArchive("C1");
  assert.equal(await flushArchive("C2", slack.archive), false);
  assert.deepEqual(slack.calls, []);
  assert.equal(archivePendingFor("C1"), true);
});

test("a Slack refusal leaves the channel open instead of throwing at the handler", async () => {
  // The turn is over and its answer is already out. A channel left open with
  // its closing report in it is what `list_sessions` surfaces for the
  // orchestrator's own close_session to finish off.
  const slack = recorder({ ok: false, code: "restricted_action" });
  deferArchive("C1");
  assert.equal(await flushArchive("C1", slack.archive), false);
  assert.equal(slack.calls.length, 1);
});

test("a Slack client that throws is not allowed to take the handler down", async () => {
  deferArchive("C1");
  const archived = await flushArchive("C1", async () => {
    throw new Error("socket hang up");
  });
  assert.equal(archived, false);
});
