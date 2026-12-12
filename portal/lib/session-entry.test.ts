import { test, describe } from "node:test";
import assert from "node:assert";
import {
  normalizeRepo,
  resolveSessionProfile,
  sessionExternalId,
  sessionTitle,
  requiresMention,
  seedPost,
  detectTicket,
  codeChannelName,
  codeChannelSessionId,
  codeChannelAttempt,
  walkCodeChannelParts,
  decideExistingCodeChannel,
  gateExistingCodeChannel,
  isRegisteredSession,
  CODE_CHANNEL_PART_LIMIT,
  decideSessionRoute,
  codeChannelSeedPost,
  codeChannelRefusal,
  codeChannelArchivedFallback,
  codeChannelInviteProblem,
  isPersistentTitle,
  withPersistentMarker,
  PERSISTENT_MARKER,
} from "./session-entry.ts";
import { ticketFromChannelName } from "./session-sweep.ts";

const AGENT = {
  profiles: {
    coding: { executor: "ephemeral" as const },
    extended: { maxTurns: 300 },
  },
};

describe("resolveSessionProfile", () => {
  test("resolves a declared profile and its executor", () => {
    const check = resolveSessionProfile(AGENT, "coding");
    assert.deepEqual(check, { ok: true, profile: "coding", executor: "ephemeral" });
  });

  test("a profile that declares no executor inherits the install's default", () => {
    const check = resolveSessionProfile(AGENT, "extended");
    assert.equal(check.ok && check.executor, "persistent");
  });

  test("an undeclared profile is refused, not silently run as the base config", () => {
    // The launcher only *warns* and falls back to the base configuration, which
    // is right for a scheduled job and wrong here: the pre-registered
    // conversation would pin every later turn in the thread to a full-capability
    // assistant run under a name that promised a sandbox.
    const check = resolveSessionProfile(AGENT, "codign");
    assert.equal(check.ok, false);
    assert.match(check.ok === false ? check.error : "", /Unknown profile "codign"/);
    assert.match(check.ok === false ? check.error : "", /coding, extended/);
  });

  test("a missing profile name is refused and names what is available", () => {
    const check = resolveSessionProfile(AGENT, undefined);
    assert.equal(check.ok, false);
    assert.match(check.ok === false ? check.error : "", /profile is required/);
  });

  test("an install with no profiles says so rather than printing an empty list", () => {
    const check = resolveSessionProfile({}, "coding");
    assert.equal(check.ok, false);
    assert.match(check.ok === false ? check.error : "", /\(none\)/);
  });
});

describe("sessionExternalId", () => {
  test("matches the key the Slack handler builds for a thread", () => {
    // slack-handler.ts: `slack:${channel}:${threadTs ?? ts}`. If these two ever
    // disagree, the pre-registered conversation is never found and every turn
    // in the session's thread runs the base profile on the wrong executor.
    assert.equal(sessionExternalId("C123", "1733500000.000100"), "slack:C123:1733500000.000100");
  });
});

describe("requiresMention", () => {
  test("a 1:1 DM delivers every message, so no mention is needed", () => {
    assert.equal(requiresMention("D04ABCDEF"), false);
  });

  test("a channel needs one, because only app_mention is subscribed", () => {
    assert.equal(requiresMention("C04ABCDEF"), true);
  });

  test("a group DM needs one too", () => {
    assert.equal(requiresMention("G04ABCDEF"), true);
  });
});

describe("sessionTitle", () => {
  test("uses the task, collapsed to one line", () => {
    assert.equal(sessionTitle("Fix the\n  flaky   poller test"), "Fix the flaky poller test");
  });

  test("prefers an explicit title", () => {
    assert.equal(sessionTitle("a task", "Poller flake"), "Poller flake");
  });

  test("truncates rather than storing a whole brief as a title", () => {
    const title = sessionTitle("x".repeat(200));
    assert.equal(title.length, 80);
    assert.ok(title.endsWith("..."));
  });

  test("falls back rather than titling a conversation with nothing", () => {
    assert.equal(sessionTitle("   "), "Coding session");
  });
});

describe("seedPost", () => {
  test("carries the task, the profile and how to reply in a channel", () => {
    const post = seedPost({
      task: "Fix the flaky poller test",
      profile: "coding",
      requiresMention: true,
      mention: "<@U9>",
    });
    assert.match(post, /Fix the flaky poller test/);
    assert.match(post, /`coding`/);
    assert.match(post, /mention <@U9>/);
  });

  test("a DM thread is told to just reply", () => {
    const post = seedPost({ task: "t", profile: "coding", requiresMention: false });
    assert.match(post, /Reply in this thread to steer it/);
    assert.doesNotMatch(post, /mention/);
  });

  test("says the turn is already running — it is the session's acknowledgement", () => {
    const post = seedPost({ task: "t", profile: "coding", requiresMention: false });
    assert.match(post, /first turn/);
  });
});

