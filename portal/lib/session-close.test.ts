/**
 * Tests for session-close: *when* a self-closed session's channel is archived.
 *
 * The rule is the whole point — the archive waits for the turn's answer to be
 * delivered into the channel, because a cloud session's last message is
 * relayed after its run ends and Slack refuses a post into an archived
 * channel. The register is durable now (a column on the conversation), so the
 * other half is the sweep that finishes an archive nobody was left to flush.
 * Slack, the store and the ledger are injected, so these are the ordering
 * rules rather than the plumbing.
 *
 * Run: node --test --experimental-strip-types lib/session-close.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  archiveNow,
  archivePendingFor,
  deferArchive,
  flushArchive,
  flushStaleArchives,
  memoryArchiveStore,
  persistentCloseRefusal,
  STALE_ARCHIVE_GRACE_MS,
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

/** A fresh store and Slack per test — nothing shared through the module. */
function setup(result?: { ok: boolean; code?: string }) {
  const store = memoryArchiveStore();
  const slack = recorder(result);
  return { store, slack, deps: { store, archive: slack.archive } };
}

const T0 = new Date("2026-12-09T23:30:00Z");
const later = (ms: number) => new Date(T0.getTime() + ms);

test("a channel nobody closed is never archived by a delivery", async () => {
  // Every ordinary turn in every code channel takes this path, so it has to be
  // a no-op rather than a lookup that goes wrong quietly.
  const { deps, slack } = setup();
  assert.equal(await archivePendingFor("C1", deps), false);
  assert.equal(await flushArchive("C1", deps), false);
  assert.deepEqual(slack.calls, []);
});

test("a session that closed itself is archived once its answer is delivered", async () => {
  const { deps, slack } = setup();
  assert.equal(await deferArchive("C1", "1733.0001", deps), true);
  // Still open while the turn finishes: this is the window the session's own
  // final message is posted in.
  assert.equal(await archivePendingFor("C1", deps), true);
  assert.deepEqual(slack.calls, []);

  assert.equal(await flushArchive("C1", deps), true);
  // The closing report's ts travels, so Slack shares it back on the message
  // that asked for the session.
  assert.deepEqual(slack.calls, [{ channel: "C1", summaryTs: "1733.0001" }]);
});

test("the archive happens once, not on every later delivery", async () => {
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, deps);
  assert.equal(await flushArchive("C1", deps), true);
  assert.equal(await flushArchive("C1", deps), false);
  assert.equal(slack.calls.length, 1);
});

test("only the channel that closed itself is archived", async () => {
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, deps);
  assert.equal(await flushArchive("C2", deps), false);
  assert.deepEqual(slack.calls, []);
  assert.equal(await archivePendingFor("C1", deps), true);
});

test("a Slack refusal leaves the channel open instead of throwing at the handler", async () => {
  // The turn is over and its answer is already out. A channel left open with
  // its closing report in it is what `list_sessions` surfaces for the
  // orchestrator's own close_session to finish off.
  const { deps, slack } = setup({ ok: false, code: "restricted_action" });
  await deferArchive("C1", undefined, deps);
  assert.equal(await flushArchive("C1", deps), false);
  assert.equal(slack.calls.length, 1);
});

test("a Slack client that throws is not allowed to take the handler down", async () => {
  const { store } = setup();
  await deferArchive("C1", undefined, { store });
  const archived = await flushArchive("C1", {
    store,
    archive: async () => {
      throw new Error("socket hang up");
    },
  });
  assert.equal(archived, false);
});

test("a store that can't be written reports it rather than throwing at close_session", async () => {
  const store = memoryArchiveStore();
  store.set = async () => {
    throw new Error("connection terminated");
  };
  assert.equal(await deferArchive("C1", undefined, { store }), false);
});

test("the register outlives the process that wrote it", async () => {
  // The 2026-12-09 failure: the close was registered, the process went away,
  // and the entry went with it. A second process — a second set of functions
  // over the same store — finds it and archives on its first delivery.
  const { store, slack } = setup();
  await deferArchive("C1", "1733.0002", { store, now: T0 });
  assert.equal(await flushArchive("C1", { store, archive: slack.archive }), true);
  assert.deepEqual(slack.calls, [{ channel: "C1", summaryTs: "1733.0002" }]);
});

// --- The sweep for an archive nobody flushed ---

