import { test, describe } from "node:test";
import assert from "node:assert";
import {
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
  pullRequestUrl,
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
  test("finds a bare ticket key", () => {
    assert.equal(detectTicket("MAT-161: broker the control API"), "MAT-161");
    assert.equal(detectTicket("Finish the last bullet on mat-164"), undefined, "lower case is not a key");
    assert.equal(detectTicket("Pick up MAT-164 where the PR left off"), "MAT-164");
  });

  test("a tracker URL wins over a bare key, since the link is unambiguous", () => {
    const task = "See https://linear.app/matilda-ai/issue/MAT-161/broker-the-control-api — related to MAT-99";
    assert.equal(detectTicket(task), "MAT-161");
  });

  test("ticket-shaped things that are never tickets are ignored", () => {
    // Otherwise a brief that mentions an encoding opens a channel named for it.
    assert.equal(detectTicket("Fix the UTF-8 handling in the importer"), undefined);
    assert.equal(detectTicket("Swap the GPT-4 call for Claude"), undefined);
    assert.equal(detectTicket("Patch CVE-2026-1234 in the lockfile"), undefined);
  });

  test("no key at all", () => {
    assert.equal(detectTicket("Fix the flaky poller test"), undefined);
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

  test("no ticket stays a thread — an ad-hoc fix shouldn't mint a channel", () => {
    assert.deepEqual(decideSessionRoute({ task: "Fix the flaky poller test" }), { kind: "thread" });
  });

  test("an explicit ticket beats the brief's text, and is normalized", () => {
    const route = decideSessionRoute({ task: "see MAT-99 for context", ticket: "mat-161" });
    assert.equal(route.kind === "code-channel" && route.ticket, "MAT-161");
  });

  test("the override works in both directions", () => {
    assert.equal(decideSessionRoute({ task: "MAT-161: x", codeChannel: false }).kind, "thread");
    const forced = decideSessionRoute({ task: "Fix the flaky poller test", codeChannel: true });
    assert.equal(forced.kind, "code-channel");
    assert.equal(forced.kind === "code-channel" && forced.ticket, undefined);
    assert.equal(forced.kind === "code-channel" && forced.sessionId, undefined);
  });

  test("the session id is stable per ticket, so one ticket is one channel", () => {
    const first = decideSessionRoute({ task: "MAT-161: first attempt" });
    const second = decideSessionRoute({ task: "MAT-161: asked again hours later" });
    assert.equal(
      first.kind === "code-channel" && first.sessionId,
      second.kind === "code-channel" && second.sessionId,
    );
    assert.equal(codeChannelSessionId("MAT-161"), "caddie-mat-161");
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
});

describe("codeChannelSeedPost", () => {
  test("names the ticket and the profile, and says no mention is needed", () => {
    const post = codeChannelSeedPost({ task: "Broker it", profile: "coding", ticket: "MAT-161" });
    assert.match(post, /MAT-161/);
    assert.match(post, /`coding`/);
    assert.match(post, /no mention needed/);
    assert.doesNotMatch(post, /mention me/);
  });
});

describe("codeChannelRefusal", () => {
  test("names what a person would have to change", () => {
    assert.match(codeChannelRefusal("missing_scope", "channels:manage"), /channels:manage/);
    assert.match(codeChannelRefusal("missing_scope", "channels:manage"), /reinstall/);
    assert.match(codeChannelRefusal("feature_disabled"), /Slack Code/);
  });

  test("a partial create says a retry returns the same channel, not a second one", () => {
    assert.match(codeChannelRefusal("invite_failed"), /same ticket again will return that channel/);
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

describe("pullRequestUrl", () => {
  test("finds a PR link in the middle of an answer", () => {
    const answer = "Pushed another commit. PR is https://github.com/acme/billing/pull/42 — tests pass.";
    assert.equal(pullRequestUrl(answer), "https://github.com/acme/billing/pull/42");
  });

  test("canonicalizes away anything after the number", () => {
    assert.equal(
      pullRequestUrl("https://github.com/acme/billing/pull/42/files#diff-abc"),
      "https://github.com/acme/billing/pull/42",
    );
  });

  test("takes the first when an answer names several", () => {
    const answer = "Split it: https://github.com/acme/billing/pull/42 and https://github.com/acme/billing/pull/43.";
    assert.equal(pullRequestUrl(answer), "https://github.com/acme/billing/pull/42");
  });

  test("is not fooled by a link that isn't a pull request", () => {
    assert.equal(pullRequestUrl("https://github.com/acme/billing/issues/42"), undefined);
    assert.equal(pullRequestUrl("https://github.com/acme/billing/tree/some-branch"), undefined);
    assert.equal(pullRequestUrl("no links here at all"), undefined);
  });

  test("ignores a host Slack would refuse", () => {
    assert.equal(pullRequestUrl("https://git.internal.example/acme/billing/pull/42"), undefined);
  });
});