describe("detectTicket", () => {
  test("finds a bare ticket key on the brief's first line", () => {
    assert.equal(detectTicket({ task: "MAT-161: broker the control API" }), "MAT-161");
    assert.equal(
      detectTicket({ task: "Finish the last bullet on mat-164" }),
      undefined,
      "lower case is not a key",
    );
    assert.equal(detectTicket({ task: "Pick up MAT-164 where the PR left off" }), "MAT-164");
  });

  test("a ticket in the title is this session's, wherever the task starts", () => {
    assert.equal(detectTicket({ title: "MAT-180: resume a session by id", task: "Do the thing." }), "MAT-180");
  });

  test("a tracker URL wins over a bare key, since the link is unambiguous", () => {
    const task = "See https://linear.app/matilda-ai/issue/MAT-161/broker-the-control-api — related to MAT-99";
    assert.equal(detectTicket({ task }), "MAT-161");
  });

  test("a tracker URL in the title beats a bare key on the first line", () => {
    assert.equal(
      detectTicket({
        title: "Per https://linear.app/matilda-ai/issue/MAT-161/broker-the-control-api",
        task: "MAT-99: something else entirely",
      }),
      "MAT-161",
      "the linked issue is the unambiguous one, across the whole scanned region",
    );
  });

  test("ticket-shaped things that are never tickets are ignored", () => {
    // Otherwise a brief whose subject line mentions an encoding opens a channel
    // named for it. Scoping inference to the title did not retire this list.
    assert.equal(detectTicket({ task: "Fix the UTF-8 handling in the importer" }), undefined);
    assert.equal(detectTicket({ task: "Swap the GPT-4 call for Claude" }), undefined);
    assert.equal(detectTicket({ task: "Patch CVE-2026-1234 in the lockfile" }), undefined);
    assert.equal(detectTicket({ title: "Fix the UTF-8 handling", task: "Details." }), undefined);
  });

  test("no key at all", () => {
    assert.equal(detectTicket({ task: "Fix the flaky poller test" }), undefined);
    assert.equal(detectTicket({}), undefined, "no title and no task is not a crash");
  });

  // --- The citation bug: a ticket named in the body is background, not identity.

  test("a key cited in the body is NOT taken as the session's ticket", () => {
    // The real incident: a brief for the resume/lifecycle work cited the
    // mid-turn steering ticket three times as background, and `open_session`
    // read the citation as this work's identity.
    const task = [
      "Make an inbound run resume conversations.session_id as a Claude session.",
      "",
      "Background: MAT-177 dropped a message silently when it could not reach",
      "the turn in flight. See MAT-177 for why the lane claim exists, and the",
      "MAT-177 postmortem for the race it closed.",
    ].join("\n");
    assert.equal(detectTicket({ task }), undefined);
  });

  test("a tracker URL in the body is a citation too", () => {
    const task = [
      "Scope ticket inference to the title and first line.",
      "",
      "Context: https://linear.app/matilda-ai/issue/MAT-177/steer-a-turn-in-flight",
    ].join("\n");
    assert.equal(detectTicket({ task }), undefined, "a linked issue in the body is still somebody else's");
  });

  test("the first line wins over a key cited below it", () => {
    const task = [
      "MAT-180: resume a session by id",
      "",
      "Builds on MAT-177, which is where the lane claim came from.",
    ].join("\n");
    assert.equal(detectTicket({ task }), "MAT-180");
  });

  test("the subject is the first non-empty line, so a leading blank line is not fatal", () => {
    assert.equal(detectTicket({ task: "\n\n  MAT-161: broker the control API\n\nBody cites MAT-99." }), "MAT-161");
  });

  test("a short opening sentence does not widen the region back to the body", () => {
    // `firstLine` (used for the channel *name*) keeps the whole text when the
    // first period lands within 20 characters. Identity must not: this is the
    // shape that would quietly reintroduce the citation bug.
    const task = "Fix 2.\n\nThe denylist is the wrong axis; see MAT-177 for the earlier work.";
    assert.equal(detectTicket({ task }), undefined);
  });

  test("no key is formed across the title/first-line seam", () => {
    assert.equal(detectTicket({ title: "Rename MAT", task: "-161 is not a key here" }), undefined);
  });
});