test("the sweep leaves an archive alone inside its grace period", async () => {
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, { ...deps, now: T0 });
  const archived = await flushStaleArchives({
    ...deps,
    now: later(STALE_ARCHIVE_GRACE_MS - 1),
    runningIn: async () => new Set(),
  });
  assert.deepEqual(archived, []);
  assert.deepEqual(slack.calls, []);
});

test("the sweep never archives under a turn that may still answer", async () => {
  // The MAT-188 shape: the session closed itself from a turn orphaned by a
  // redeploy. Until the ledger stops calling that turn running, its answer
  // may yet be delivered, and the channel has to be there for it.
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, { ...deps, now: T0 });
  const archived = await flushStaleArchives({
    ...deps,
    now: later(STALE_ARCHIVE_GRACE_MS * 6),
    runningIn: async (channels) => new Set(channels),
  });
  assert.deepEqual(archived, []);
  assert.deepEqual(slack.calls, []);
});

test("the sweep archives one left behind once its grace has passed and nothing runs", async () => {
  const { deps, slack, store } = setup();
  await deferArchive("C1", "1733.0003", { ...deps, now: T0 });
  await deferArchive("C2", undefined, { ...deps, now: later(STALE_ARCHIVE_GRACE_MS) });
  const asked: string[][] = [];
  const archived = await flushStaleArchives({
    ...deps,
    now: later(STALE_ARCHIVE_GRACE_MS + 1),
    runningIn: async (channels) => {
      asked.push(channels);
      return new Set();
    },
  });
  // Only the stale one is asked about and archived; the fresh one waits.
  assert.deepEqual(asked, [["C1"]]);
  assert.deepEqual(archived, ["C1"]);
  assert.deepEqual(slack.calls, [{ channel: "C1", summaryTs: "1733.0003" }]);
  assert.equal(await archivePendingFor("C2", { store }), true);
});

test("a ledger it can't read means nothing is archived this tick", async () => {
  // Late is the failure worth having; early is the one that loses an answer.
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, { ...deps, now: T0 });
  const archived = await flushStaleArchives({
    ...deps,
    now: later(STALE_ARCHIVE_GRACE_MS * 2),
    runningIn: async () => {
      throw new Error("ledger down");
    },
  });
  assert.deepEqual(archived, []);
  assert.deepEqual(slack.calls, []);
});

test("an archive the sweep and a delivery race for happens once", async () => {
  const { deps, slack } = setup();
  await deferArchive("C1", undefined, { ...deps, now: T0 });
  const [swept, delivered] = await Promise.all([
    flushStaleArchives({ ...deps, now: later(STALE_ARCHIVE_GRACE_MS), runningIn: async () => new Set() }),
    flushArchive("C1", deps),
  ]);
  assert.equal(slack.calls.length, 1);
  assert.equal(swept.length + (delivered ? 1 : 0), 1);
});

// --- the closed session's lane state ---------------------------------------

/** Records discards; `fail` makes each one reject, as a dead executor would. */
function discards(fail = false) {
  const calls: Array<{ channel: string; override?: boolean }> = [];
  return {
    calls,
    discardLaneState: async (channel: string, opts?: { override?: boolean }) => {
      calls.push({ channel, ...(opts?.override && { override: true }) });
      if (fail) throw new Error("executor unreachable");
      return "discarded";
    },
  };
}

test("a self-closed session's lane state is discarded once its channel is archived", async () => {
  const { deps } = setup();
  const lane = discards();
  await deferArchive("C1", "1733.0001", deps);
  assert.equal(await flushArchive("C1", { ...deps, discardLaneState: lane.discardLaneState }), true);
  assert.deepEqual(lane.calls, [{ channel: "C1" }]);
});

test("a delivery into a channel nobody closed discards nothing", async () => {
  const { deps } = setup();
  const lane = discards();
  await flushArchive("C1", { ...deps, discardLaneState: lane.discardLaneState });
  assert.deepEqual(lane.calls, []);
});

test("a channel Slack refused to archive keeps its lane state: it can still take turns", async () => {
  const { deps } = setup({ ok: false, code: "restricted_action" });
  const lane = discards();
  await deferArchive("C1", undefined, deps);
  assert.equal(await flushArchive("C1", { ...deps, discardLaneState: lane.discardLaneState }), false);
  assert.deepEqual(lane.calls, []);
});

