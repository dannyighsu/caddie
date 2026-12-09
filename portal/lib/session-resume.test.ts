/**
 * Whether an inbound turn continues the conversation's previous Claude session.
 *
 * Two things are under test, and they fail in opposite directions. The resume
 * itself is about cost and memory: a later turn of a coding session should pick
 * the transcript up rather than re-deriving the thread from a 20-turn render of
 * it. The refusals are a security boundary: a session a team member started is
 * not a session a guest's message may continue, and the fallback when we can't
 * prove otherwise is to run cold, never to run anyway.
 *
 * The pairing of the session id with the prompt is the third thing, and it is
 * asserted on every case rather than in one test of its own — getting it wrong
 * in either direction (history replayed at an engine that holds it, or a
 * resumed prompt sent with no transcript behind it) is worse than not resuming
 * at all.
 *
 * Run: node --test --experimental-strip-types lib/session-resume.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { resumptionFor, sessionKeyForRecord, type ResumeRecord } from "./session-resume.ts";
import { sessionKeyOf, type SessionKey } from "./live-sessions.ts";

const PROMPTS = { full: "<the whole thread>", continuing: "<just the new message>" };

/** A team message on a coding session: the case this change exists for. */
const TEAM_CODING: SessionKey = {
  trustTier: "team",
  profile: "coding",
  deliveryMode: "auto",
  executor: "ephemeral",
};

/** A conversation whose last turn ran under `key` and left `sessionId`. */
function record(sessionId: string | null, key: SessionKey | null): ResumeRecord {
  return {
    session_id: sessionId,
    session_key: key ? sessionKeyOf(key) : null,
  };
}

/** The transcript is on this machine. */
const present = async () => true;
/** It isn't — a cleaned workspace, a different machine, a run that never sent one. */
const absent = async () => false;

/**
 * The invariant that makes this module worth having: the prompt is never
 * chosen apart from the session id.
 */
function assertCoherent(r: { sessionId?: string; prompt: string }) {
  assert.equal(
    r.prompt,
    r.sessionId === undefined ? PROMPTS.full : PROMPTS.continuing,
    "the prompt must follow the session id, not a second decision"
  );
}

// --- Resuming ---

test("a later turn resumes the session, and is sent only the new message", async () => {
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: present,
  });

  assert.equal(r.sessionId, "sess-1");
  // The engine lived through the thread. Re-rendering it would replay the
  // conversation at an agent that already has it, which is the duplication the
  // live-session path exists to avoid.
  assert.equal(r.prompt, PROMPTS.continuing);
  assert.equal(r.refusal, null);
  assertCoherent(r);
});

test("the transcript is looked up for the session actually on the record", async () => {
  const asked: string[] = [];
  await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: async (id) => {
      asked.push(id);
      return true;
    },
  });
  assert.deepEqual(asked, ["sess-1"]);
});

// --- A first turn ---

test("a first turn has nothing to resume and gets the full prompt", async () => {
  const r = await resumptionFor({
    conversation: record(null, null),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: present,
  });

  assert.equal(r.sessionId, undefined);
  assert.equal(r.prompt, PROMPTS.full);
  // Nothing was refused: there was nothing there. A log line here would be
  // noise on the first turn of every conversation.
  assert.equal(r.refusal, null);
  assertCoherent(r);
});

test("a conversation whose runs never reached an engine is a first turn", async () => {
  // `session_id` is only written once a CLI actually ran, so a thread whose
  // dispatches were all refused looks exactly like a new one. It is.
  const r = await resumptionFor({
    conversation: record(null, TEAM_CODING),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(r.sessionId, undefined);
  assert.equal(r.refusal, null);
});

// --- The key is a boundary ---

test("a guest's message does not resume a team member's session", async () => {
  // The one that matters. The session's process was assembled from the team
  // tier — capabilities, secrets, the private directory — and continuing it
  // for a guest would run their turn inside all of it.
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: { ...TEAM_CODING, trustTier: "guest" },
    prompts: PROMPTS,
    hasTranscript: present,
  });

  assert.equal(r.sessionId, undefined);
  assert.equal(r.prompt, PROMPTS.full);
  assert.match(r.refusal ?? "", /team\|coding\|auto\|ephemeral/);
  assert.match(r.refusal ?? "", /guest\|coding\|auto\|ephemeral/);
  assertCoherent(r);
});

