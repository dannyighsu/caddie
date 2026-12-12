/**
 * Tests for lane-discard: when a closed session's saved disk state is deleted,
 * and that nothing about it can fail a close.
 *
 * Run: node --test --experimental-strip-types lib/lane-discard.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { discardClosedSessionState, type LaneDiscardDeps } from "./lane-discard.ts";

const EXECUTOR = { endpoint: "https://runner.example.com", token: "executor-token" };

function deps(over: Partial<LaneDiscardDeps> = {}) {
  const calls: Array<{ endpoint: string; token: string; lane: string }> = [];
  return {
    calls,
    deps: {
      executor: () => EXECUTOR,
      laneOf: async (externalId: string) => (externalId === "slack:C1" ? "conv-1" : null),
      pendingIn: async () => false,
      runningIn: async () => false,
      discard: async (endpoint: string, token: string, lane: string) => {
        calls.push({ endpoint, token, lane });
        return { discarded: true as const, deleted: true };
      },
      ...over,
    } satisfies LaneDiscardDeps,
  };
}

test("a closed session's lane — its conversation id — is discarded through the executor", async () => {
  const { deps: d, calls } = deps();
  assert.equal(await discardClosedSessionState("C1", {}, d), "discarded");
  assert.deepEqual(calls, [{ ...EXECUTOR, lane: "conv-1" }]);
});

test("an install with no ephemeral executor does nothing, not even a lookup", async () => {
  let looked = false;
  const { deps: d, calls } = deps({
    executor: () => null,
    laneOf: async () => {
      looked = true;
      return "conv-1";
    },
  });
  assert.equal(await discardClosedSessionState("C1", {}, d), "skipped");
  assert.equal(looked, false);
  assert.deepEqual(calls, []);
});

test("a channel with no conversation has no lane to discard", async () => {
  const { deps: d, calls } = deps();
  assert.equal(await discardClosedSessionState("C-unknown", {}, d), "skipped");
  assert.deepEqual(calls, []);
});

test("a lane with a turn queued or held for it keeps its state", async () => {
  const { deps: d, calls } = deps({ pendingIn: async () => true });
  assert.equal(await discardClosedSessionState("C1", {}, d), "skipped");
  assert.deepEqual(calls, []);
});

test("the override keeps the state of a session with a turn running", async () => {
  const { deps: d, calls } = deps({ runningIn: async () => true });
  assert.equal(await discardClosedSessionState("C1", { override: true }, d), "skipped");
  assert.deepEqual(calls, []);
});

test("a self-close doesn't wait on the closing turn itself, which is still finishing", async () => {
  // The flush runs as that turn's answer is delivered: it may still count as
  // running. The Worker's closed marker is what handles its trailing save.
  let asked = false;
  const { deps: d, calls } = deps({
    runningIn: async () => {
      asked = true;
      return true;
    },
  });
  assert.equal(await discardClosedSessionState("C1", {}, d), "discarded");
  assert.equal(asked, false);
  assert.equal(calls.length, 1);
});

test("a refused or failed discard is reported, never thrown", async () => {
  const refused = deps({ discard: async () => ({ discarded: false as const, reason: "the executor answered 502" }) });
  assert.equal(await discardClosedSessionState("C1", {}, refused.deps), "failed");

  const thrown = deps({
    discard: async () => {
      throw new Error("network down");
    },
  });
  assert.equal(await discardClosedSessionState("C1", {}, thrown.deps), "failed");

  const badLookup = deps({
    laneOf: async () => {
      throw new Error("database down");
    },
  });
  assert.equal(await discardClosedSessionState("C1", {}, badLookup.deps), "failed");
});
