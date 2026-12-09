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
  decideSessionRoute,
  codeChannelSeedPost,
  codeChannelRefusal,
  codeChannelInviteProblem,
} from "./session-entry.ts";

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
