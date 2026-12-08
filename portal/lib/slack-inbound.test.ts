/**
 * Tests for which inbound Slack message events reach the agent (pure logic).
 *
 * Run: node --test --experimental-strip-types lib/slack-inbound.test.ts
 * (also wired as `pnpm test` in package.json)
 *
 * The event bodies follow Slack's documented `message.im` / `message.mpim`
 * payloads. The socket listener itself is thin glue and isn't covered here.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  codeChannelRoute,
  createMessageClaims,
  decideDirectMessage,
  isCodeChannelInfo,
  threadContextLine,
  type SlackMessageEvent,
} from "./slack-inbound.ts";

const BOT = "UBOT123";

const im = (over: Partial<SlackMessageEvent> = {}): SlackMessageEvent => ({
  channel_type: "im",
  channel: "D024BE91L",
  user: "U2147483697",
  text: "hello",
  ts: "1355517523.000005",
  ...over,
});

const mpim = (over: Partial<SlackMessageEvent> = {}): SlackMessageEvent =>
  im({ channel_type: "mpim", channel: "G024BE91L", ...over });

/** A message in a Slack Code channel, where every message is a turn. */
const codeChannelMessage = (over: Partial<SlackMessageEvent> = {}): SlackMessageEvent =>
  im({ channel_type: "channel", channel: "C0CQKFE3WP7", ...over });

test("a 1:1 DM is answered without a mention", () => {
  assert.deepEqual(decideDirectMessage(im(), BOT), {
    action: "handle",
    text: "hello",
    files: [],
  });
});

test("a group DM that mentions the bot is answered, without the mention in the text", () => {
  const decision = decideDirectMessage(mpim({ text: `<@${BOT}> what's on today?` }), BOT);
  assert.deepEqual(decision, { action: "handle", text: "what's on today?", files: [] });
});

test("the labelled mention form counts as a mention", () => {
  const decision = decideDirectMessage(mpim({ text: `<@${BOT}|caddie> hi` }), BOT);
  assert.deepEqual(decision, { action: "handle", text: "hi", files: [] });
});

test("a group DM without a mention is ignored", () => {
  assert.equal(decideDirectMessage(mpim({ text: "hello all" }), BOT).action, "skip");
});

test("a group DM mentioning only someone else is ignored", () => {
  assert.equal(decideDirectMessage(mpim({ text: "<@U999> hello" }), BOT).action, "skip");
});

test("a thread reply in a group DM still needs a mention", () => {
  const reply = mpim({ text: "and another thing", thread_ts: "1355517523.000005" });
  assert.equal(decideDirectMessage(reply, BOT).action, "skip");
});

test("the same event decided twice gives the same answer", () => {
  // The mention regex is global; a stateful test against it would flip here.
  const event = mpim({ text: `<@${BOT}> hi` });
  assert.equal(decideDirectMessage(event, BOT).action, "handle");
  assert.equal(decideDirectMessage(event, BOT).action, "handle");
});

test("other people named in a message stay in the text", () => {
  const decision = decideDirectMessage(mpim({ text: `<@${BOT}> ping <@U999> please` }), BOT);
  assert.deepEqual(decision, { action: "handle", text: "ping <@U999> please", files: [] });
});

test("the bot's own replies are ignored, so a reply can't trigger a run", () => {
  assert.equal(decideDirectMessage(im({ bot_id: "B123" }), BOT).action, "skip");
  assert.equal(decideDirectMessage(im({ user: BOT }), BOT).action, "skip");
});

test("another app's messages are ignored", () => {
  const event = im({ bot_id: "B456", subtype: "bot_message", user: undefined });
  assert.equal(decideDirectMessage(event, BOT).action, "skip");
});

test("housekeeping subtypes are ignored", () => {
  for (const subtype of ["message_changed", "message_deleted", "channel_join"]) {
    assert.equal(decideDirectMessage(im({ subtype }), BOT).action, "skip", subtype);
  }
});

test("a file upload is answered, with or without words", () => {
  const files = [{ name: "a.png" }];
  assert.deepEqual(
    decideDirectMessage(im({ subtype: "file_share", text: "", files }), BOT),
    { action: "handle", text: "", files },
  );
  // A bare mention with a screenshot in a group DM.
  assert.deepEqual(
    decideDirectMessage(mpim({ subtype: "file_share", text: `<@${BOT}>`, files }), BOT),
    { action: "handle", text: "", files },
  );
});

