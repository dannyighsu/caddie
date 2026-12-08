/**
 * Inbound Slack message events — which ones the agent answers.
 *
 * Pure: no API client, no socket. Channels reach the agent through `app_mention`
 * alone, but Slack never sends that event for a 1:1 DM, so DMs arrive as plain
 * `message` events (`message.im`, `message.mpim`) and the rule is applied here:
 * a 1:1 DM is always for the agent; a group DM only when it mentions the bot.
 *
 * A Slack Code channel is the third kind. It is a channel that exists for one
 * piece of agent work, so like a 1:1 DM everything said in it is for the agent,
 * mention or not. Its messages arrive as `message.session` events, which carry
 * an ordinary `channel_type` of `channel` or `group` and nothing marking them as
 * a code channel, so the caller looks the channel up and says so.
 *
 * `message` is a noisy event. It fires for the bot's own replies, so answering
 * one unfiltered is a loop, and for edits, deletions and other housekeeping,
 * which Slack marks with a `subtype`.
 *
 * `bot_id` is not enough on its own. Slack writes some of the harness's own
 * traffic into a channel attributed to a *person* — an origin context block
 * carries the origin message's author — so the caller also passes `selfTraffic`,
 * the verdict of ./self-posts. See that file for what went wrong without it.
 */

import type { SlackFile } from "./slack-files.ts";
import {
  attachmentFiles,
  messageText,
  type SlackAttachment,
} from "./slack-forwards.ts";

/** The fields of a `message` event this path uses; all optional, as Slack's shape is untrusted. */
export interface SlackMessageEvent {
  subtype?: string;
  bot_id?: string;
  user?: string;
  text?: string;
  channel?: string;
  channel_type?: string;
  ts?: string;
  thread_ts?: string;
  files?: SlackFile[];
  /** Forwarded/shared messages and link previews. See ./slack-forwards. */
  attachments?: SlackAttachment[];
}

/** Subtypes that are still a person saying something. Any other is housekeeping. */
const PERSON_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

export type DirectMessageDecision =
  | { action: "handle"; text: string; files: SlackFile[] }
  | { action: "skip"; reason: string };

/** Slack writes a mention as `<@U123>`, or `<@U123|name>` in some payloads. */
function mentionPattern(userId: string): RegExp {
  return new RegExp(`<@${userId}(?:\\|[^>]*)?>`, "g");
}

/**
 * Decide whether a `message` event is one the agent should answer, and with what
 * text. Only the bot's own mention comes out of the text: anyone else named in
 * the message is part of what was said.
 *
 * `codeChannel` is the caller's word that the channel is a Slack Code channel
 * (see `isCodeChannelInfo`); only then is a `channel` or `group` message answered.
 *
 * `selfTraffic` is the caller's word that this message is the harness's own —
 * `selfTrafficReason` in ./self-posts, which recognizes what `bot_id` cannot.
 * It is checked before anything else: a message the harness produced is not a
 * turn however well-formed it looks, and it arrives looking exactly like one.
 */
export function decideDirectMessage(
  event: SlackMessageEvent,
  botUserId: string,
  opts: { codeChannel?: boolean; selfTraffic?: string | null } = {},
): DirectMessageDecision {
  const skip = (reason: string): DirectMessageDecision => ({ action: "skip", reason });

  if (opts.selfTraffic) return skip(`our own traffic: ${opts.selfTraffic}`);

  const type = event.channel_type;
  const isDm = type === "im" || type === "mpim";
  const isCodeChannel = !!opts.codeChannel && (type === "channel" || type === "group");
  if (!isDm && !isCodeChannel) return skip(`channel_type=${type}`);
  if (event.bot_id || event.user === botUserId) return skip("from a bot");
  if (!event.user) return skip("no sender");
  if (event.subtype && !PERSON_SUBTYPES.has(event.subtype)) {
    return skip(`subtype=${event.subtype}`);
  }

  const raw = event.text ?? "";
  const pattern = mentionPattern(botUserId);
  if (type === "mpim" && raw.search(pattern) === -1) return skip("group DM without a mention");

  // A forward carries its content in `attachments`, not `text` — often with no
  // words typed at all — so it is folded into the text the agent is given.
  const text = messageText(raw.replace(pattern, ""), event.attachments);
  const files = [...(event.files ?? []), ...attachmentFiles(event.attachments)];
  // A file dropped in with no words is a real message, same as in a channel.
  if (!text && files.length === 0) return skip("empty text");
  return { action: "handle", text, files };
}