describe("decideSessionRoute", () => {
  test("a ticket opens a code channel named for it", () => {
    const route = decideSessionRoute({ task: "MAT-161: broker the control API to cloud runs" });
    assert.equal(route.kind, "code-channel");
    assert.equal(route.kind === "code-channel" && route.ticket, "MAT-161");
    assert.equal(
      route.kind === "code-channel" && route.name,
      "MAT-161: broker the control API to cloud runs",
      "the key is not printed twice",
    );
  });

  test("no ticket still gets a code channel, named for the task", () => {
    const route = decideSessionRoute({ task: "Fix the flaky poller test", nonce: "abc123" });
    assert.equal(route.kind, "code-channel");
    assert.equal(route.kind === "code-channel" && route.ticket, undefined);
    assert.equal(route.kind === "code-channel" && route.name, "Fix the flaky poller test");
  });

  test("an unticketed channel still gets an idempotency key, from the nonce", () => {
    const route = decideSessionRoute({ task: "Fix the flaky poller test", nonce: "abc123" });
    assert.equal(route.kind === "code-channel" && route.sessionId, "caddie-adhoc-abc123");
  });

  test("two unticketed sessions on the same brief get different channels", () => {
    const first = decideSessionRoute({ task: "Fix the flaky poller test", nonce: "one" });
    const second = decideSessionRoute({ task: "Fix the flaky poller test", nonce: "two" });
    assert.notEqual(
      first.kind === "code-channel" && first.sessionId,
      second.kind === "code-channel" && second.sessionId,
      "an ad-hoc session must never land in another one's channel",
    );
  });

  test("an explicit ticket beats the brief's text, and is normalized", () => {
    const route = decideSessionRoute({ task: "see MAT-99 for context", ticket: "mat-161" });
    assert.equal(route.kind === "code-channel" && route.ticket, "MAT-161");
  });

  test("an explicit ticket beats a ticket in the title too", () => {
    const route = decideSessionRoute({
      title: "MAT-99: the wrong one",
      task: "MAT-98: also the wrong one",
      ticket: "MAT-161",
    });
    assert.equal(route.kind === "code-channel" && route.ticket, "MAT-161");
    assert.equal(route.kind === "code-channel" && route.sessionId, "caddie-mat-161");
  });

  test("a brief that only cites tickets opens an ad-hoc channel, not that ticket's", () => {
    // The incident, end to end: the citation must reach neither the channel's
    // name nor its idempotency key, because keying on it is what sent the
    // session at an archived channel belonging to other work.
    const task = [
      "Make an inbound run resume conversations.session_id as a Claude session.",
      "",
      "Background: MAT-177 is where the lane claim came from.",
    ].join("\n");
    const route = decideSessionRoute({ task, nonce: "abc123" });
    assert.equal(route.kind, "code-channel");
    assert.equal(route.kind === "code-channel" && route.ticket, undefined);
    assert.equal(
      route.kind === "code-channel" && route.sessionId,
      "caddie-adhoc-abc123",
      "keying on a cited ticket is what found somebody else's archived channel",
    );
    // The name stops at the period inside `conversations.session_id` — that is
    // `firstLine`'s sentence heuristic, which is fine for a title and is
    // exactly why ticket *identity* does not reuse it.
    assert.equal(
      route.kind === "code-channel" && route.name,
      "Make an inbound run resume conversations",
    );
  });

  test("codeChannel: false forces a thread, with a ticket or without", () => {
    assert.deepEqual(decideSessionRoute({ task: "MAT-161: x", codeChannel: false }), { kind: "thread" });
    assert.deepEqual(decideSessionRoute({ task: "Fix the flaky poller test", codeChannel: false }), {
      kind: "thread",
    });
  });

  test("codeChannel: true is the default, so it changes nothing", () => {
    const forced = decideSessionRoute({ task: "Fix the flaky poller test", codeChannel: true, nonce: "n" });
    assert.deepEqual(forced, decideSessionRoute({ task: "Fix the flaky poller test", nonce: "n" }));
  });

  test("the session id is stable per ticket, so one ticket is one channel", () => {
    const first = decideSessionRoute({ task: "MAT-161: first attempt", nonce: "one" });
    const second = decideSessionRoute({ task: "MAT-161: asked again hours later", nonce: "two" });
    assert.equal(
      first.kind === "code-channel" && first.sessionId,
      second.kind === "code-channel" && second.sessionId,
      "the nonce must not get a look in when there is a ticket",
    );
    assert.equal(codeChannelSessionId({ ticket: "MAT-161" }), "caddie-mat-161");
  });
});

