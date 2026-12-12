/**
 * The rules behind sweeping finished code channels.
 *
 * What's under test is the things a sweep gets wrong in a way nobody notices:
 * which conversations are code channels at all (a thread *inside* one is not a
 * second session, and reporting it would offer to archive a channel twice), the
 * idle arithmetic the agent reads against a day threshold, and what it is told
 * about a turn still executing — the field that separates a session working on
 * its first turn from one that never started, which otherwise look identical.
 *
 * Run: node --test --experimental-strip-types lib/session-sweep.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import {
  codeChannelFromExternalId,
  ticketFromChannelName,
  idleDays,
  summarizeSession,
  sortByIdle,
  activeRunFor,
  type SessionRecord,
} from "./session-sweep.ts";

// --- Which conversations are code channels ---

test("a code channel's two-segment key names its channel", () => {
  assert.equal(codeChannelFromExternalId("slack:C0SWEEP1"), "C0SWEEP1");
});

test("a thread is not a session to sweep, even inside a code channel", () => {
  // The channel is the conversation; a threaded message is a turn of it. If this
  // matched, one channel would be reported once for itself and again for every
  // side thread in it.
  assert.equal(codeChannelFromExternalId("slack:C0SWEEP1:1700000000.1"), null);
});

test("another channel's conversations are left alone", () => {
  assert.equal(codeChannelFromExternalId("email:thread-abc"), null);
  assert.equal(codeChannelFromExternalId("telegram:4242"), null);
  assert.equal(codeChannelFromExternalId("linear:session-9"), null);
});

test("a DM is never a code channel", () => {
  // Nothing should ever hand a sweep a DM, but archiving somebody's DM because
  // a stray record had the right shape is not a failure worth risking.
  assert.equal(codeChannelFromExternalId("slack:D0PRIVATE"), null);
});

test("a missing or empty key is not a session", () => {
  assert.equal(codeChannelFromExternalId(null), null);
  assert.equal(codeChannelFromExternalId("slack:"), null);
  assert.equal(codeChannelFromExternalId(""), null);
});

// --- The ticket in the name ---

test("the ticket is read from the name Slack stored", () => {
  // Slack lowercases and hyphenates what `open_session` asked for.
  assert.equal(ticketFromChannelName("mat-161-broker-the-control-api"), "MAT-161");
});

test("the ticket is read from the name as open_session wrote it", () => {
  assert.equal(ticketFromChannelName("MAT-161: Broker the control API"), "MAT-161");
});

test("a channel named after no ticket gets none attached", () => {
  assert.equal(ticketFromChannelName("tidy-up-the-logger"), undefined);
  assert.equal(ticketFromChannelName(undefined), undefined);
});

// --- Idle arithmetic ---

const NOW = new Date("2026-12-08T16:00:00Z");

test("idle days are floored, because 6.9 days is not 7", () => {
  // The agent compares this against a threshold in whole days, so rounding up
  // would close a channel a day early.
  const sixPointNine = new Date(NOW.getTime() - 6.9 * 86_400_000).toISOString();
  assert.equal(idleDays(sixPointNine, NOW), 6);
});

test("a session touched seconds ago is idle for zero days", () => {
  assert.equal(idleDays(new Date(NOW.getTime() - 5_000).toISOString(), NOW), 0);
});

test("a conversation touched during the sweep is never negatively idle", () => {
  const future = new Date(NOW.getTime() + 60_000).toISOString();
  assert.equal(idleDays(future, NOW), 0);
});

test("an unparseable timestamp reports zero rather than NaN", () => {
  // NaN would render as "NaN days idle" and compare false against every
  // threshold, which hides the session instead of reporting it oddly.
  assert.equal(idleDays("not a date", NOW), 0);
});

// --- Summaries ---

function row(over: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: "conv-1",
    external_id: "slack:C0SWEEP1",
    title: "MAT-161: Broker the control API",
    profile: "coding",
    executor: "ephemeral",
    branch: "mat-161-control-broker",
    repo: "MatildaAI/matilda",
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-12-01T16:00:00Z",
    messages: [{}, {}, {}],
    ...over,
  };
}

test("a session summary carries the channel, the branch and the idle age", () => {
  const summary = summarizeSession(row(), NOW, "mat-161-control-broker");
  assert.ok(summary);
  assert.equal(summary.channel, "C0SWEEP1");
  assert.equal(summary.conversationId, "conv-1");
  assert.equal(summary.branch, "mat-161-control-broker");
  assert.equal(summary.ticket, "MAT-161");
  assert.equal(summary.turns, 3);
  assert.equal(summary.idleDays, 7);
});

test("the summary says whether a session is persistent, read off its title", () => {
  assert.equal(summarizeSession(row({ title: "[PERSISTENT] nightly-fix" }), NOW)?.persistent, true);
  assert.equal(summarizeSession(row({ title: "MAT-161: Broker the control API" }), NOW)?.persistent, false);
  assert.equal(summarizeSession(row({ title: null }), NOW)?.persistent, false);
});

test("the summary carries the repo, so nothing downstream has to guess it", () => {
  // The sweep job used to try a hard-coded list of candidate repos to find a
  // branch's PR, which a branch name present in two of them made a coin toss.
  assert.equal(summarizeSession(row(), NOW)!.repo, "MatildaAI/matilda");
  assert.equal(summarizeSession(row({ repo: null }), NOW)!.repo, null);
});

test("a session with no branch is still reported — it is the one nothing else catches", () => {
  // A PR-driven trigger can only fire on work that produced a PR. A session that
  // never put anything on a branch is invisible to it forever, which is why the
  // sweep exists at all.
  const summary = summarizeSession(
    row({ branch: null, title: "Tidy up the logger" }),
    NOW,
    "tidy-up-the-logger"
  );
  assert.ok(summary);
  assert.equal(summary.branch, null);
  assert.equal(summary.ticket, undefined);
});

test("the ticket falls back to the conversation title when Slack's name is unavailable", () => {
  // An archived or unreadable channel gives no name; the title was written from
  // the same string when the session opened.
  const summary = summarizeSession(row(), NOW);
  assert.equal(summary?.ticket, "MAT-161");
  assert.equal(summary?.channelName, undefined);
});

test("a conversation that is not a code channel is not summarized", () => {
  assert.equal(summarizeSession(row({ external_id: "slack:C0SWEEP1:170.1" }), NOW), null);
});

// --- The report's shape ---

test("the longest-stalled session is reported first", () => {
  const sessions = [
    summarizeSession(row({ id: "a", external_id: "slack:CAAA", updated_at: "2026-12-06T16:00:00Z" }), NOW)!,
    summarizeSession(row({ id: "b", external_id: "slack:CBBB", updated_at: "2026-11-08T16:00:00Z" }), NOW)!,
    summarizeSession(row({ id: "c", external_id: "slack:CCCC", updated_at: "2026-12-01T16:00:00Z" }), NOW)!,
  ];
  assert.deepEqual(sortByIdle(sessions).map((s) => s.conversationId), ["b", "c", "a"]);
});

test("an active session is filtered out of a sweep that asked for stalled ones", () => {
  const sessions = [
    summarizeSession(row({ id: "fresh", external_id: "slack:CAAA", updated_at: "2026-12-08T15:00:00Z" }), NOW)!,
    summarizeSession(row({ id: "stale", external_id: "slack:CBBB", updated_at: "2026-11-08T16:00:00Z" }), NOW)!,
  ];
  assert.deepEqual(sortByIdle(sessions, 7).map((s) => s.conversationId), ["stale"]);
});


// --- A turn still executing ---
//
// `profile`, `executor` and `branch` are all written when a run finishes, so a
// session mid-first-turn reports all three null and reads exactly like a
// session whose container never picked it up. These two states call for
// opposite actions — leave it alone, or reopen it — so the report has to say
// which one it is rather than leaving it to be guessed off `branch: null`.

test("no in-flight run means no activeRun field at all", () => {
  // Absent rather than `activeRun: null`: the session genuinely is not running,
  // and an explicit null invites the same "is this nothing or is this unknown"
  // misreading the field exists to end.
  assert.equal(activeRunFor(undefined, NOW), undefined);
});

test("an in-flight run reports its id, start and elapsed minutes", () => {
  const active = activeRunFor(
    { id: "run-1", created_at: "2026-12-08T15:39:00Z" },
    NOW
  );
  assert.deepEqual(active, {
    runId: "run-1",
    startedAt: "2026-12-08T15:39:00Z",
    runningForMinutes: 21,
  });
});

test("elapsed minutes are floored, not rounded", () => {
  // 20m 59s is not 21 minutes. The agent reads this against how long a
  // comparable turn took, and rounding up overstates a young run.
  const active = activeRunFor(
    { id: "run-1", created_at: "2026-12-08T15:39:01Z" },
    NOW
  );
  assert.equal(active?.runningForMinutes, 20);
});

test("a run that started this instant reports zero, not a negative age", () => {
  // A turn begun while the report was being assembled. Clamped for the same
  // reason idleDays is: a negative age reads as a broken report.
  const active = activeRunFor(
    { id: "run-1", created_at: "2026-12-08T16:00:30Z" },
    NOW
  );
  assert.equal(active?.runningForMinutes, 0);
});

test("an unparseable start time still reports the run as active", () => {
  // The fact worth reporting is that a turn is executing. Losing that because
  // the timestamp was malformed would put the session straight back into the
  // ambiguity this field removes.
  const active = activeRunFor({ id: "run-1", created_at: "not a date" }, NOW);
  assert.equal(active?.runId, "run-1");
  assert.equal(active?.runningForMinutes, 0);
});
