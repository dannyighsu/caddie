import { test, describe } from "node:test";
import assert from "node:assert";
import {
  resolveSessionProfile,
  sessionExternalId,
  sessionTitle,
  requiresMention,
  seedPost,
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