describe("codeChannelName", () => {
  test("takes the first sentence of a long brief", () => {
    const name = codeChannelName({
      ticket: "MAT-161",
      task: "Carry the branch name on the conversation record. The transcript holds it today, which is the problem.",
    });
    assert.equal(name, "MAT-161: Carry the branch name on the conversation record");
  });

  test("an explicit title wins over the task", () => {
    const name = codeChannelName({ ticket: "MAT-161", task: "a long brief", title: "Broker the control API" });
    assert.equal(name, "MAT-161: Broker the control API");
  });

  test("stays within a legible length, ticket included", () => {
    const name = codeChannelName({ ticket: "MAT-161", task: "x".repeat(300) });
    assert.ok(name.length <= 80, `${name.length} characters`);
    assert.ok(name.startsWith("MAT-161: "));
    assert.ok(name.endsWith("..."));
  });

  test("works with no ticket at all", () => {
    assert.equal(codeChannelName({ task: "Fix the flaky poller test" }), "Fix the flaky poller test");
  });

  test("an ad-hoc brief's markup doesn't reach the channel name", () => {
    const name = codeChannelName({
      task: "- Fix `pollForJobs` so it **stops** spinning <https://example.com|here>. Details below.",
    });
    assert.equal(name, "Fix pollForJobs so it stops spinning here");
    assert.ok(!/[`*<>|]/.test(name), name);
  });

  test("an unticketed name is never empty, which Slack would refuse", () => {
    assert.equal(codeChannelName({ task: "   " }), "Coding session");
    assert.equal(codeChannelName({ task: "`**`" }), "Coding session");
  });

  test("an unticketed name stays within a legible length", () => {
    const name = codeChannelName({ task: "x".repeat(300) });
    assert.ok(name.length <= 80, `${name.length} characters`);
    assert.ok(name.endsWith("..."));
  });
});

describe("codeChannelSeedPost", () => {
  test("names the ticket and the profile, and says no mention is needed", () => {
    const post = codeChannelSeedPost({ task: "Broker it", profile: "coding", ticket: "MAT-161" });
    assert.match(post, /MAT-161/);
    assert.match(post, /`coding`/);
    assert.match(post, /no mention needed/);
    assert.doesNotMatch(post, /mention me/);
  });

  test("the unticketed opener — now the common case — carries the brief and the profile", () => {
    const post = codeChannelSeedPost({ task: "Fix the flaky poller test", profile: "coding" });
    assert.match(post, /^\*Coding session\* — `coding`/);
    assert.match(post, /Fix the flaky poller test/);
    assert.match(post, /no mention needed/);
    assert.doesNotMatch(post, /undefined/, "no ticket to name, and nothing standing in for one");
  });
});

describe("codeChannelRefusal", () => {
  test("names what a person would have to change", () => {
    assert.match(codeChannelRefusal("missing_scope", "channels:manage"), /channels:manage/);
    assert.match(codeChannelRefusal("missing_scope", "channels:manage"), /reinstall/);
    assert.match(codeChannelRefusal("feature_disabled"), /Slack Code/);
  });

  test("a partial create on a ticket says a retry returns the same channel, not a second one", () => {
    assert.match(
      codeChannelRefusal("invite_failed", undefined, "MAT-161"),
      /opening a session for MAT-161 again will return that channel/,
    );
  });

  test("with no ticket, nothing claims a retry would return the same channel", () => {
    const refusal = codeChannelRefusal("invite_failed");
    assert.doesNotMatch(refusal, /ticket again will return that channel/);
    assert.match(refusal, /second channel/);
    assert.doesNotMatch(codeChannelRefusal("channel_not_viewable"), /for this ticket/);
    assert.match(codeChannelRefusal("channel_not_viewable", undefined, "MAT-161"), /MAT-161/);
  });

  test("an unknown code is quoted rather than swallowed", () => {
    assert.match(codeChannelRefusal("some_new_code"), /`some_new_code`/);
    assert.match(codeChannelRefusal(undefined), /didn't reach Slack/);
  });
});

describe("codeChannelInviteProblem", () => {
  test("a roster entry with no Slack id says so, rather than blaming a scope", () => {
    const problem = codeChannelInviteProblem("no_slack_id", undefined, false);
    assert.match(problem, /no Slack id/);
    assert.match(problem, /team settings/);
    assert.doesNotMatch(problem, /reinstall/);
  });

  test("a missing scope is the one case that asks for a reinstall", () => {
    const problem = codeChannelInviteProblem("missing_scope", "channels:manage", false);
    assert.match(problem, /channels:manage/);
    assert.match(problem, /reinstall/);
  });

  test("with an origin it does not claim the person can't see the channel", () => {
    const problem = codeChannelInviteProblem("no_slack_id", undefined, true);
    assert.match(problem, /already in the channel|in the channel anyway/);
    assert.doesNotMatch(problem, /can't see it/);
  });

  test("without an origin it does say they can't see it", () => {
    assert.match(codeChannelInviteProblem("cant_invite", undefined, false), /can't see it/);
  });

  test("an unknown code is quoted rather than swallowed", () => {
    assert.match(codeChannelInviteProblem("some_new_code", undefined, false), /`some_new_code`/);
  });
});

// --- normalizeRepo ---

test("a repo is reduced to owner/name from however it was written", () => {
  assert.equal(normalizeRepo("MatildaAI/matilda"), "MatildaAI/matilda");
  assert.equal(normalizeRepo("  MatildaAI/matilda  "), "MatildaAI/matilda");
  assert.equal(normalizeRepo("https://github.com/MatildaAI/matilda"), "MatildaAI/matilda");
  assert.equal(normalizeRepo("https://github.com/MatildaAI/matilda.git"), "MatildaAI/matilda");
  assert.equal(normalizeRepo("git@github.com:MatildaAI/matilda.git"), "MatildaAI/matilda");
  assert.equal(normalizeRepo("github.com/dannyighsu/caddie"), "dannyighsu/caddie");
});

test("a URL deeper than the repo still names the repo", () => {
  assert.equal(normalizeRepo("https://github.com/MatildaAI/matilda/pull/72"), "MatildaAI/matilda");
  assert.equal(
    normalizeRepo("https://github.com/MatildaAI/matilda/tree/mat-161-broker"),
    "MatildaAI/matilda"
  );
});

test("the case the caller gave is kept — matching is case-insensitive in SQL", () => {
  assert.equal(normalizeRepo("matildaai/MATILDA"), "matildaai/MATILDA");
});

test("anything that isn't recognizably one repo is left unrecorded rather than guessed", () => {
  // A session recorded against the wrong repo could route one PR's review
  // feedback into another's lane, so a miss is the safe answer.
  assert.equal(normalizeRepo(undefined), undefined);
  assert.equal(normalizeRepo(""), undefined);
  assert.equal(normalizeRepo("matilda"), undefined);
  assert.equal(normalizeRepo("the matilda repo"), undefined);
  assert.equal(normalizeRepo("https://github.com/MatildaAI"), undefined);
});

describe("codeChannelAttempt", () => {
  test("a ticket's first channel keys on the ticket alone", () => {
    const first = codeChannelAttempt({ task: "MAT-161: broker the control API", ticket: "MAT-161", part: 1 });
    assert.equal(first.sessionId, "caddie-mat-161");
    assert.equal(first.name, "MAT-161: broker the control API", "no part marker on a first channel");
  });

  test("reopened work gets its own channel, keyed and named by part", () => {
    // The channel `close_session` archived can't be posted into and can't be
    // reopened by a bot token, so a second session on the ticket gets a second
    // channel rather than falling back to a thread.
    const second = codeChannelAttempt({ task: "MAT-161: the review came back", ticket: "MAT-161", part: 2 });
    assert.equal(second.sessionId, "caddie-mat-161-part-2");
    assert.equal(second.name, "MAT-161 (part 2): the review came back");
    const third = codeChannelAttempt({ task: "MAT-161: and again", ticket: "MAT-161", part: 3 });
    assert.equal(third.sessionId, "caddie-mat-161-part-3");
    assert.equal(third.name, "MAT-161 (part 3): and again");
  });

  test("every part of a ticket has a distinct idempotency key", () => {
    const keys = new Set(
      Array.from({ length: CODE_CHANNEL_PART_LIMIT }, (_, i) =>
        codeChannelAttempt({ task: "x", ticket: "MAT-161", part: i + 1 }).sessionId),
    );
    assert.equal(keys.size, CODE_CHANNEL_PART_LIMIT, "two parts sharing a key would collide into one channel");
  });

  test("the part is still readable as the ticket by the sweep and the closing report", () => {
    // `ticketFromChannelName` is what `list_sessions` and `close_session` use.
    // A part marker inside the key — `MAT-161-2` — would have broken it, which
    // is why it is appended after it instead.
    const name = codeChannelAttempt({ task: "the review came back", ticket: "MAT-161", part: 2 }).name;
    assert.equal(ticketFromChannelName(name), "MAT-161");
    // Slack lowercases and hyphenates a channel name; the sweep sees that shape too.
    assert.equal(ticketFromChannelName("mat-161-part-2-the-review-came-back"), "MAT-161");
  });

  test("a part marker never reaches an unticketed channel, which keys on its nonce", () => {
    const attempt = codeChannelAttempt({ task: "Fix the flaky poller test", nonce: "abc123", part: 3 });
    assert.equal(attempt.sessionId, "caddie-adhoc-abc123", "an ad-hoc key is unique per open already");
    assert.equal(attempt.name, "Fix the flaky poller test");
  });

  test("a missing or nonsense part is the first one", () => {
    assert.equal(codeChannelAttempt({ task: "x", ticket: "MAT-161" }).part, 1);
    assert.equal(codeChannelAttempt({ task: "x", ticket: "MAT-161", part: 0 }).sessionId, "caddie-mat-161");
    assert.equal(codeChannelAttempt({ task: "x", ticket: "MAT-161", part: -4 }).sessionId, "caddie-mat-161");
  });

  test("the name still fits Slack's limit with a part marker in it", () => {
    const name = codeChannelAttempt({ task: "x".repeat(300), ticket: "MAT-161", part: 12 }).name;
    assert.ok(name.length <= 80, `${name.length} characters`);
    assert.ok(name.startsWith("MAT-161 (part 12): "));
  });

  test("the route's first attempt is part 1", () => {
    const route = decideSessionRoute({ task: "MAT-161: broker it" });
    assert.equal(route.kind === "code-channel" && route.part, 1);
    assert.equal(route.kind === "code-channel" && route.sessionId, "caddie-mat-161");
  });

  test("codeChannelSessionId keeps taking a bare ticket, part 1's key", () => {
    assert.equal(codeChannelSessionId({ ticket: "MAT-161" }), "caddie-mat-161");
    assert.equal(codeChannelSessionId({ ticket: "MAT-161", part: 1 }), "caddie-mat-161");
  });
});

describe("codeChannelSeedPost on a later part", () => {
  test("says which part it is, and that it carries no history", () => {
    const post = codeChannelSeedPost({ task: "The review came back", profile: "coding", ticket: "MAT-161", part: 2 });
    assert.match(post, /^\*Coding session for MAT-161 \(part 2\)\* — `coding`/);
    assert.match(post, /Earlier code channels for MAT-161 are archived/);
    assert.match(post, /none of the earlier session's history/);
    assert.match(post, /The review came back/);
  });

  test("a first channel says nothing about parts", () => {
    const post = codeChannelSeedPost({ task: "Broker it", profile: "coding", ticket: "MAT-161", part: 1 });
    assert.doesNotMatch(post, /part/);
    assert.doesNotMatch(post, /archived/);
  });

  test("an unticketed session never mentions a part, whatever it is handed", () => {
    const post = codeChannelSeedPost({ task: "Fix the poller", profile: "coding", part: 2 });
    assert.doesNotMatch(post, /part 2/);
    assert.doesNotMatch(post, /undefined/);
  });
});

describe("codeChannelArchivedFallback", () => {
  test("a ticket that has used up every part says so, and what a person can do", () => {
    const prose = codeChannelArchivedFallback({ ticket: "MAT-161", channel: "C0CQA2KBCA1", parts: 20 });
    assert.match(prose, /MAT-161/);
    assert.match(prose, /part 20/);
    assert.match(prose, /C0CQA2KBCA1/);
    assert.match(prose, /unarchive/, "the one move that is available, and it is a person's");
  });

  test("with no ticket it says what actually happened instead of naming one", () => {
    const prose = codeChannelArchivedFallback({ channel: "C123", parts: 1 });
    assert.doesNotMatch(prose, /undefined/);
    assert.match(prose, /no ticket/);
    assert.match(prose, /C123/);
  });
});

describe("walkCodeChannelParts", () => {
  /** An attempt that reports the given parts archived and opens in the next one. */
  function channels(archivedParts: number[]) {
    const tried: { name: string; sessionId: string; part: number }[] = [];
    const attempt = async (target: { name: string; sessionId: string; part: number }) => {
      tried.push(target);
      return archivedParts.includes(target.part)
        ? ({ kind: "archived", channel: `C_ARCHIVED_${target.part}` } as const)
        : ({ kind: "done", result: `opened ${target.name}` } as const);
    };
    return { tried, attempt };
  }

  test("a ticket whose channel is live opens in it, with no second channel", async () => {
    const { tried, attempt } = channels([]);
    const walked = await walkCodeChannelParts({ task: "MAT-161: broker it", ticket: "MAT-161" }, attempt);
    assert.deepEqual(walked, { kind: "done", result: "opened MAT-161: broker it" });
    assert.equal(tried.length, 1, "one ticket is still one channel while that channel is open");
    assert.equal(tried[0].sessionId, "caddie-mat-161");
  });

  test("an archived channel is stepped past: reopened work opens in part 2", async () => {
    // The incident's other half. `close_session` archived the ticket's channel,
    // Slack refuses the opening post into it, and no call a bot token can make
    // reopens one — so the session gets the ticket's next channel instead of
    // being dropped into a DM thread.
    const { tried, attempt } = channels([1]);
    const walked = await walkCodeChannelParts({ task: "MAT-161: the review came back", ticket: "MAT-161" }, attempt);
    assert.equal(walked.kind, "done");
    assert.equal(walked.kind === "done" && walked.result, "opened MAT-161 (part 2): the review came back");
    assert.deepEqual(tried.map((t) => t.sessionId), ["caddie-mat-161", "caddie-mat-161-part-2"]);
  });

  test("it keeps walking when earlier parts are archived too", async () => {
    const { tried, attempt } = channels([1, 2, 3]);
    const walked = await walkCodeChannelParts({ task: "MAT-161: again", ticket: "MAT-161" }, attempt);
    assert.equal(walked.kind === "done" && walked.result, "opened MAT-161 (part 4): again");
    assert.equal(tried.length, 4);
  });

  test("the walk starts at part 1 every time, so a reopened part 1 is used again", async () => {
    // Nothing is stored about which parts exist — Slack's idempotency table is
    // the record — so a channel somebody unarchived by hand is found first.
    const { tried, attempt } = channels([2]);
    const walked = await walkCodeChannelParts({ task: "MAT-161: once more", ticket: "MAT-161" }, attempt);
    assert.equal(walked.kind === "done" && walked.result, "opened MAT-161: once more");
    assert.equal(tried.length, 1);
  });

  test("every part archived falls back with a reason that names the ticket and the limit", async () => {
    const { tried, attempt } = channels(Array.from({ length: 50 }, (_, i) => i + 1));
    const walked = await walkCodeChannelParts({ task: "MAT-161: again", ticket: "MAT-161" }, attempt);
    assert.equal(walked.kind, "exhausted");
    assert.equal(tried.length, CODE_CHANNEL_PART_LIMIT, "the walk is bounded, not a loop over Slack");
    const error = walked.kind === "exhausted" ? walked.error : "";
    assert.match(error, /MAT-161/);
    assert.match(error, new RegExp(`part ${CODE_CHANNEL_PART_LIMIT}`));
    assert.match(
      error,
      new RegExp(`C_ARCHIVED_${CODE_CHANNEL_PART_LIMIT}`),
      "the last channel tried, for somebody to go and unarchive",
    );
    assert.match(error, /unarchive/);
  });

  test("a lower limit is respected, so the walk can be bounded per call", async () => {
    const { tried, attempt } = channels([1, 2, 3, 4]);
    const walked = await walkCodeChannelParts({ task: "MAT-161: x", ticket: "MAT-161", limit: 3 }, attempt);
    assert.equal(walked.kind, "exhausted");
    assert.equal(tried.length, 3);
  });

  test("unticketed work never walks: a second part would key on the same nonce", async () => {
    const { tried, attempt } = channels([1]);
    const walked = await walkCodeChannelParts({ task: "Fix the poller", nonce: "abc123" }, attempt);
    assert.equal(walked.kind, "exhausted");
    assert.equal(tried.length, 1, "another part cannot help a key that is already unique per open");
    const error = walked.kind === "exhausted" ? walked.error : "";
    assert.match(error, /no ticket/);
    assert.doesNotMatch(error, /undefined/);
  });
});

describe("open_session never overwrites a live session (2026-12-10, MAT-179)", () => {
  /**
   * A store of conversation rows and a Slack, driven through the same gate and
   * walk ./sessions uses. `register` stands in for the registration upsert and
   * applies the same rule the SQL does (`isRegisteredSession`), so a test that
   * reached it over a live session would see the row change.
   */
  function world(channels: Record<string, { archived: boolean } | undefined>) {
    type Row = { id: string; external_id: string; title: string; profile: string; repo: string; messages: { role: string }[] };
    const rows = new Map<string, Row>();
    const registered: string[] = [];
    const turns: string[] = [];
    const posted: string[] = [];
    const deps = {
      findConversation: async (ext: string) => rows.get(ext) ?? null,
      channelState: async (c: string) => (channels[c] ? { isArchived: channels[c]!.archived } : undefined),
    };
    const register = (ext: string, fields: { title: string; profile: string; repo: string }) => {
      const row = rows.get(ext);
      if (row && isRegisteredSession(row)) throw new Error("refusing to overwrite a registered session");
      rows.set(ext, { id: row?.id ?? `conv-${ext}`, external_id: ext, messages: row?.messages ?? [], ...fields });
      registered.push(ext);
    };
    /** One attempt, shaped like ./sessions `attemptCodeChannel`: gate, then post/register/queue. */
    const open = (ticket: string, brief: { title: string; repo: string }) =>
      walkCodeChannelParts({ task: `${ticket}: ${brief.title}`, ticket }, async (target) => {
        const channel = `C-${target.part}`;
        const gate = await gateExistingCodeChannel({ channel, ticket, part: target.part }, deps);
        if (gate.kind === "archived") return { kind: "archived" as const, channel };
        if (gate.kind === "live") return { kind: "done" as const, result: { ok: false as const, error: gate.error, conversationId: gate.conversationId } };
        // The opening post is still the probe for an archived channel with no
        // row (finishCodeChannelSession): Slack refuses it with is_archived.
        if (channels[channel]?.archived) return { kind: "archived" as const, channel };
        posted.push(channel);
        register(`slack:${channel}`, { ...brief, profile: "coding" });
        rows.get(`slack:${channel}`)!.messages.unshift({ role: "assistant" });
        turns.push(channel);
        return { kind: "done" as const, result: { ok: true as const, channel } };
      });
    return { rows, registered, turns, posted, open };
  }

  test("a ticket whose channel holds a live session is refused, naming it, and the record is untouched", async () => {
    const w = world({ "C-1": { archived: true }, "C-2": { archived: false } });
    w.rows.set("slack:C-2", {
      id: "3b27d52a",
      external_id: "slack:C-2",
      title: "MAT-179 (part 2)",
      profile: "coding",
      repo: "MatildaAI/matilda",
      messages: [{ role: "assistant" }, { role: "user" }],
    });
    const before = structuredClone(w.rows.get("slack:C-2"));

    const walked = await w.open("MAT-179", { title: "a caddie change", repo: "dannyighsu/caddie" });

    assert.strictEqual(walked.kind, "done");
    const result = walked.kind === "done" ? walked.result : undefined;
    assert.strictEqual(result?.ok, false);
    const error = result && !result.ok ? result.error : "";
    assert.match(error, /conversation 3b27d52a/);
    assert.match(error, /C-2/);
    assert.match(error, /message_session/);
    assert.match(error, /without that ticket/);
    assert.deepStrictEqual(w.rows.get("slack:C-2"), before, "profile, title and repo are what they were");
    assert.deepStrictEqual(w.registered, [], "no upsert");
    assert.deepStrictEqual(w.turns, [], "no queued turn");
    assert.deepStrictEqual(w.posted, [], "nothing posted into the live channel");
  });

  test("an archived ticket channel walks to the next part, as before", async () => {
    const w = world({ "C-1": { archived: true }, "C-2": undefined });
    w.rows.set("slack:C-1", {
      id: "old", external_id: "slack:C-1", title: "MAT-179", profile: "coding", repo: "MatildaAI/matilda",
      messages: [{ role: "assistant" }],
    });
    const walked = await w.open("MAT-179", { title: "more", repo: "MatildaAI/matilda" });
    assert.deepStrictEqual(walked, { kind: "done", result: { ok: true, channel: "C-2" } });
    assert.deepStrictEqual(w.registered, ["slack:C-2"]);
    assert.strictEqual(w.rows.get("slack:C-1")!.title, "MAT-179", "the archived session's record is untouched too");
  });

  test("a fresh channel, and a row left by a racing inbound message, still open as the authority", async () => {
    const w = world({ "C-1": { archived: false } });
    w.rows.set("slack:C-1", {
      id: "raced", external_id: "slack:C-1", title: "Context from …", profile: "", repo: "",
      messages: [{ role: "user" }],
    });
    const walked = await w.open("MAT-200", { title: "new work", repo: "dannyighsu/caddie" });
    assert.strictEqual(walked.kind === "done" && walked.result.ok, true);
    assert.strictEqual(w.rows.get("slack:C-1")!.repo, "dannyighsu/caddie");
    assert.strictEqual(w.rows.get("slack:C-1")!.profile, "coding");
  });

  test("the registration rule can't change an existing session's repo, profile or title", () => {
    // `registerSessionConversation`'s upsert only updates WHERE the row's first
    // message isn't the assistant's; this is that predicate.
    assert.strictEqual(isRegisteredSession({ messages: [{ role: "assistant" }, { role: "user" }] }), true);
    assert.strictEqual(isRegisteredSession({ messages: [{ role: "user" }] }), false);
    assert.strictEqual(isRegisteredSession({ messages: [] }), false);
    assert.strictEqual(isRegisteredSession(null), false);
  });

  test("a live session whose channel Slack can't describe is refused rather than risked", () => {
    const decision = decideExistingCodeChannel({
      channel: "C-9",
      ticket: "MAT-1",
      part: 1,
      existing: { id: "c9", messages: [{ role: "assistant" }] },
      state: undefined,
    });
    assert.strictEqual(decision.kind, "live");
    assert.match(decision.kind === "live" ? decision.error : "", /couldn't confirm/);
  });
});

describe("the [PERSISTENT] marker", () => {
  test("is read at the start of a title, in any case", () => {
    assert.equal(isPersistentTitle("[PERSISTENT] nightly-fix"), true);
    assert.equal(isPersistentTitle("[persistent] codebase-trim"), true);
    assert.equal(isPersistentTitle("  [PERSISTENT]  nightly-fix"), true);
  });

  test("is read after the ticket prefix a code channel's name puts in front of it", () => {
    assert.equal(isPersistentTitle("MAT-161: [PERSISTENT] nightly-fix"), true);
    assert.equal(isPersistentTitle("MAT-161 (part 2): [PERSISTENT] nightly-fix"), true);
  });

  test("survives the name a code channel is given, which is the title the row keeps", () => {
    const name = codeChannelName({ task: "Nightly fixes for bogtrotter.", title: "[PERSISTENT] nightly-fix" });
    assert.equal(name, "[PERSISTENT] nightly-fix");
    assert.equal(isPersistentTitle(sessionTitle(name, "[PERSISTENT] nightly-fix")), true);
    // With no title, the brief's first line names the channel, marker and all.
    const fromTask = codeChannelName({ task: "[PERSISTENT] nightly-fix: tonight's work" });
    assert.equal(isPersistentTitle(sessionTitle(fromTask)), true);
    const ticketed = codeChannelName({ ticket: "MAT-200", task: "x", title: "[PERSISTENT] nightly-fix" });
    assert.equal(isPersistentTitle(ticketed), true);
  });

  test("is not read anywhere but the start, nor from a near-miss", () => {
    assert.equal(isPersistentTitle("Fix the bug, [PERSISTENT] cache"), false);
    assert.equal(isPersistentTitle("PERSISTENT nightly-fix"), false);
    assert.equal(isPersistentTitle("[PERSISTENT"), false);
    assert.equal(isPersistentTitle("[PERSISTENTLY] broken"), false);
    assert.equal(isPersistentTitle(""), false);
    assert.equal(isPersistentTitle(null), false);
  });

  test("the old [DO NOT CLOSE] wording is not a marker", () => {
    assert.equal(isPersistentTitle("[DO NOT CLOSE] nightly-fix"), false);
  });

  test("the exported marker is the one that is read", () => {
    assert.equal(isPersistentTitle(`${PERSISTENT_MARKER} job`), true);
  });
});

describe("withPersistentMarker (open_session's persistent: true)", () => {
  test("puts the marker in front of a title", () => {
    assert.equal(withPersistentMarker("nightly-fix"), "[PERSISTENT] nightly-fix");
  });
  test("doesn't double a marker the title already carries", () => {
    assert.equal(withPersistentMarker("[persistent] nightly-fix"), "[persistent] nightly-fix");
  });
  test("names the channel and the conversation persistent, ticketed or not", () => {
    const title = withPersistentMarker("nightly-fix");
    assert.equal(isPersistentTitle(sessionTitle("task", title)), true);
    assert.equal(isPersistentTitle(codeChannelName({ task: "task", title })), true);
    assert.equal(isPersistentTitle(codeChannelName({ ticket: "MAT-200", task: "task", title })), true);
  });
  test("a multi-line brief standing in for the title still yields a marked first line", () => {
    const title = withPersistentMarker("Tonight's nightly fixes.\nDetails follow.");
    assert.equal(codeChannelName({ task: "x", title }), "[PERSISTENT] Tonight's nightly fixes");
    assert.equal(isPersistentTitle(sessionTitle("x", title)), true);
  });
});