test("a failed discard never fails the archive", async () => {
  const { deps, slack } = setup();
  const lane = discards(true);
  await deferArchive("C1", undefined, deps);
  assert.equal(await flushArchive("C1", { ...deps, discardLaneState: lane.discardLaneState }), true);
  assert.equal(slack.calls.length, 1);
  assert.equal(lane.calls.length, 1);
});

test("the sweep's archive discards the lane state too", async () => {
  const { deps } = setup();
  const lane = discards();
  await deferArchive("C1", undefined, { ...deps, now: T0 });
  const archived = await flushStaleArchives({
    ...deps,
    discardLaneState: lane.discardLaneState,
    now: later(STALE_ARCHIVE_GRACE_MS),
    runningIn: async () => new Set(),
  });
  assert.deepEqual(archived, ["C1"]);
  assert.deepEqual(lane.calls, [{ channel: "C1" }]);
});

test("the orchestrator's override archives now and discards as the override", async () => {
  const { deps, slack } = setup();
  const lane = discards();
  assert.deepEqual(await archiveNow("C1", "1733.0002", { ...deps, discardLaneState: lane.discardLaneState }), {
    ok: true,
  });
  assert.deepEqual(slack.calls, [{ channel: "C1", summaryTs: "1733.0002" }]);
  assert.deepEqual(lane.calls, [{ channel: "C1", override: true }]);
});

test("the override's failed discard is not its failure, and a refused archive discards nothing", async () => {
  const ok = setup();
  const failing = discards(true);
  assert.equal((await archiveNow("C1", undefined, { ...ok.deps, discardLaneState: failing.discardLaneState })).ok, true);
  assert.equal(failing.calls.length, 1);

  const refused = setup({ ok: false, code: "not_in_channel" });
  const lane = discards();
  assert.equal((await archiveNow("C1", undefined, { ...refused.deps, discardLaneState: lane.discardLaneState })).ok, false);
  assert.deepEqual(lane.calls, []);
});

// --- Persistent sessions ---

const lookupOf = (rows: Record<string, { title: string | null } | null>) => {
  const asked: string[] = [];
  return {
    asked,
    lookup: async (channel: string) => {
      asked.push(channel);
      return rows[channel] ?? null;
    },
  };
};

test("a persistent session's close is refused, with the reason and the override named", async () => {
  const { lookup, asked } = lookupOf({ C0STAND: { title: "[PERSISTENT] nightly-fix" } });
  const refusal = await persistentCloseRefusal("C0STAND", { lookup });
  assert.ok(refusal);
  assert.equal(refusal.persistent, true);
  assert.match(refusal.error, /persistent session/);
  assert.match(refusal.error, /\[PERSISTENT\]/);
  assert.match(refusal.error, /force: true/);
  assert.match(refusal.error, /nothing was posted/);
  assert.deepEqual(asked, ["C0STAND"]);
});

test("force closes a persistent session, without even asking", async () => {
  const { lookup, asked } = lookupOf({ C0STAND: { title: "[PERSISTENT] nightly-fix" } });
  assert.equal(await persistentCloseRefusal("C0STAND", { force: true, lookup }), null);
  assert.deepEqual(asked, []);
});

test("an ordinary session, or a channel with no session row, closes as it always did", async () => {
  const { lookup } = lookupOf({ C0ONEOFF: { title: "MAT-161: Broker the control API" }, C0UNTITLED: { title: null } });
  assert.equal(await persistentCloseRefusal("C0ONEOFF", { lookup }), null);
  assert.equal(await persistentCloseRefusal("C0UNTITLED", { lookup }), null);
  assert.equal(await persistentCloseRefusal("C0UNKNOWN", { lookup }), null);
});

test("a lookup that fails refuses the close rather than risk archiving a standing session", async () => {
  const refusal = await persistentCloseRefusal("C0STAND", {
    lookup: async () => {
      throw new Error("db down");
    },
  });
  assert.ok(refusal);
  // Refused, but not called persistent: the tools would tell an ordinary
  // session to stay open for good rather than retry.
  assert.equal(refusal.persistent, false);
  assert.match(refusal.error, /Could not check/);
  assert.match(refusal.error, /try the close again/);
  // ...and force still gets through for the person who means it.
  assert.equal(
    await persistentCloseRefusal("C0STAND", {
      force: true,
      lookup: async () => {
        throw new Error("db down");
      },
    }),
    null
  );
});
