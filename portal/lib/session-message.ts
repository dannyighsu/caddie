/**
 * `message_session` — the orchestrator agent sends a follow-up turn into a
 * coding session that is already open.
 *
 * Before this, `open_session` was the orchestrator's only way into a session:
 * it could start one and never speak to it again. A later turn only arrived
 * through Slack, and the orchestrator's own Slack posts never become turns —
 * ./slack-inbound drops the bot's messages and ./self-posts drops anything the
 * harness posted, which is correct and stays. So `post_to_slack` into a code
 * channel showed up there and the session never heard it, and calling
 * `open_session` again for the same ticket re-registered the conversation "as
 * the authority" — a reset of a live session's record, not a message to it —
 * and is now refused instead (`gateExistingCodeChannel` in ./session-entry). On 2026-12-10 a related
 * task for an open session had to be pasted into its channel by hand.
 *
 * What this does, in order:
 *
 *   1. **Finds the session**, by conversation id or by code channel, and
 *      refuses anything that isn't an open one: no such conversation, a
 *      conversation that isn't a session, a code channel Slack says is archived
 *      or isn't a code channel, or one whose session has closed itself and is
 *      waiting to be archived (./session-close). The open set is the one
 *      `list_sessions` reports, plus thread sessions (a session that fell back
 *      to a thread, or was asked for one), which `list_sessions` omits only
 *      because a thread has no channel to archive.
 *   2. **Claims the lane** (./lane-gate), synchronously, once the session is
 *      known good — so the message takes its place in line behind a turn
 *      that is being dispatched, the way `open_session`'s brief does, rather
 *      than racing it to the container.
 *   3. **Posts it where the person can see it**, prefixed `From <agent>:`, into
 *      the channel (top-level) or the session's thread. The post primitives in
 *      ./slack record every post as a self-post already; it is recorded here
 *      too, explicitly, because the one thing this must never do is come back
 *      through ./slack-inbound as a second copy of the same turn.
 *   4. **Queues the turn** through `handleInboundMessage` on the session's own
 *      conversation, external id and pinned profile, with the session's own
 *      relay — exactly as a review, a CI failure or an orchestrator check
 *      reaches it. A turn already running is steered or held-and-run-next by
 *      the dispatcher (MAT-177); nothing here starts a second run.
 *
 * **Trust.** The turn runs on `orchestratorIdentity`: `portalIdentity`, the one
 * `open_session` gives a session's first turn, marked `via: "orchestrator"`. So
 * its tier is `team` — no more than a team member's own message in the
 * channel — and the session's prompt and history label it as the
 * orchestrator's words on that member's behalf, not the member's own.
 *
 * **Who can call it.** Only the orchestrator: the tool is in the `egress`
 * capability, which every coding/cloud profile removes, which placement refuses
 * on `ephemeral` (it needs the control API), and whose actions the control
 * broker does not forward from a container (`BROKERED_ACTIONS`). So a session
 * cannot message another session.
 *
 * Side effects are injected (the ./orchestrator-checks pattern), so the rules
 * test without Slack, Postgres or a launcher.
 */

import { claimLane, releaseLane, type LaneTicket } from "./lane-gate.ts";
import { recordSelfPost } from "./self-posts.ts";
import { codeChannelFromExternalId } from "./session-sweep.ts";
import { orchestratorIdentity, type UserId } from "./identity.ts";
import type { InboundMessageParams } from "./messaging.ts";

/* ------------------------------------------------------------------ *
 * Rules (pure)
 * ------------------------------------------------------------------ */

/** As much of a conversation row as these rules need. */
export interface SessionConversation {
  id: string;
  external_id: string | null;
  profile: string | null;
  messages: { role: string }[];
}

/** Where a session lives in Slack, and so where its posts and answers go. */
export type SessionPlace =
  | { kind: "code-channel"; channel: string }
  | { kind: "thread"; channel: string; threadTs: string };

/**
 * Where a conversation's session lives, or why it isn't a session.
 *
 * A code channel is a session by its key alone (`slack:C123`, see
 * `codeChannelFromExternalId`): a code channel is a conversation the harness
 * opened for one. A thread (`slack:C123:1700000000.1`) is any Slack thread the
 * agent has talked in, so it needs the two marks `open_session`'s thread path
 * leaves and an ordinary thread doesn't: a pinned profile
 * (`registerSessionConversation`) and the seed post as its first message, which
 * is the assistant's — an ordinary thread opens with somebody else's message.
 */
export function sessionPlace(
  conversation: SessionConversation
): { ok: true; place: SessionPlace } | { ok: false; error: string } {
  const externalId = conversation.external_id ?? "";
  const channel = codeChannelFromExternalId(externalId);
  if (channel) return { ok: true, place: { kind: "code-channel", channel } };

  const parts = externalId.split(":");
  const isThread = parts.length === 3 && parts[0] === "slack" && !!parts[1] && !!parts[2];
  if (isThread && conversation.profile && conversation.messages[0]?.role === "assistant") {
    return { ok: true, place: { kind: "thread", channel: parts[1], threadTs: parts[2] } };
  }
  return {
    ok: false,
    error:
      `Conversation ${conversation.id} is not a coding session` +
      (externalId ? ` (${externalId})` : "") +
      ". message_session only reaches sessions opened with open_session — `list_sessions` lists them. " +
      "To reach anything else, use post_to_slack or reply.",
  };
}