test("a tier mismatch is refused before the transcript is even looked for", async () => {
  // Order is the point: the refusal is a decision about whose conversation it
  // is, so it cannot depend on whether the file happens to be here.
  let asked = false;
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: { ...TEAM_CODING, trustTier: "guest" },
    prompts: PROMPTS,
    hasTranscript: async () => {
      asked = true;
      return true;
    },
  });
  assert.equal(asked, false);
  assert.equal(r.sessionId, undefined);
});

test("a changed profile is refused", async () => {
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: { ...TEAM_CODING, profile: "compliant" },
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(r.sessionId, undefined);
  assert.ok(r.refusal);
});

test("a changed delivery mode is refused", async () => {
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: { ...TEAM_CODING, deliveryMode: "tool" },
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(r.sessionId, undefined);
  assert.ok(r.refusal);
});

test("a changed executor is refused", async () => {
  // The transcript lives on whichever machine the session ran on, and what a
  // run can reach differs between the two. Same reason as the tier.
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: { ...TEAM_CODING, executor: "persistent" },
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(r.sessionId, undefined);
  assert.ok(r.refusal);
});

test("a session id stored without a key is not resumable", async () => {
  // A conversation whose last run predates the column. The key is what proves
  // the session was this message's to continue, and an absent one proves
  // nothing — so it is refused like a mismatch rather than trusted.
  const r = await resumptionFor({
    conversation: record("sess-1", null),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: present,
  });

  assert.equal(r.sessionId, undefined);
  assert.equal(r.prompt, PROMPTS.full);
  assert.match(r.refusal ?? "", /without a key/);
  assertCoherent(r);
});

// --- A missing transcript ---

test("no transcript on this machine means a cold run with the full prompt", async () => {
  // The failure this guards is specific: the dispatcher would have launched
  // without a transcript anyway (it logs and carries on), and if the prompt
  // had already been narrowed to the new message, the agent would arrive with
  // neither the history nor the session — answering a reply to a conversation
  // it has never seen.
  const r = await resumptionFor({
    conversation: record("sess-1", TEAM_CODING),
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: absent,
  });

  assert.equal(r.sessionId, undefined);
  assert.equal(r.prompt, PROMPTS.full);
  assert.match(r.refusal ?? "", /no transcript/);
  assertCoherent(r);
});

// --- The key that gets stored ---

test("the stored key records the executor the run landed on, not the unpinned one", async () => {
  // Turn one of a coding session: nothing is pinned yet, so the launch key
  // says "(unpinned)". The run pins `ephemeral`, and turn two's key will say
  // `ephemeral`. Storing the launch key verbatim would make the two strings
  // differ and refuse every second turn — which is the resume this module
  // exists to allow.
  const launchKey: SessionKey = { ...TEAM_CODING, executor: undefined };
  const stored = sessionKeyForRecord(launchKey, {
    sessionId: "sess-1",
    executor: "ephemeral",
  });

  assert.equal(stored, sessionKeyOf(TEAM_CODING));
  assert.notEqual(stored, sessionKeyOf(launchKey));
});

test("a run that reported no executor keeps the key it launched with", async () => {
  // Nothing landed anywhere, so there is nothing to correct the key from.
  const stored = sessionKeyForRecord(TEAM_CODING, { sessionId: "sess-1" });
  assert.equal(stored, sessionKeyOf(TEAM_CODING));
});

// --- The sequence it all exists for ---

test("a coding session's second turn resumes the first turn's session", async () => {
  // The whole point, end to end, with the executor pin moving underneath it
  // the way it does on a real session.
  const launchKey: SessionKey = { ...TEAM_CODING, executor: undefined };

  // Turn one: a brand-new conversation. Cold, full prompt.
  const first = await resumptionFor({
    conversation: record(null, null),
    key: launchKey,
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(first.sessionId, undefined);
  assert.equal(first.prompt, PROMPTS.full);

  // It ran on the ephemeral executor and left a session behind.
  const result = { sessionId: "sess-1", executor: "ephemeral" as const };
  const conversation: ResumeRecord = {
    session_id: result.sessionId,
    session_key: sessionKeyForRecord(launchKey, result),
  };

  // Turn two: the executor is pinned now, so this is the key it computes.
  const second = await resumptionFor({
    conversation,
    key: TEAM_CODING,
    prompts: PROMPTS,
    hasTranscript: present,
  });
  assert.equal(second.sessionId, "sess-1");
  assert.equal(second.prompt, PROMPTS.continuing);
  assert.equal(second.refusal, null);
});
