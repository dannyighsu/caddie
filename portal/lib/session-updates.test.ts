/**
 * Tests for session-updates: a coding session's mid-turn `post_update`.
 *
 * What it must hold: the update lands top-level in the session's own code
 * channel and nowhere else; it is refused outside a running turn and past the
 * per-turn cap; it is recorded in the conversation as an update, never as the
 * answer; and the post comes back from Slack as our own traffic, not a turn.
 * Slack and the database are injected; the activity state is the real module.
 *
 * Run: node --test --experimental-strip-types lib/session-updates.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import { postSessionUpdate, UPDATE_CAP_PER_TURN, type SessionUpdateDeps } from "./session-updates.ts";
import { beginActivity, resetActivity, setActivitySink } from "./conversation-activity.ts";
import { recordSelfPost, resetSelfPosts, selfTrafficReason } from "./self-posts.ts";
import { decideDirectMessage } from "./slack-inbound.ts";
import { countAssistantTurns } from "./reply-check.ts";

const MINE = "C0MINE";
const OTHER = "C0OTHER";

/** A fake Slack + conversations table with two code-channel sessions. */
function fakes() {
  const posts: Array<{ channel: string; text: string; ts: string }> = [];
  const history = new Map<string, Array<{ role: string; content: string; update?: true }>>([
    ["conv-mine", []],
    ["conv-other", []],
  ]);
  let nextTs = 1;
  const deps: SessionUpdateDeps = {
    conversationFor: async (channel) => (channel === MINE ? "conv-mine" : channel === OTHER ? "conv-other" : null),
    // Mirrors `sendMessage` in ./slack: a top-level post, recorded as a self-post.
    post: async (channel, text) => {
      const ts = `1700000000.${String(nextTs++).padStart(6, "0")}`;
      posts.push({ channel, text, ts });
      recordSelfPost(channel, ts);
      return ts;
    },
    record: async (conversationId, text) => {
      history.get(conversationId)!.push({ role: "assistant", content: text, update: true });
    },
  };
  return { posts, history, deps };
}

beforeEach(() => {
  resetActivity();
  resetSelfPosts();
  // No Slack status writes from these tests.
  setActivitySink({ setStatus: async () => {}, flushArchive: async () => {}, channelOf: () => null });
});

test("an update lands top-level in the session's own channel and is recorded as an update", async () => {
  const { posts, history, deps } = fakes();
  const turn = beginActivity(`slack:${MINE}`);
  const result = await postSessionUpdate({ channel: MINE, message: "Opened https://github.com/o/r/pull/7" }, deps);
  turn();

  assert.equal(result.success, true);
  assert.equal(result.remaining, UPDATE_CAP_PER_TURN - 1);
  assert.deepEqual(
    posts.map((p) => [p.channel, p.text]),
    [[MINE, "Opened https://github.com/o/r/pull/7"]]
  );
  assert.deepEqual(history.get("conv-mine"), [
    { role: "assistant", content: "Opened https://github.com/o/r/pull/7", update: true },
  ]);
  assert.deepEqual(history.get("conv-other"), []);
});

test("it cannot reach a channel that is not this session's: no channel, a non-session, an idle session", async () => {
  const { posts, deps } = fakes();
  beginActivity(`slack:${MINE}`);

  // No injected channel: not a code-channel session at all.
  assert.equal((await postSessionUpdate({ message: "hi" }, deps)).success, false);
  // A channel with no session behind it.
  assert.equal((await postSessionUpdate({ channel: "C0RANDOM", message: "hi" }, deps)).success, false);
  // A DM id is never a session.
  assert.equal((await postSessionUpdate({ channel: "D0DM", message: "hi" }, deps)).success, false);
  // Another session that has no turn running: refused even though it exists.
  const other = await postSessionUpdate({ channel: OTHER, message: "hi" }, deps);
  assert.equal(other.success, false);
  assert.match(other.error!, /No turn is running/);

  assert.deepEqual(posts, []);
});

test("the per-turn cap refuses past the limit, and the next turn starts fresh", async () => {
  const { posts, deps } = fakes();
  const turn = beginActivity(`slack:${MINE}`);
  for (let i = 0; i < UPDATE_CAP_PER_TURN; i++) {
    assert.equal((await postSessionUpdate({ channel: MINE, message: `u${i}` }, deps)).success, true);
  }
  const over = await postSessionUpdate({ channel: MINE, message: "one too many" }, deps);
  assert.equal(over.success, false);
  assert.match(over.error!, /final message/);
  assert.equal(posts.length, UPDATE_CAP_PER_TURN);
  turn();

  const next = beginActivity(`slack:${MINE}`);
  assert.equal((await postSessionUpdate({ channel: MINE, message: "next turn" }, deps)).success, true);
  next();
});

test("empty and overlong updates are refused without posting", async () => {
  const { posts, deps } = fakes();
  beginActivity(`slack:${MINE}`);
  assert.equal((await postSessionUpdate({ channel: MINE, message: "   " }, deps)).success, false);
  assert.equal((await postSessionUpdate({ channel: MINE, message: "x".repeat(5000) }, deps)).success, false);
  assert.deepEqual(posts, []);
});

test("the posted update comes back from Slack as our own traffic, not a turn", async () => {
  const { posts, deps } = fakes();
  beginActivity(`slack:${MINE}`);
  await postSessionUpdate({ channel: MINE, message: "Blocked: need a token" }, deps);
  const [post] = posts;

  // The event Slack delivers for it, as the socket listener sees it: in a code
  // channel every message is a turn, so only the self-post registry stands
  // between this and the session answering itself.
  const event = { type: "message", channel: MINE, channel_type: "channel", ts: post.ts, text: post.text, user: "U0BOT" };
  const decision = decideDirectMessage(event, "U0BOTUSER", {
    codeChannel: true,
    selfTraffic: selfTrafficReason(event),
  });
  assert.equal(decision.action, "skip");
  // And it is the self-post record doing it: the same event from a person
  // would be a turn.
  assert.notEqual(decideDirectMessage(event, "U0BOTUSER", { codeChannel: true, selfTraffic: null }).action, "skip");
});

test("a failed record does not fail the update the person has already seen", async () => {
  const { posts, deps } = fakes();
  beginActivity(`slack:${MINE}`);
  const result = await postSessionUpdate(
    { channel: MINE, message: "PR opened" },
    { ...deps, record: async () => { throw new Error("db down"); } }
  );
  assert.equal(result.success, true);
  assert.equal(posts.length, 1);
});

test("an update is not an answer: it doesn't count as the turn's reply", () => {
  // The final text is still the turn's answer; nothing that counts answers
  // may treat an update as one.
  assert.equal(
    countAssistantTurns([
      { role: "user" },
      { role: "assistant", update: true },
    ]),
    0
  );
  assert.equal(countAssistantTurns([{ role: "assistant", update: true }, { role: "assistant" }]), 1);
});