/** The visible post: what the person in the session's channel sees. */
export function composeVisiblePost(agent: string, message: string): string {
  return `*From ${agent}:*\n${message.trim()}`;
}

/* ------------------------------------------------------------------ *
 * Dependencies
 * ------------------------------------------------------------------ */

export interface SessionMessageDeps {
  /** A conversation by id. */
  getConversation?: (id: string) => Promise<SessionConversation | null>;
  /** A conversation by external id. */
  getConversationByExternalId?: (externalId: string) => Promise<SessionConversation | null>;
  /** Slack's view of a channel; undefined when it can't be read. */
  channelState?: (channel: string) => Promise<{ isArchived: boolean; isCodeChannel: boolean } | undefined>;
  /** Whether the session closed itself and its channel is waiting to be archived. */
  archivePending?: (channel: string) => Promise<boolean>;
  /** Top-level post into a channel; returns the ts. */
  post?: (channel: string, text: string) => Promise<string | undefined>;
  /** Post into a thread; returns the ts. */
  postInThread?: (channel: string, threadTs: string, text: string) => Promise<string | undefined>;
  /** Archives the channel if the session closed itself in the delivered turn. */
  flushArchive?: (channel: string) => Promise<unknown>;
  /** Starts (or queues) the session's turn. Defaults to `handleInboundMessage`. */
  startTurn?: (params: InboundMessageParams, opts: { laneTicket?: LaneTicket }) => Promise<unknown>;
  /** Whether a turn is executing in this conversation now, for the result only. */
  isRunning?: (externalId: string) => Promise<boolean>;
  /** What the visible post calls the agent. Defaults to `AGENT_NAME`. */
  agentName?: () => string;
}

const realGetConversation = async (id: string) => (await import("./db.ts")).getConversation(id);
const realGetByExternalId = async (externalId: string) =>
  (await import("./db.ts")).getConversationByExternalId(externalId);
const realChannelState = async (channel: string) => (await import("./slack.ts")).channelState(channel);
const realArchivePending = async (channel: string) =>
  (await import("./session-close.ts")).archivePendingFor(channel);
const realPost = async (channel: string, text: string) => (await import("./slack.ts")).sendMessage(channel, text);
const realPostInThread = async (channel: string, threadTs: string, text: string) =>
  (await import("./slack.ts")).replyInThread(channel, threadTs, text);
const realFlushArchive = async (channel: string) => (await import("./session-close.ts")).flushArchive(channel);
const realStartTurn = async (params: InboundMessageParams, opts: { laneTicket?: LaneTicket }) =>
  (await import("./messaging.ts")).handleInboundMessage(params, opts);
const realIsRunning = async (externalId: string) =>
  (await (await import("./job-ledger.ts")).runningRunsByExternalId([externalId])).has(externalId);
const realAgentName = () => process.env.AGENT_NAME || "Caddie";

/* ------------------------------------------------------------------ *
 * The action
 * ------------------------------------------------------------------ */

export interface MessageSessionInput {
  /** The session's conversation id, as `list_sessions` and `open_session` report it. */
  conversationId?: string;
  /** Or its code channel's id. */
  channel?: string;
  /** What to tell the session. Becomes its next turn. */
  message: string;
  /** The team member the orchestrator acts for. */
  portalOwner: UserId;
}

export type MessageSessionResult =
  | {
      success: true;
      conversationId: string;
      kind: SessionPlace["kind"];
      channel: string;
      threadTs?: string;
      /** The visible post's ts. */
      postTs?: string;
      /**
       * Whether a turn was already executing. The message then reaches that
       * turn or runs straight after it — the session's answer comes either way.
       */
      turnInFlight: boolean;
    }
  | { success: false; error: string };

/**
 * Send `message` into an open session as its next turn. Returns as soon as the
 * turn is queued; the session's answer is relayed into its own channel, as
 * every turn's is, and never comes back here.
 */
