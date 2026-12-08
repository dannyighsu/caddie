/**
 * The rules behind sweeping finished code channels.
 *
 * What's under test is the pair of things a sweep gets wrong in a way nobody
 * notices: which conversations are code channels at all (a thread *inside* one
 * is not a second session, and reporting it would offer to archive a channel
 * twice), and the idle arithmetic the agent reads against a day threshold.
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
