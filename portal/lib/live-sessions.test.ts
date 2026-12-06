import { test, describe, beforeEach } from "node:test";
import assert from "node:assert";
import {
  getOrOpenSession,
  liveSessionFor,
  closeAllSessions,
  closeSession,
  forgetSessions,
  liveSessionSummary,
  sessionKeyOf,
  type SessionKey,
} from "./live-sessions.ts";

const TEAM: SessionKey = { trustTier: "team", profile: undefined, deliveryMode: "tool" };
const GUEST: SessionKey = { trustTier: "guest", profile: undefined, deliveryMode: "tool" };

/** A stand-in for a launched session: records its turns, never spawns anything. */
function fakeSession(sessionId: string) {
  const sent: string[] = [];
  let busy = false;
  let closed = false;
  // Everyone waiting on the turn in flight — the message that started it and
  // every message that steered it. They all settle on the one result.
  let waiting: Array<() => void> = [];
  return {
    sent,
    /** Let the in-flight turn complete. */
    finish() {
      const waiters = waiting;
      waiting = [];
      busy = false;
      for (const w of waiters) w();
    },
    session: {
      get sessionId() {
        return sessionId;
      },
      get busy() {
        return busy;
      },
      get closed() {
        return closed;
      },
      async send(prompt: string) {
        const steered = busy;
        sent.push(prompt);
        busy = true;
        await new Promise<void>((r) => waiting.push(r));
        return {
          steered,
          result: { success: true, output: null, rawText: "ok", sessionId },
        };
      },
      async close() {
        closed = true;
      },
    },
  };
}

function opener(fake: ReturnType<typeof fakeSession>, seen: { sessionId?: string }[] = []) {
  return async (input: any) => {
    seen.push({ sessionId: input.sessionId });
    return fake.session as any;
  };
}

describe("live sessions", () => {
  beforeEach(async () => {
    await closeAllSessions();
    for (const id of ["conv-a", "conv-b"]) forgetSessions(id);
  });

  test("reuses one session for successive messages in the same conversation", async () => {
    const fake = fakeSession("sid-1");
    const calls: { sessionId?: string }[] = [];
    const params = {
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(fake, calls),
    };

    const first = await getOrOpenSession(params);
    assert.equal(first.opened, true);
    const second = await getOrOpenSession(params);
    assert.equal(second.opened, false, "a live session is reused, not reopened");
    assert.equal(second.session, first.session);
    // Only one process was ever started — the concurrency bug this fixes.
    assert.equal(calls.length, 1);
    forgetSessions("conv-a");
  });

  test("two messages arriving together open one session, not two", async () => {
    const fake = fakeSession("sid-1");
    const calls: { sessionId?: string }[] = [];
    const params = {
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(fake, calls),
    };
    const [a, b] = await Promise.all([getOrOpenSession(params), getOrOpenSession(params)]);
    assert.equal(calls.length, 1);
    assert.equal(a.session, b.session);
    // Exactly one of them opened it; the other joined.
    assert.equal([a.opened, b.opened].filter(Boolean).length, 1);
    forgetSessions("conv-a");
  });

  test("a message sent while the session is mid-turn steers that turn", async () => {
    const fake = fakeSession("sid-1");
    const { session } = await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(fake),
    });
    assert.ok(session);

    const first = session!.send("do the thing");
    const steer = session!.send("no, do this instead");
    fake.finish();
    const [a, b] = await Promise.all([first, steer]);

    assert.equal(a.steered, false, "the message that started the turn owns the result");
    assert.equal(b.steered, true, "the message that arrived mid-turn is a steer");
    assert.deepEqual(fake.sent, ["do the thing", "no, do this instead"]);
    forgetSessions("conv-a");
  });

  test("does not let a guest's message into a team member's live session", async () => {
    const fake = fakeSession("sid-1");
    await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(fake),
    });
    // The live session exists, but not for this sender.
    assert.equal(liveSessionFor("conv-a", GUEST), null);
    assert.ok(liveSessionFor("conv-a", TEAM));
    forgetSessions("conv-a");
  });

  test("keeps conversations apart", async () => {
    const a = fakeSession("sid-a");
    const b = fakeSession("sid-b");
    await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(a),
    });
    await getOrOpenSession({
      externalId: "conv-b",
      key: TEAM,
      launchInput: {} as any,
      open: opener(b),
    });
    assert.equal(liveSessionFor("conv-a", TEAM)?.sessionId, "sid-a");
    assert.equal(liveSessionFor("conv-b", TEAM)?.sessionId, "sid-b");
    assert.equal(liveSessionSummary().length, 2);
    forgetSessions("conv-a");
    forgetSessions("conv-b");
  });

  test("resumes the conversation's previous session after it has shut down", async () => {
    const first = fakeSession("sid-1");
    const calls: { sessionId?: string }[] = [];
    await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(first, calls),
    });
    // The idle timeout fired, or the process exited.
    await closeSession("conv-a");
    assert.equal(liveSessionFor("conv-a", TEAM), null);

    const second = fakeSession("sid-1");
    const next = await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(second, calls),
    });
    assert.equal(next.opened, true);
    assert.equal(next.resumed, true, "the same Claude conversation continues");
    assert.equal(calls[1].sessionId, "sid-1", "--resume carries the previous session id");
    forgetSessions("conv-a");
  });

  test("does not resume a team member's session for a guest", async () => {
    const first = fakeSession("sid-1");
    const calls: { sessionId?: string }[] = [];
    await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(first, calls),
    });
    await closeSession("conv-a");

    const second = fakeSession("sid-2");
    const next = await getOrOpenSession({
      externalId: "conv-a",
      key: GUEST,
      launchInput: {} as any,
      open: opener(second, calls),
    });
    assert.equal(next.resumed, false);
    assert.equal(calls[1].sessionId, undefined, "a guest turn starts a fresh session");
    forgetSessions("conv-a");
  });

  test("falls back rather than failing the message when a session can't be opened", async () => {
    const next = await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: async () => {
        throw new Error("runtime cannot hold a session open");
      },
    });
    assert.equal(next.session, null);
    assert.equal(next.opened, false);
  });

  test("drops a session that has closed itself", async () => {
    const fake = fakeSession("sid-1");
    await getOrOpenSession({
      externalId: "conv-a",
      key: TEAM,
      launchInput: {} as any,
      open: opener(fake),
    });
    await fake.session.close();
    assert.equal(liveSessionFor("conv-a", TEAM), null);
    forgetSessions("conv-a");
  });

  test("the session key distinguishes tier, profile, delivery mode and executor", () => {
    assert.equal(sessionKeyOf(TEAM), "team|(base)|tool|(unpinned)");
    assert.equal(sessionKeyOf(GUEST), "guest|(base)|tool|(unpinned)");
    assert.notEqual(
      sessionKeyOf({ ...TEAM, profile: "compliant" }),
      sessionKeyOf(TEAM)
    );
    assert.notEqual(sessionKeyOf({ ...TEAM, deliveryMode: "auto" }), sessionKeyOf(TEAM));
    // The executor decides what a run can reach, so a session opened on one is
    // not a session a message placed on the other may continue.
    assert.notEqual(sessionKeyOf({ ...TEAM, executor: "ephemeral" }), sessionKeyOf(TEAM));
    assert.notEqual(
      sessionKeyOf({ ...TEAM, executor: "ephemeral" }),
      sessionKeyOf({ ...TEAM, executor: "persistent" })
    );
  });
});