test("a forwarded message with no comment is answered, not skipped as empty", () => {
  // The regression: Slack puts a forward's content in `attachments`, so the
  // event's `text` is empty and the message was dropped before this.
  const attachments = [
    {
      is_msg_unfurl: true,
      is_share: true,
      author_name: "Jane Doe",
      channel_name: "general",
      text: "Friday at 12 works.",
    },
  ];
  const decision = decideDirectMessage(im({ text: "", attachments }), BOT);
  assert.equal(decision.action, "handle");
  assert.equal(
    decision.action === "handle" && decision.text,
    "[forwarded Slack message from Jane Doe in #general]\nFriday at 12 works.",
  );
});

test("a comment typed with a forward is kept, ahead of the forward", () => {
  const attachments = [{ is_msg_unfurl: true, author_name: "Jane", text: "Friday at 12 works." }];
  const decision = decideDirectMessage(im({ text: "book it", attachments }), BOT);
  assert.equal(decision.action === "handle" && decision.text.startsWith("book it\n\n["), true);
});

test("a forward into a group DM still needs a mention", () => {
  const attachments = [{ is_msg_unfurl: true, author_name: "Jane", text: "Friday works." }];
  assert.equal(decideDirectMessage(mpim({ text: "", attachments }), BOT).action, "skip");
  assert.equal(
    decideDirectMessage(mpim({ text: `<@${BOT}>`, attachments }), BOT).action,
    "handle",
  );
});

test("files on a forwarded message are handed over with the message's own", () => {
  const own = { name: "mine.png" };
  const forwarded = { name: "theirs.pdf" };
  const event = im({
    subtype: "file_share",
    text: "",
    files: [own],
    attachments: [{ is_msg_unfurl: true, author_name: "Jane", files: [forwarded] }],
  });
  const decision = decideDirectMessage(event, BOT);
  assert.deepEqual(decision.action === "handle" && decision.files, [own, forwarded]);
});

test("an empty message is ignored", () => {
  assert.equal(decideDirectMessage(im({ text: "" }), BOT).action, "skip");
  assert.equal(decideDirectMessage(mpim({ text: `<@${BOT}>` }), BOT).action, "skip");
  // An attachment Slack sent with nothing in it is not content either.
  assert.equal(decideDirectMessage(im({ text: "", attachments: [{}] }), BOT).action, "skip");
});

test("messages outside DMs are ignored", () => {
  for (const channel_type of ["channel", "group", undefined]) {
    assert.equal(decideDirectMessage(im({ channel_type }), BOT).action, "skip");
  }
});

test("a message can be claimed only once", () => {
  const claim = createMessageClaims();
  assert.equal(claim("G1", "1.0"), true);
  assert.equal(claim("G1", "1.0"), false);
  assert.equal(claim("G1", "2.0"), true);
  assert.equal(claim("G2", "1.0"), true);
});

test("claims are bounded, dropping the oldest", () => {
  const claim = createMessageClaims(2);
  claim("G1", "1.0");
  claim("G1", "2.0");
  claim("G1", "3.0");
  assert.equal(claim("G1", "3.0"), false);
  assert.equal(claim("G1", "1.0"), true);
});

// --- Slack Code channels ---
// Bodies follow Slack's documented `message.session` payload: an ordinary
// message with `channel_type` "channel" (public) or "group" (private).

const session = (over: Partial<SlackMessageEvent> = {}): SlackMessageEvent =>
  im({ channel_type: "channel", channel: "C123ABC456", text: "also add a test for the retry path", ...over });

test("a code channel message is answered without a mention", () => {
  assert.deepEqual(decideDirectMessage(session(), BOT, { codeChannel: true }), {
    action: "handle",
    text: "also add a test for the retry path",
    files: [],
  });
});

test("a private code channel message is answered too", () => {
  const decision = decideDirectMessage(session({ channel_type: "group" }), BOT, { codeChannel: true });
  assert.equal(decision.action, "handle");
});

test("a mention in a code channel comes out of the text", () => {
  const decision = decideDirectMessage(session({ text: `<@${BOT}> ship it` }), BOT, { codeChannel: true });
  assert.deepEqual(decision, { action: "handle", text: "ship it", files: [] });
});

test("a regular channel message is still ignored", () => {
  assert.equal(decideDirectMessage(session(), BOT).action, "skip");
  assert.equal(decideDirectMessage(session(), BOT, { codeChannel: false }).action, "skip");
});

