/**
 * Tests for self-posts: the ingest guard that keeps the harness from answering
 * its own traffic in a channel it listens to.
 *
 * Run: node --test --experimental-strip-types lib/self-posts.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  BOOTSTRAP_TTL_MS,
  beginBootstrap,
  endBootstrap,
  expectOriginEcho,
  isBootstrapping,
  isExpectedOriginEcho,
  isSelfPost,
  permalinkId,
  recordSelfPost,
  resetSelfPosts,
  selfTrafficReason,
} from "./self-posts.ts";

beforeEach(() => resetSelfPosts());

// --- (channel, ts) self-posts ---

test("a recorded post is recognized, and only in its own channel", () => {
  recordSelfPost("C1", "1765240662.655");
  assert.equal(isSelfPost("C1", "1765240662.655"), true);
  assert.equal(isSelfPost("C2", "1765240662.655"), false);
  assert.equal(isSelfPost("C1", "1765240662.999"), false);
});

test("a post Slack gave no timestamp for is not recorded, and matches nothing", () => {
  recordSelfPost("C1", undefined);
  assert.equal(isSelfPost("C1", undefined), false);
  assert.equal(isSelfPost(undefined, "1.0"), false);
});

// --- bootstrapping channels ---

test("a channel is muted while it is being opened and a turn again after", () => {
  assert.equal(isBootstrapping("C1"), false);
  beginBootstrap("C1");
  assert.equal(isBootstrapping("C1"), true);
  assert.equal(isBootstrapping("C2"), false, "the mute is per channel");
  endBootstrap("C1");
  assert.equal(isBootstrapping("C1"), false);
});

test("the mute expires, so a crashed open does not deafen a channel forever", () => {
  const realNow = Date.now;
  try {
    beginBootstrap("C1");
    Date.now = () => realNow() + BOOTSTRAP_TTL_MS + 1;
    assert.equal(isBootstrapping("C1"), false);
  } finally {
    Date.now = realNow;
  }
});

// --- Slack's origin context block ---

test("the permalink id is the timestamp with its dot removed", () => {
  assert.equal(permalinkId("1765240662.338"), "p1765240662338");
});

test("an expected origin echo is recognized by the asking message's permalink", () => {
  expectOriginEcho({ messageTs: "1765240662.338" });
  const block =
    "<https://matilda.slack.com/archives/D0B1EMTU94Z/p1765240662338|Context> from <#D0B1EMTU94Z>:\n" +
    "> Two changes to the caddie repo in one pull request";
  assert.equal(isExpectedOriginEcho(block), true);
});

test("a message quoting some other permalink is a real turn", () => {
  expectOriginEcho({ messageTs: "1765240662.338" });
  assert.equal(
    isExpectedOriginEcho("<https://matilda.slack.com/archives/C9/p1700000000111|Context> from <#C9>:"),
    false,
  );
  assert.equal(isExpectedOriginEcho("have a look at the review comments"), false);
  assert.equal(isExpectedOriginEcho(undefined), false);
});

test("no origin means nothing to expect", () => {
  expectOriginEcho(undefined);
  assert.equal(isExpectedOriginEcho("anything at all"), false);
});

// --- the decision both listeners share ---

test("selfTrafficReason names which guard caught the message", () => {
  recordSelfPost("C1", "1.1");
  assert.match(selfTrafficReason({ channel: "C1", ts: "1.1" })!, /own post/);

  beginBootstrap("C2");
  assert.match(selfTrafficReason({ channel: "C2", ts: "9.9" })!, /still being opened/);

  expectOriginEcho({ messageTs: "1765240662.338" });
  assert.match(
    selfTrafficReason({ channel: "C3", ts: "9.9", text: "see p1765240662338 above" })!,
    /origin context block/,
  );
});

test("a genuine human turn passes every guard", () => {
  recordSelfPost("C1", "1.1");
  beginBootstrap("C2");
  expectOriginEcho({ messageTs: "1765240662.338" });
  assert.equal(
    selfTrafficReason({ channel: "C1", ts: "2.2", text: "changes requested on the PR, have a look" }),
    null,
  );
});

// --- the regression this exists for ---

test("opening a session produces no inbound turns from its own bootstrap, and the person's first message is one", () => {
  // The live sequence from 2026-12-08, channel C0CQKFE3WP7: the origin is
  // registered, then Slack's context block and our own brief both arrive.
  const origin = { messageTs: "1765240662.338" };
  expectOriginEcho(origin);
  const channel = "C0CQKFE3WP7";
  beginBootstrap(channel);

  const contextBlock = {
    channel,
    ts: "1765240662.400",
    // Attributed to the human who asked — which is why `bot_id` never caught it.
    text: `<https://x.slack.com/archives/D0B1EMTU94Z/${permalinkId(origin.messageTs)}|Context> from <#D0B1EMTU94Z>:\n> Two changes to the caddie repo`,
  };
  assert.ok(selfTrafficReason(contextBlock), "Slack's origin context block is not a turn");

  // Our own opening brief, recorded by `sendMessage`.
  recordSelfPost(channel, "1765240662.655");
  const brief = { channel, ts: "1765240662.655", text: "*Coding session* — `coding`\n\nTwo changes…" };
  assert.ok(selfTrafficReason(brief), "the opening brief is not a turn");

  endBootstrap(channel);

  // A person typing in the channel afterwards is a turn.
  assert.equal(
    selfTrafficReason({ channel, ts: "1765240700.100", text: "actually skip the allowlist" }),
    null,
  );
});