export async function messageSlackSession(
  input: MessageSessionInput,
  deps: SessionMessageDeps = {}
): Promise<MessageSessionResult> {
  const getConversation = deps.getConversation ?? realGetConversation;
  const getByExternalId = deps.getConversationByExternalId ?? realGetByExternalId;
  const readChannel = deps.channelState ?? realChannelState;
  const archivePending = deps.archivePending ?? realArchivePending;
  const post = deps.post ?? realPost;
  const postInThread = deps.postInThread ?? realPostInThread;
  const flush = deps.flushArchive ?? realFlushArchive;
  const startTurn = deps.startTurn ?? realStartTurn;
  const isRunning = deps.isRunning ?? realIsRunning;
  const agent = (deps.agentName ?? realAgentName)();

  const message = input.message?.trim();
  if (!message) return { success: false, error: "A message is required: it is the session's next turn." };
  if (!input.conversationId && !input.channel) {
    return {
      success: false,
      error: "Say which session: a conversationId or a code channel id, as list_sessions reports them.",
    };
  }

  const conversation = input.conversationId
    ? await getConversation(input.conversationId)
    : await getByExternalId(`slack:${input.channel}`);
  const named = input.conversationId ? `conversation ${input.conversationId}` : `channel ${input.channel}`;
  if (!conversation?.external_id) {
    return {
      success: false,
      error: `No coding session for ${named}. list_sessions lists the open ones; open_session starts a new one.`,
    };
  }

  const where = sessionPlace(conversation);
  if (!where.ok) return { success: false, error: where.error };
  const place = where.place;
  if (input.channel && input.conversationId && place.channel !== input.channel) {
    return {
      success: false,
      error: `Conversation ${input.conversationId} is the session in ${place.channel}, not ${input.channel}. Pass one or the other.`,
    };
  }

  if (place.kind === "code-channel") {
    const state = await readChannel(place.channel);
    // An unreadable channel is let through, as `list_sessions` keeps it: a
    // transient Slack failure must not make an open session unreachable, and
    // the visible post below fails loudly if the channel really is gone.
    if (state && !state.isCodeChannel) {
      return { success: false, error: `${place.channel} is not a Slack Code channel, so it is not a session.` };
    }
    if (state?.isArchived) {
      return {
        success: false,
        error:
          `The session in ${place.channel} is closed — its channel is archived. A closed session can't take ` +
          "another turn; work that restarts on its ticket opens the ticket's next channel with open_session.",
      };
    }
    if (await archivePending(place.channel)) {
      return {
        success: false,
        error:
          `The session in ${place.channel} has closed itself and its channel is being archived. ` +
          "It won't take another turn; open_session starts the next one.",
      };
    }
  }

  // Claimed once the session is known good and before the post, so a person's
  // message that arrives while we post queues behind this one rather than
  // jumping it, and this one queues behind anything already in line. Released
  // below if the visible post fails, so a refused message never wedges the queue.
  const laneTicket = claimLane(conversation.id);

  const turnInFlight = await isRunning(conversation.external_id).catch(() => false);

  const visible = composeVisiblePost(agent, message);
  let postTs: string | undefined;
  try {
    postTs =
      place.kind === "code-channel"
        ? await post(place.channel, visible)
        : await postInThread(place.channel, place.threadTs, visible);
  } catch (err) {
    releaseLane(laneTicket);
    const code = (err as { data?: { error?: string } }).data?.error;
    return {
      success: false,
      error:
        `Slack refused the post into ${place.channel}` +
        (code ? ` (\`${code}\`)` : `: ${err instanceof Error ? err.message : String(err)}`) +
        ". Nothing was queued.",
    };
  }
  // The post primitives already record this; recorded again so the guarantee
  // doesn't rest on which primitive was injected. The ingest path must never
  // see the visible copy as a person's turn.
  recordSelfPost(place.channel, postTs);

  const externalId = conversation.external_id;
  const relay =
    place.kind === "code-channel"
      ? async (reply: string) => {
          // Top-level, as every code-channel answer is, then the archive a
          // session that closed itself in this turn is waiting for.
          await post(place.channel, reply);
          await flush(place.channel);
        }
      : async (reply: string) => {
          await postInThread(place.channel, place.threadTs, reply);
        };

  // In the background: a turn can take many minutes, and the caller is an
  // orchestrator run answering someone else. Errors are said in the session's
  // own channel rather than thrown at a caller that has moved on.
  void startTurn(
    {
      text: message,
      externalId,
      traceName: "orchestrator-message",
      identity: orchestratorIdentity(input.portalOwner),
      traceMetadata: { channel: place.channel, kind: place.kind },
      context: { originChannel: "slack" },
      deliveryMode: "auto",
      // The visible post is the acknowledgement.
      quiet: true,
      replyTarget: { channel: "slack", externalId },
      replyFn: relay,
    },
    { laneTicket }
  ).catch(async (err) => {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[SessionMessage] Turn failed for ${externalId}:`, error);
    try {
      await relay(`The orchestrator's message couldn't be run as a turn: ${error}`);
    } catch {
      // Best effort.
    }
  });

  console.log(
    `[SessionMessage] Queued an orchestrator message for ${conversation.id} (${externalId})` +
      (turnInFlight ? " behind the turn in flight" : "")
  );

  return {
    success: true,
    conversationId: conversation.id,
    kind: place.kind,
    channel: place.channel,
    ...(place.kind === "thread" && { threadTs: place.threadTs }),
    ...(postTs && { postTs }),
    turnInFlight,
  };
}