/** A code channel's conversation key: the channel, with no thread. */
export function codeChannelExternalId(channel: string): string {
  return `slack:${channel}`;
}

/**
 * Where a message's conversation lives and how it's answered. A thread outside
 * a code channel is its own conversation, answered in that thread. Inside one,
 * the channel is the conversation; the answer goes top-level unless the person
 * replied in a thread, in which case it goes back to that thread.
 *
 * `conversationThreadTs` is undefined for a code channel: attachments are kept
 * per channel there, like the conversation.
 */
export function codeChannelRoute(
  channel: string,
  ts: string,
  threadTs: string | undefined,
  codeChannel: boolean,
): { externalId: string; conversationThreadTs: string | undefined; replyThreadTs: string | undefined } {
  if (codeChannel) {
    return {
      externalId: codeChannelExternalId(channel),
      conversationThreadTs: undefined,
      replyThreadTs: threadTs,
    };
  }
  const conversationThreadTs = threadTs ?? ts;
  return {
    externalId: `slack:${channel}:${conversationThreadTs}`,
    conversationThreadTs,
    replyThreadTs: conversationThreadTs,
  };
}

/** How much of a thread's parent message is quoted to the agent. */
const THREAD_PARENT_QUOTE_LIMIT = 280;

/**
 * The line that tells the agent a code-channel message was a thread reply, and
 * to what. The channel is one conversation, so a thread reply reaches the agent
 * as the next turn like any other; without this, "also cover that case" written
 * under a message from three turns ago arrives with nothing saying which
 * message it answers.
 *
 * `parent` is undefined when the parent couldn't be fetched: the agent is still
 * told the message was threaded, which is better than nothing.
 */
export function threadContextLine(parent: { text: string; fromAgent: boolean } | undefined): string {
  if (!parent) return "[In a thread, replying to an earlier message that couldn't be retrieved]";
  const flat = parent.text.replace(/\s+/g, " ").trim();
  const quote =
    flat.length > THREAD_PARENT_QUOTE_LIMIT ? `${flat.slice(0, THREAD_PARENT_QUOTE_LIMIT).trimEnd()}…` : flat;
  const whose = parent.fromAgent ? "your earlier message" : "an earlier message from someone else";
  return quote ? `[In a thread, replying to ${whose}: "${quote}"]` : `[In a thread, replying to ${whose}]`;
}

/** The part of a `conversations.info` channel this module reads. */
export interface ChannelInfo {
  properties?: { record_channel?: { record_type?: string } };
}

/**
 * Whether `conversations.info` describes a Slack Code channel. Slack's marker is
 * `properties.record_channel.record_type === "agent_channel"`, which is set when
 * the channel is created and appears on no other kind. `properties.code_channel`
 * is not a test: a new code channel has it as `{}`.
 */
export function isCodeChannelInfo(channel: ChannelInfo | undefined): boolean {
  return channel?.properties?.record_channel?.record_type === "agent_channel";
}

/**
 * First-claim-wins over `channel:ts`, so one message can't start two runs. Slack
 * doesn't document whether a mention in a group DM also fires `app_mention`, and
 * that event doesn't say what kind of conversation it came from, so both
 * listeners claim the message and whichever arrives second stands down.
 *
 * Holds only the last `limit` claims: the two events arrive moments apart.
 */
export function createMessageClaims(limit = 500): (channel: string, ts: string) => boolean {
  const claimed = new Set<string>();
  return (channel, ts) => {
    const key = `${channel}:${ts}`;
    if (claimed.has(key)) return false;
    claimed.add(key);
    if (claimed.size > limit) {
      const [oldest] = claimed;
      claimed.delete(oldest);
    }
    return true;
  };
}
