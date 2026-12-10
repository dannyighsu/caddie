/**
 * Tests for `message_session`: the orchestrator sending a follow-up turn into
 * a coding session that is already open.
 *
 * Slack, the database, the ledger and the turn are injected, so these are the
 * rules — which sessions take a message, which are refused and why, that the
 * message queues behind a turn rather than racing it, and that its visible copy
 * never comes back as a second turn — not the plumbing.
 *
 * Run: node --test --experimental-strip-types lib/session-message.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  composeVisiblePost,
  messageSlackSession,
  sessionPlace,
  type SessionConversation,
  type SessionMessageDeps,
} from "./session-message.ts";
import { awaitLane, claimLane, forgetLane, laneQueueLength, releaseLane, type LaneTicket } from "./lane-gate.ts";
import { resetSelfPosts, selfTrafficReason } from "./self-posts.ts";
import { toTrustTier } from "./identity.ts";
import type { InboundMessageParams } from "./messaging.ts";
import { primeTeamRoster } from "./team.ts";


const CHANNEL = "C0CREB1AH0A";
const LIVE: SessionConversation = {
  id: "conv-live",
  external_id: `slack:${CHANNEL}`,
  profile: "coding",
  messages: [{ role: "assistant" }, { role: "user" }],
};
const THREAD: SessionConversation = {
  id: "conv-thread",
  external_id: "slack:C0DEFAULT:1765400000.000100",
  profile: "coding",
  messages: [{ role: "assistant" }],
};
const ORDINARY_THREAD: SessionConversation = {
  id: "conv-chat",
  external_id: "slack:C0DEFAULT:1765400000.000200",
  profile: null,
  messages: [{ role: "user" }, { role: "assistant" }],
};

interface Harness {
  deps: SessionMessageDeps;
  posts: Array<{ channel: string; threadTs?: string; text: string; ts: string }>;
  turns: Array<{ params: InboundMessageParams; laneTicket?: LaneTicket }>;
  flushed: string[];
}

function harness(
  rows: SessionConversation[],
  opts: {
    state?: { isArchived: boolean; isCodeChannel: boolean } | undefined;
    pending?: boolean;
    running?: boolean;
    postFails?: boolean;
  } = {}
): Harness {
  const posts: Harness["posts"] = [];
  const turns: Harness["turns"] = [];
  const flushed: string[] = [];
  let n = 0;
  const nextTs = () => `1765400100.${String(++n).padStart(6, "0")}`;
  const state = "state" in opts ? opts.state : { isArchived: false, isCodeChannel: true };
  return {
    posts,
    turns,
    flushed,
    deps: {
      getConversation: async (id) => rows.find((r) => r.id === id) ?? null,
      getConversationByExternalId: async (ext) => rows.find((r) => r.external_id === ext) ?? null,
      channelState: async () => state,
      archivePending: async () => opts.pending ?? false,
      post: async (channel, text) => {
        if (opts.postFails) throw Object.assign(new Error("boom"), { data: { error: "is_archived" } });
        const ts = nextTs();
        posts.push({ channel, text, ts });
        return ts;
      },
      postInThread: async (channel, threadTs, text) => {
        const ts = nextTs();
        posts.push({ channel, threadTs, text, ts });
        return ts;
      },
      flushArchive: async (channel) => {
        flushed.push(channel);
      },
      startTurn: async (params, o) => {
        turns.push({ params, laneTicket: o.laneTicket });
      },
      isRunning: async () => opts.running ?? false,
      agentName: () => "Bogtrotter",
    },
  };
}

beforeEach(() => {
  primeTeamRoster([{ id: "owner", name: "Owner", emails: [], slackId: "U1", isOwner: true }]);
  resetSelfPosts();
  for (const r of [LIVE, THREAD, ORDINARY_THREAD]) forgetLane(r.id);
});

test("an open code-channel session gets the message as its next turn, on its own conversation", async () => {
  const h = harness([LIVE]);
  const result = await messageSlackSession(
    { conversationId: LIVE.id, message: "Also add a test for the archived case.", portalOwner: "owner" },
    h.deps
  );
  assert.equal(result.success, true);
  assert.equal(h.turns.length, 1);
  const { params, laneTicket } = h.turns[0];
  assert.equal(params.externalId, `slack:${CHANNEL}`);
  assert.equal(params.text, "Also add a test for the archived case.");
  assert.equal(params.deliveryMode, "auto");
  assert.ok(laneTicket, "a lane ticket is taken so the turn is ordered, not raced");
  assert.equal(laneTicket!.lane, LIVE.id);

  // The orchestrator's identity: the team tier open_session's first turn gets,
  // and no more — but marked as the orchestrator's words.
  assert.equal(params.identity.kind, "authenticated");
  assert.equal(toTrustTier(params.identity), "team");
  assert.equal(params.identity.kind === "authenticated" && params.identity.via, "orchestrator");
  assert.equal(params.identity.channel, "portal");

  // Visible, top-level, headed with the agent's name.
  assert.deepEqual(
    h.posts.map((p) => [p.channel, p.threadTs, p.text]),
    [[CHANNEL, undefined, "*From Bogtrotter:*\nAlso add a test for the archived case."]]
  );

  // The session's answer is relayed top-level into its channel, then the
  // archive a self-closing session is waiting for.
  await params.replyFn("done");
  assert.deepEqual(h.posts.at(-1)!.text, "done");
  assert.equal(h.posts.at(-1)!.threadTs, undefined);
  assert.deepEqual(h.flushed, [CHANNEL]);
});

test("the session can be named by its code channel instead", async () => {
  const h = harness([LIVE]);
  const result = await messageSlackSession({ channel: CHANNEL, message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, true);
  assert.equal(result.success && result.conversationId, LIVE.id);
});

test("a thread session is posted to, and answered in, its thread", async () => {
  const h = harness([THREAD]);
  const result = await messageSlackSession({ conversationId: THREAD.id, message: "redirect", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, true);
  assert.equal(h.posts[0].channel, "C0DEFAULT");
  assert.equal(h.posts[0].threadTs, "1765400000.000100");
  await h.turns[0].params.replyFn("ok");
  assert.equal(h.posts.at(-1)!.threadTs, "1765400000.000100");
  assert.deepEqual(h.flushed, [], "a thread has no channel to archive");
});

test("an archived session is refused, and nothing is posted or queued", async () => {
  const h = harness([LIVE], { state: { isArchived: true, isCodeChannel: true } });
  const result = await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, false);
  assert.match(!result.success ? result.error : "", /closed — its channel is archived/);
  assert.equal(h.posts.length, 0);
  assert.equal(h.turns.length, 0);
  assert.equal(laneQueueLength(LIVE.id), 0, "a refusal leaves no claim behind");
});

test("a session that closed itself and is waiting to be archived is refused", async () => {
  const h = harness([LIVE], { pending: true });
  const result = await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, false);
  assert.match(!result.success ? result.error : "", /closed itself/);
  assert.equal(h.turns.length, 0);
});

test("anything that isn't a session is refused with a clear error", async () => {
  const h = harness([ORDINARY_THREAD]);
  const notSession = await messageSlackSession(
    { conversationId: ORDINARY_THREAD.id, message: "hi", portalOwner: "owner" },
    h.deps
  );
  assert.equal(notSession.success, false);
  assert.match(!notSession.success ? notSession.error : "", /is not a coding session/);

  const missing = await messageSlackSession({ conversationId: "nope", message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(missing.success, false);
  assert.match(!missing.success ? missing.error : "", /No coding session/);

  const notCode = harness([LIVE], { state: { isArchived: false, isCodeChannel: false } });
  const plain = await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, notCode.deps);
  assert.equal(plain.success, false);

  const empty = await messageSlackSession({ conversationId: LIVE.id, message: "  ", portalOwner: "owner" }, h.deps);
  assert.equal(empty.success, false);
  const nameless = await messageSlackSession({ message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(nameless.success, false);

  assert.equal(h.turns.length + notCode.turns.length, 0);
});

test("a channel Slack couldn't describe is still reachable, as list_sessions keeps it", async () => {
  const h = harness([LIVE], { state: undefined });
  const result = await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, true);
});

test("a message arriving while a turn is running queues behind it rather than racing it", async () => {
  // Something is already in line for the lane — a turn being dispatched.
  const ahead = claimLane(LIVE.id);
  const h = harness([LIVE], { running: true });
  const result = await messageSlackSession({ conversationId: LIVE.id, message: "and this", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, true);
  assert.equal(result.success && result.turnInFlight, true);

  // Handed to the same inbound path every turn takes — which steers it into the
  // running turn or holds it as the next one — with a place behind `ahead`.
  assert.equal(h.turns.length, 1, "one turn handed over, no second run started here");
  const ticket = h.turns[0].laneTicket!;
  assert.equal(laneQueueLength(LIVE.id), 2);
  let reached = false;
  const waiting = awaitLane(ticket, 5_000).then(() => {
    reached = true;
  });
  await new Promise((r) => setImmediate(r));
  assert.equal(reached, false, "it waits for the turn ahead to dispatch");
  releaseLane(ahead);
  await waiting;
  assert.equal(reached, true);
  releaseLane(ticket);
});

test("a person's message said while the orchestrator's is posting queues behind it", async () => {
  const h = harness([LIVE]);
  let personTicket: LaneTicket | undefined;
  const realPost = h.deps.post!;
  h.deps.post = async (channel, text) => {
    // The person types while the visible post is in flight.
    personTicket ??= claimLane(LIVE.id);
    return realPost(channel, text);
  };
  await messageSlackSession({ conversationId: LIVE.id, message: "first", portalOwner: "owner" }, h.deps);
  const ours = h.turns[0].laneTicket!;
  assert.ok(ours.id < personTicket!.id, "the orchestrator's message holds the earlier place");
  releaseLane(ours);
  releaseLane(personTicket!);
});

test("the visible post is recorded as a self-post, so it is never ingested as a second turn", async () => {
  const h = harness([LIVE]);
  await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, h.deps);
  const visible = h.posts[0];
  assert.equal(
    selfTrafficReason({ channel: visible.channel, ts: visible.ts, text: visible.text }),
    "our own post"
  );
  // A person's message in the same channel is still a turn.
  assert.equal(selfTrafficReason({ channel: CHANNEL, ts: "1765400999.000001", text: "hi" }), null);
});

test("a refused post queues nothing and releases its place in the lane", async () => {
  const h = harness([LIVE], { postFails: true });
  const result = await messageSlackSession({ conversationId: LIVE.id, message: "hi", portalOwner: "owner" }, h.deps);
  assert.equal(result.success, false);
  assert.match(!result.success ? result.error : "", /is_archived/);
  assert.equal(h.turns.length, 0);
  assert.equal(laneQueueLength(LIVE.id), 0);
});

test("a conversation id and a channel that disagree are refused", async () => {
  const h = harness([LIVE]);
  const result = await messageSlackSession(
    { conversationId: LIVE.id, channel: "C0OTHER", message: "hi", portalOwner: "owner" },
    h.deps
  );
  assert.equal(result.success, false);
  assert.equal(h.turns.length, 0);
});

test("sessionPlace: a thread is a session only with a pinned profile and the seed post first", () => {
  assert.deepEqual(sessionPlace(LIVE), { ok: true, place: { kind: "code-channel", channel: CHANNEL } });
  assert.equal(sessionPlace(THREAD).ok, true);
  assert.equal(sessionPlace(ORDINARY_THREAD).ok, false);
  assert.equal(sessionPlace({ ...THREAD, profile: null }).ok, false);
  assert.equal(sessionPlace({ id: "e", external_id: "email:abc", profile: "coding", messages: [{ role: "assistant" }] }).ok, false);
  assert.equal(sessionPlace({ id: "d", external_id: "slack:D0123", profile: null, messages: [] }).ok, false);
});

test("composeVisiblePost heads the message with the agent's name", () => {
  assert.equal(composeVisiblePost("Bogtrotter", "  do the thing \n"), "*From Bogtrotter:*\ndo the thing");
});