test("the bot's own top-level post in a code channel is not answered", () => {
  const own = session({ user: BOT, bot_id: "B1" });
  assert.equal(decideDirectMessage(own, BOT, { codeChannel: true }).action, "skip");
});

test("housekeeping in a code channel is ignored", () => {
  const edit = session({ subtype: "message_changed" });
  assert.equal(decideDirectMessage(edit, BOT, { codeChannel: true }).action, "skip");
});

test("only record_type agent_channel marks a code channel", () => {
  assert.equal(
    isCodeChannelInfo({
      properties: { record_channel: { record_type: "agent_channel" } },
    }),
    true,
  );
  // A brand-new code channel's code_channel property is `{}`; it isn't the test.
  assert.equal(isCodeChannelInfo({ properties: {} }), false);
  assert.equal(isCodeChannelInfo({}), false);
  assert.equal(isCodeChannelInfo(undefined), false);
});

test("in a code channel the channel is the conversation, answered top-level", () => {
  assert.deepEqual(codeChannelRoute("C1", "111.1", undefined, true), {
    externalId: "slack:C1",
    conversationThreadTs: undefined,
    replyThreadTs: undefined,
  });
});

test("a thread reply in a code channel stays in the channel's conversation but is answered in the thread", () => {
  assert.deepEqual(codeChannelRoute("C1", "222.2", "111.1", true), {
    externalId: "slack:C1",
    conversationThreadTs: undefined,
    replyThreadTs: "111.1",
  });
});

test("outside a code channel each thread is its own conversation, as before", () => {
  assert.deepEqual(codeChannelRoute("C1", "111.1", undefined, false), {
    externalId: "slack:C1:111.1",
    conversationThreadTs: "111.1",
    replyThreadTs: "111.1",
  });
  assert.deepEqual(codeChannelRoute("C1", "222.2", "111.1", false), {
    externalId: "slack:C1:111.1",
    conversationThreadTs: "111.1",
    replyThreadTs: "111.1",
  });
});

test("threadContextLine quotes the agent's own message as its own", () => {
  assert.equal(
    threadContextLine({ text: "Done — PR #12 fixes the redirect", fromAgent: true }),
    '[In a thread, replying to your earlier message: "Done — PR #12 fixes the redirect"]',
  );
});

test("threadContextLine attributes a person's message to someone else", () => {
  assert.match(
    threadContextLine({ text: "fix the login bug", fromAgent: false }),
    /^\[In a thread, replying to an earlier message from someone else: "fix the login bug"\]$/,
  );
});

test("threadContextLine flattens and truncates a long parent", () => {
  const line = threadContextLine({ text: `## Summary\n\n${"word ".repeat(200)}`, fromAgent: true });
  assert.ok(!line.includes("\n"));
  assert.ok(line.includes("## Summary word"));
  assert.ok(line.endsWith('…"]'));
  assert.ok(line.length < 400);
});

test("threadContextLine still says it's threaded when the parent is unreadable or empty", () => {
  assert.match(threadContextLine(undefined), /In a thread/);
  assert.equal(threadContextLine({ text: "  ", fromAgent: false }), "[In a thread, replying to an earlier message from someone else]");
});

// --- the harness's own traffic (see ./self-posts) ---

test("a message the caller flags as our own traffic is skipped, whoever it looks like it is from", () => {
  // A code channel's origin context block: a human `user`, no `bot_id`, text
  // that reads like a question. Only the caller's registry can tell.
  const event = codeChannelMessage({
    text: "<https://x.slack.com/archives/D1/p1765240662338|Context> from <#D1>:\n> fix the poller",
  });
  const decision = decideDirectMessage(event, BOT, {
    codeChannel: true,
    selfTraffic: "Slack's origin context block",
  });
  assert.equal(decision.action, "skip");
  assert.match((decision as { reason: string }).reason, /our own traffic: Slack's origin context block/);
});

test("the same message with no self-traffic verdict is a turn", () => {
  const event = codeChannelMessage({ text: "changes requested — have a look" });
  assert.equal(decideDirectMessage(event, BOT, { codeChannel: true }).action, "handle");
  assert.equal(
    decideDirectMessage(event, BOT, { codeChannel: true, selfTraffic: null }).action,
    "handle",
  );
});

test("the self-traffic check runs before every other rule", () => {
  // A 1:1 DM is otherwise always answered; this one is still skipped.
  const decision = decideDirectMessage(im(), BOT, { selfTraffic: "our own post" });
  assert.equal(decision.action, "skip");
});
