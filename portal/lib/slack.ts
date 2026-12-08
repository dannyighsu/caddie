/**
 * Slack Client
 *
 * Web API for sending messages + Socket Mode for receiving events.
 * Socket Mode connects outbound to Slack (no public URL needed).
 *
 * The bot token (sending) and app-level token (Socket Mode) are in Settings →
 * Slack (./slack-settings), read on use so a change needs no restart.
 */

import { WebClient, type KnownBlock } from "@slack/web-api";
import { SocketModeClient } from "@slack/socket-mode";
import type { ResolvedIdentity, UserId } from "./identity";
import {
  createConversation,
  getConversationByExternalId,
  appendMessages,
  type Message,
} from "./db";
import type { ThreadContext } from "./thread-context";
import type { SlackBlock } from "./slack-blocks";
import { toMrkdwn } from "./slack-mrkdwn";
import {
  collectChannels,
  type ConversationsListPage,
  type ListChannelsOptions,
  type SlackChannelSummary,
} from "./slack-channels";
import { teamLookup, teamMember } from "@caddie/harness";
import { teamRoster } from "./team";
import type { SlackFile } from "./slack-files";
import {
  createMessageClaims,
  decideDirectMessage,
  isCodeChannelInfo,
  type ChannelInfo,
  type SlackMessageEvent,
} from "./slack-inbound";
import { recordSelfPost, selfTrafficReason } from "./self-posts";
import type { SlackInteractionPayload } from "./slack-interactions";
import {
  attachmentFiles,
  messageText,
  type SlackAttachment,
} from "./slack-forwards";
import { readIntegration } from "./integration-store";
import { SLACK } from "./slack-settings";


// --- Web API (sending) ---

/** The client for the current bot token, rebuilt when Settings changes it. */
let webClient: { token: string; client: WebClient } | null = null;

async function getWebClient(): Promise<WebClient> {
  const settings = await readIntegration(SLACK);
  if (!settings) throw new Error("Slack is not configured (Settings → Slack)");
  if (webClient?.token !== settings.botToken) {
    webClient = { token: settings.botToken, client: new WebClient(settings.botToken) };
    botUserId = null;
  }
  return webClient.client;
}

/**
 * Post a message to a channel. With `blocks`, `text` becomes the notification /
 * fallback text Slack shows where blocks can't render (push notifications,
 * notification previews, older clients) — which is what Slack's API expects.
 *
 * Text is translated from Markdown to `mrkdwn` on the way out. Every sender
 * here writes Markdown — agents because that is what a model writes, the
 * portal because the same strings are shown in the UI and mailed — and Slack
 * renders Markdown as its own source. See ./slack-mrkdwn, which leaves
 * hand-written `mrkdwn` alone, so this is the one place that has to know.
 *
 * Every post is recorded as a self-post (./self-posts) before it is returned.
 * This is the one place every harness post passes through, which is why the
 * ingest guard is keyed off here rather than off each caller: a code channel
 * has no @mention to filter on, so a post the harness makes into one comes
 * straight back as a turn unless something remembers making it — and a post
 * site added later is covered without anyone remembering to.
 */
export async function sendMessage(
  channel: string,
  text: string,
  options?: { blocks?: SlackBlock[] }
): Promise<string | undefined> {
  const result = await (await getWebClient()).chat.postMessage({
    channel,
    text: toMrkdwn(text),
    ...(options?.blocks && { blocks: options.blocks as unknown as KnownBlock[] }),
  });
  recordSelfPost(channel, result.ts);
  return result.ts;
}

/** Reply in a thread. Returns the post's timestamp, as `sendMessage` does. */
export async function replyInThread(
  channel: string,
  threadTs: string,
  text: string,
  options?: { blocks?: SlackBlock[] }
): Promise<string | undefined> {
  const result = await (await getWebClient()).chat.postMessage({
    channel,
    text: toMrkdwn(text),
    thread_ts: threadTs,
    ...(options?.blocks && { blocks: options.blocks as unknown as KnownBlock[] }),
  });
  recordSelfPost(channel, result.ts);
  return result.ts;
}

/** The scope `reactions.add` needs; Slack usually reports it on failure. */
const REACTION_SCOPE = "reactions:write";

/**
 * Add an emoji reaction to a message.
 *
 * `name` is a Slack emoji name without colons ("white_check_mark"). Slack
 * rejects an unknown name (`invalid_name`) and an already-added one
 * (`already_reacted`); the latter is the same outcome the caller wanted, so it
 * is swallowed rather than reported as a failure.
 *
 * Needs `reactions:write` on the bot token. Without it Slack answers
 * `missing_scope`, which is rethrown naming the scope Slack asked for — or
 * this one, if it named none — because the raw error says neither what is
 * missing nor where to add it (portal/slack-app-manifest.yml).
 */
export async function addReaction(
  channel: string,
  timestamp: string,
  name: string,
): Promise<void> {
  try {
    await (await getWebClient()).reactions.add({ channel, timestamp, name });
  } catch (err) {
    const data = slackError(err);
    if (data?.error === "already_reacted") return;
    if (data?.error === "missing_scope") {
      throw new Error(
        `Slack bot token lacks the ${data.needed ?? REACTION_SCOPE} scope. ` +
          `Add it under OAuth & Permissions in the Slack app settings and reinstall the app.`,
      );
    }
    throw err;
  }
}

/** Rewrite a message the bot posted. */
export async function updateMessage(
  channel: string,
  ts: string,
  text: string,
  blocks: SlackBlock[],
): Promise<void> {
  await (await getWebClient()).chat.update({
    channel,
    ts,
    text: toMrkdwn(text),
    blocks: blocks as unknown as KnownBlock[],
  });
}

/** The scope `files.getUploadURLExternal` needs; Slack reports it on failure. */
const FILE_UPLOAD_SCOPE = "files:write";

/**
 * Upload a file into a channel (or thread), with `text` as the message that
 * introduces it. Returns the ts of the message the file was shared in, when
 * Slack reports one — the share is finalized asynchronously, so it can be
 * missing even on success.
 *
 * Unlike a text post, sharing a file needs channel membership even with
 * `chat:write.public`. So on `not_in_channel` the bot joins (public channels
 * only, via `channels:join`) and retries once; a private channel still needs
 * an invite.
 *
 * Needs `files:write` on the bot token. Without it Slack answers
 * `missing_scope`, which is rethrown with the fix spelled out, because the raw
 * error names neither the scope nor where to add it.
 */
export async function uploadFile(
  channel: string,
  file: { filename: string; data: Buffer; title?: string },
  text: string,
  threadTs?: string,
): Promise<string | undefined> {
  const client = await getWebClient();
  const upload = {
    channel_id: channel,
    file: file.data,
    filename: file.filename,
    title: file.title ?? file.filename,
    initial_comment: toMrkdwn(text),
  };
  const send = () =>
    client.filesUploadV2(threadTs ? { ...upload, thread_ts: threadTs } : upload);

  let result;
  try {
    try {
      result = await send();
    } catch (err) {
      if (slackError(err)?.error !== "not_in_channel") throw err;
      await client.conversations.join({ channel });
      console.log(`[Slack] Joined ${channel} to share ${file.filename}`);
      result = await send();
    }
  } catch (err) {
    const data = slackError(err);
    if (data?.error === "missing_scope") {
      throw new Error(
        `Slack bot token lacks the ${data.needed ?? FILE_UPLOAD_SCOPE} scope. ` +
          `Add it under OAuth & Permissions in the Slack app settings and reinstall the app.`,
      );
    }
    if (data?.error === "method_not_supported_for_channel_type" || data?.error === "channel_not_found") {
      throw new Error(
        `Can't share a file in ${channel}: the bot isn't in it and can't join it on its own ` +
          `(a private channel needs someone to invite the bot).`,
      );
    }
    throw err;
  }

  // The SDK types only `public` shares; private channels come back under `private`.
  type Share = { ts?: string; thread_ts?: string };
  const shared = result.files?.[0]?.files?.[0]?.shares as
    | { public?: Record<string, Share[]>; private?: Record<string, Share[]> }
    | undefined;
  const share = shared?.public?.[channel]?.[0] ?? shared?.private?.[channel]?.[0];
  return threadTs ?? share?.thread_ts ?? share?.ts;
}

/** The `data` a Slack Web API error carries, if it is one. */
function slackError(err: unknown): { error?: string; needed?: string } | undefined {
  return (err as { data?: { error?: string; needed?: string } }).data;
}

export async function isSlackConfigured(): Promise<boolean> {
  return !!(await readIntegration(SLACK));
}

// --- Slack Code channels ---
//
// A code channel is a channel Slack creates for one piece of agent work: from
// its "New code channel" button, a prompt to the agent in a DM, or a workflow.
// Slack invites the bot and sends an `app_mention`; after that, every message
// in the channel is for the agent (`message.session`). The `agents.*` methods
// aren't in the Web API client's typed surface, so they go through `apiCall`.
// Docs: https://docs.slack.dev/ai/slack-code/

/** Whether a channel is a code channel never changes, so answers are kept. */
const codeChannelCache = new Map<string, boolean>();
const CODE_CHANNEL_CACHE_LIMIT = 1000;

/**
 * Whether `channel` is a Slack Code channel, from `conversations.info`. A DM
 * never is, and is answered without a lookup. A failed lookup answers false and
 * isn't cached: the message is then handled as it would have been before code
 * channels existed, and the next one asks again.
 */
export async function isCodeChannel(channel: string): Promise<boolean> {
  if (channel.startsWith("D")) return false;
  const known = codeChannelCache.get(channel);
  if (known !== undefined) return known;
  try {
    const info = await (await getWebClient()).conversations.info({ channel });
    const answer = isCodeChannelInfo(info.channel as ChannelInfo | undefined);
    codeChannelCache.set(channel, answer);
    if (codeChannelCache.size > CODE_CHANNEL_CACHE_LIMIT) {
      const [oldest] = codeChannelCache.keys();
      codeChannelCache.delete(oldest);
    }
    return answer;
  } catch (err) {
    console.warn(
      `[Slack] conversations.info failed for ${channel}; treating it as a regular channel:`,
      err,
    );
    return false;
  }
}

/**
 * What Slack shows for the agent's session in a code channel: `processing` is
 * its "Working…" state, `active` is ready for the next prompt, `suspended` is
 * waiting on the person, and `closed` is done (which does not archive).
 */
export type CodeChannelStatus = "processing" | "active" | "suspended" | "closed";

/**
 * Set the session status of a code channel. `thread_ts` is deliberately absent:
 * in a code channel the session is the channel, and Slack rejects one.
 *
 * Best-effort: a status that didn't update is a stale indicator, never a reason
 * to drop the person's message or the agent's answer, so failures are logged.
 */
export async function setCodeChannelStatus(
  channel: string,
  status: CodeChannelStatus,
): Promise<void> {
  try {
    const result = await (await getWebClient()).apiCall("agents.sessions.setStatus", {
      channel_id: channel,
      status,
    });
    const warnings = (result.response_metadata as { warnings?: string[] } | undefined)?.warnings;
    if (warnings?.length) {
      console.warn(`[Slack] setStatus ${status} in ${channel}: ${warnings.join(", ")}`);
    }
  } catch (err) {
    console.error(`[Slack] Failed to set code channel ${channel} to ${status}:`, err);
  }
}

/**
 * Create a code channel, with this app as its agent.
 *
 * Slack invites the calling bot and attributes it as the channel's agent as
 * part of creation, so there is nothing to do afterwards to make the channel
 * ours. Two arguments carry most of the value:
 *
 * - `sessionId` is an idempotency key. A second create with the same one
 *   returns the channel that already exists, which is how one ticket stays one
 *   channel across retries and across runs — and, for unticketed work, how a
 *   retry of one open stays one channel while two separate opens get two (the
 *   key is chosen in ./session-entry).
 * - `origin` links the channel back to the message that asked for it. Slack
 *   then invites that message's author automatically — the only way a person
 *   gets into the channel without a separate `conversations.invite` — and an
 *   origin link is also what lets the eventual archive post its summary back on
 *   that message.
 *
 * Returns the refusal rather than throwing: a session that can't have a channel
 * opens in a thread instead (see ./sessions), so the caller needs the reason,
 * not an exception.
 */
export async function createCodeChannel(input: {
  name: string;
  sessionId?: string;
  isPrivate?: boolean;
  origin?: { channel: string; messageTs: string };
}): Promise<{ ok: true; channelId: string } | { ok: false; code?: string; needed?: string }> {
  try {
    const result = await (await getWebClient()).apiCall("agents.conversations.create", {
      name: input.name,
      ...(input.sessionId && { session_id: input.sessionId }),
      ...(input.isPrivate !== undefined && { is_private: input.isPrivate }),
      ...(input.origin && {
        origin_channel_id: input.origin.channel,
        origin_message_ts: input.origin.messageTs,
      }),
    });
    const channelId = (result as { channel_id?: string }).channel_id;
    if (!channelId) {
      console.error("[Slack] agents.conversations.create returned no channel_id:", result);
      return { ok: false, code: "channel_creation_failed" };
    }
    // The inbound path asks `conversations.info` whether a channel is a code
    // channel. We know, and a channel's kind never changes, so seed the answer
    // and the first message in it skips the lookup.
    codeChannelCache.set(channelId, true);
    return { ok: true, channelId };
  } catch (err) {
    const data = slackError(err);
    console.error(`[Slack] Could not create code channel "${input.name}":`, data?.error ?? err);
    return { ok: false, code: data?.error, needed: data?.needed };
  }
}

/** Codes meaning the origin link was the problem, so a retry without it is worth trying. */
const ORIGIN_REFUSALS = new Set([
  "invalid_origin_link",
  "origin_channel_externally_shared",
  "origin_channel_is_file_channel",
  "origin_message_not_found",
  "origin_channel_not_found",
]);

export function isOriginRefusal(code: string | undefined): boolean {
  return !!code && ORIGIN_REFUSALS.has(code);
}

/**
 * Invite people to a channel. `already_in_channel` is success: the point is
 * that they can see it, not that this call is what put them there (Slack
 * auto-invites the origin message's author, so that is a normal outcome).
 *
 * Needs `channels:manage` / `groups:write` — a scope an install from before
 * code channels won't have until the app is reinstalled.
 */
export async function inviteToChannel(
  channel: string,
  users: string[],
): Promise<{ ok: boolean; code?: string; needed?: string }> {
  if (users.length === 0) return { ok: true };
  try {
    await (await getWebClient()).conversations.invite({ channel, users: users.join(","), force: true });
    return { ok: true };
  } catch (err) {
    const data = slackError(err);
    if (data?.error === "already_in_channel") return { ok: true };
    console.warn(`[Slack] Could not invite ${users.join(",")} to ${channel}:`, data?.error ?? err);
    return { ok: false, code: data?.error, needed: data?.needed };
  }
}

/**
 * Archive a finished code channel. Slack never archives one itself, so without
 * this they accumulate for as long as the install runs.
 *
 * `summaryMessageTs` is shared back as a reply on the channel's origin message,
 * which is the closing report where the work was asked for — and it only works
 * when the channel has an origin link, so a channel opened without one archives
 * silently instead. Already archived is success.
 */
export async function archiveCodeChannel(
  channel: string,
  summaryMessageTs?: string,
): Promise<{ ok: boolean; code?: string }> {
  try {
    await (await getWebClient()).apiCall("agents.conversations.archive", {
      channel_id: channel,
      ...(summaryMessageTs && { summary_message_ts: summaryMessageTs }),
    });
    return { ok: true };
  } catch (err) {
    const data = slackError(err);
    if (data?.error === "already_archived") return { ok: true };
    // A summary that can't be shared back is not a reason to leave the channel
    // open: retry the archive without it.
    if ((data?.error === "no_origin_link" || data?.error === "summary_message_not_found") && summaryMessageTs) {
      return archiveCodeChannel(channel);
    }
    console.error(`[Slack] Could not archive code channel ${channel}:`, data?.error ?? err);
    return { ok: false, code: data?.error };
  }
}

/**
 * One message by its `ts`, or undefined when it can't be read. Used to quote a
 * thread's parent to the agent, so it's best-effort: a failure is logged and
 * the message is handled without the quote.
 */
export async function fetchMessage(
  channel: string,
  ts: string,
): Promise<{ text: string; user?: string } | undefined> {
  try {
    const result = await (await getWebClient()).conversations.history({ channel, latest: ts, inclusive: true, limit: 1 });
    const message = result.messages?.[0];
    if (!message || message.ts !== ts) return undefined;
    return { text: message.text ?? "", user: message.user };
  } catch (err) {
    console.warn(`[Slack] Could not fetch message ${ts} in ${channel}:`, slackError(err)?.error ?? err);
    return undefined;
  }
}

/**
 * A channel's current name, whether it is archived, and whether it is a code
 * channel — one `conversations.info` for the three things a sweep needs.
 *
 * Deliberately not routed through `isCodeChannel`'s cache: that cache answers a
 * question whose answer never changes, and `is_archived` is the opposite kind of
 * fact. A sweep that read a cached "not archived" would offer to close a channel
 * somebody already closed.
 *
 * Best-effort, like `fetchMessage`: undefined when the channel can't be read,
 * which the caller reports as a session whose Slack side is unknown rather than
 * as a session that doesn't exist.
 */
export async function channelState(
  channel: string,
): Promise<{ name?: string; isArchived: boolean; isCodeChannel: boolean } | undefined> {
  try {
    const info = await (await getWebClient()).conversations.info({ channel });
    const raw = info.channel as (ChannelInfo & { name?: string; is_archived?: boolean }) | undefined;
    return {
      ...(raw?.name && { name: raw.name }),
      isArchived: !!raw?.is_archived,
      isCodeChannel: isCodeChannelInfo(raw),
    };
  } catch (err) {
    console.warn(`[Slack] conversations.info failed for ${channel}:`, slackError(err)?.error ?? err);
    return undefined;
  }
}

/** A team member's Slack id, for inviting them to a channel opened on their behalf. */
export function slackIdForMember(userId: UserId): string | undefined {
  return teamMember(teamRoster(), userId)?.slackId;
}

// --- Channel discovery ---

/** Public channels plus the private ones the bot has been invited to. */
const DEFAULT_CHANNEL_TYPES = "public_channel,private_channel";

/** Slack's own per-page maximum for `conversations.list`. */
const PAGE_SIZE = 200;

/**
 * List the workspace's channels, following the `conversations.list` cursor to
 * the end rather than returning only the first page.
 *
 * Needs `channels:read` on the bot token for public channels and `groups:read`
 * for the private ones it belongs to; without a scope Slack omits that class of
 * channel rather than erroring, so a missing scope shows up as a short list.
 */
export async function listChannels(
  options: ListChannelsOptions & { types?: string } = {},
): Promise<{ channels: SlackChannelSummary[]; truncated: boolean }> {
  const client = await getWebClient();
  const types = options.types?.trim() || DEFAULT_CHANNEL_TYPES;

  return collectChannels(async (cursor) => {
    const page = await client.conversations.list({
      types,
      limit: PAGE_SIZE,
      exclude_archived: !options.includeArchived,
      ...(cursor && { cursor }),
    });
    return page as ConversationsListPage;
  }, options);
}

export type { SlackChannelSummary } from "./slack-channels";

/**
 * Register (or append to) the local conversation for an outbound Slack message,
 * keyed by the message's thread root, so a reply in that thread matches an
 * existing conversation. The reply handler then starts with history (the posted
 * message as an assistant turn) and — when the post came from one of the agent's own
 * tasks — the source-task facts (`thread_context`) it needs to act on the reply
 * (e.g. stop a recurring job). This is the Slack counterpart to email's
 * outbound-thread recording; without it a reply lands in a blank session with no
 * idea what thread it came from.
 *
 * `threadTs` is the thread root: the message's own `ts` for a new top-level post,
 * or the parent `thread_ts` when posting into an existing thread. Idempotent per
 * thread — subsequent posts append rather than duplicate the conversation.
 *
 * Best-effort by contract: a record failure is logged and swallowed so it can
 * never fail the send that already succeeded. Callers invoke it only after a
 * successful post.
 */
export async function recordOutboundSlackThread(
  channel: string,
  threadTs: string,
  body: string,
  threadContext?: ThreadContext,
): Promise<void> {
  try {
    const externalId = `slack:${channel}:${threadTs}`;
    const existing = await getConversationByExternalId(externalId);
    const conversationId = existing
      ? existing.id
      : (
          await createConversation(
            body.slice(0, 80),
            externalId,
            undefined,
            threadContext,
          )
        ).id;

    const message: Message = {
      role: "assistant",
      content: body,
      timestamp: new Date().toISOString(),
    };
    await appendMessages(conversationId, [message]);
  } catch (err) {
    console.error(
      `[Slack] Posted to ${channel} (thread ${threadTs}) but failed to record local conversation:`,
      err,
    );
  }
}

// --- Socket Mode (receiving) ---

export type SlackMessageHandler = (event: {
  text: string;
  channel: string;
  ts: string;
  threadTs?: string;
  user: string;
  /** Files uploaded with the message; downloaded by the handler. */
  files?: SlackFile[];
  /** The message is in a Slack Code channel, where the channel is the conversation. */
  codeChannel?: boolean;
}) => Promise<void>;

export type SlackInteractionHandler = (payload: SlackInteractionPayload) => Promise<void>;

/** The person pressed stop on the agent's work in a code channel. */
export type SlackSessionStoppedHandler = (event: { channel: string; user?: string }) => Promise<void>;

let botUserId: string | null = null;

/** The bot's own Slack user id, looked up once. A failed lookup is retried on the next event. */
export async function getBotUserId(): Promise<string> {
  if (!botUserId) {
    const { user_id } = await (await getWebClient()).auth.test();
    if (!user_id) throw new Error("Slack auth.test returned no user_id");
    botUserId = user_id;
  }
  return botUserId;
}

interface SocketHandlers {
  onMessage: SlackMessageHandler;
  onInteraction: SlackInteractionHandler;
  onSessionStopped: SlackSessionStoppedHandler;
}

/**
 * The socket and the handlers it was started with. On globalThis because
 * instrumentation starts it and a settings route reloads it, and Next bundles
 * those separately: a module-level variable would be two variables.
 */
interface SocketState {
  handlers?: SocketHandlers;
  client?: SocketModeClient;
  /** Serializes connects and reloads. */
  queue: Promise<void>;
}

const SOCKET_STATE = Symbol.for("caddie.slack.socket");

function socketState(): SocketState {
  const g = globalThis as { [SOCKET_STATE]?: SocketState };
  return (g[SOCKET_STATE] ??= { queue: Promise.resolve() });
}

function enqueue(state: SocketState, step: () => Promise<void>): Promise<void> {
  state.queue = state.queue.then(step).catch((err) => console.error("[Slack] Socket Mode:", err));
  return state.queue;
}

/**
 * Start the Socket Mode client to receive Slack events.
 * Safe to call multiple times — only starts once.
 */
export function startSocketMode(
  onMessage: SlackMessageHandler,
  onInteraction: SlackInteractionHandler,
  onSessionStopped: SlackSessionStoppedHandler,
): Promise<void> {
  const state = socketState();
  if (state.handlers) return state.queue;
  state.handlers = { onMessage, onInteraction, onSessionStopped };
  return enqueue(state, () => connectSocket(state));
}

/**
 * Reconnect with the tokens now in Settings → Slack, or disconnect when they
 * were removed. A no-op in a process that never started Socket Mode.
 */
export function reloadSocketMode(): Promise<void> {
  const state = socketState();
  if (!state.handlers) return Promise.resolve();
  return enqueue(state, async () => {
    const old = state.client;
    state.client = undefined;
    if (old) {
      old.removeAllListeners();
      await old.disconnect().catch(() => {});
    }
    await connectSocket(state);
  });
}

async function connectSocket(state: SocketState): Promise<void> {
  const settings = await readIntegration(SLACK);
  if (!settings) {
    console.warn("[Slack] Not configured in Settings → Slack, Socket Mode disabled");
    return;
  }
  const { onMessage, onInteraction, onSessionStopped } = state.handlers!;
  const socketClient = new SocketModeClient({ appToken: settings.appToken });
  state.client = socketClient;

  const claimMessage = createMessageClaims();

  // Channels require an @mention. DMs come in below, as `message` events.
  socketClient.on("app_mention", async ({ event, ack }) => {
    await ack();

    if (event.bot_id) {
      console.log(
        `[Slack Socket] Skipping mention: from bot (bot_id=${event.bot_id}) channel=${event.channel}`,
      );
      return;
    }

    // Our own traffic, which `bot_id` does not always mark — see ./self-posts.
    const ownMention = selfTrafficReason({
      channel: event.channel as string | undefined,
      ts: event.ts as string | undefined,
      text: event.text as string | undefined,
    });
    if (ownMention) {
      console.log(
        `[Slack Socket] Skipping mention: ${ownMention} channel=${event.channel} ts=${event.ts}`,
      );
      return;
    }

    const attachments = event.attachments as SlackAttachment[] | undefined;
    // A forward puts its content in `attachments` rather than `text`, so it is
    // folded in here too — @mentioning the bot on a forward is the channel
    // equivalent of forwarding into the DM. See ./slack-forwards.
    const text = messageText(
      (event.text as string ?? "").replace(/<@[A-Z0-9]+>/g, ""),
      attachments,
    );
    const files = [
      ...((event.files as SlackFile[] | undefined) ?? []),
      ...attachmentFiles(attachments),
    ];
    // A file dropped in with a bare @mention ("@buri" + a screenshot) is a real
    // message, so files alone are enough to dispatch on.
    if (!text && files.length === 0) {
      console.log(
        `[Slack Socket] Skipping mention: empty text after stripping mention user=${event.user} channel=${event.channel}`,
      );
      return;
    }

    if (!claimMessage(event.channel as string, event.ts as string)) return;

    try {
      const codeChannel = await isCodeChannel(event.channel as string);
      await onMessage({
        text,
        channel: event.channel as string,
        ts: event.ts as string,
        threadTs: event.thread_ts as string | undefined,
        user: event.user as string,
        ...(files.length > 0 && { files }),
        ...(codeChannel && { codeChannel }),
      });
    } catch (err) {
      console.error("[Slack Socket] Mention handler error:", err);
    }
  });

  // 1:1 DMs, group DMs that mention the bot, and everything said in a code
  // channel (`message.session`). See ./slack-inbound.
  socketClient.on("message", async ({ event, ack }) => {
    await ack();

    const message = event as SlackMessageEvent;
    try {
      // Only a channel-type message can be in a code channel, so only those
      // cost a lookup. `message.session` is the one channel-message event the
      // app subscribes to, but the lookup decides, not that assumption.
      const inChannel = message.channel_type === "channel" || message.channel_type === "group";
      const codeChannel =
        inChannel && !!message.channel && (await isCodeChannel(message.channel));
      const decision = decideDirectMessage(message, await getBotUserId(), {
        codeChannel,
        selfTraffic: selfTrafficReason(message),
      });
      if (decision.action === "skip") {
        console.log(
          `[Slack Socket] Skipping message: ${decision.reason} user=${message.user} channel=${message.channel}`,
        );
        return;
      }

      if (!claimMessage(message.channel as string, message.ts as string)) return;

      await onMessage({
        text: decision.text,
        channel: message.channel as string,
        ts: message.ts as string,
        threadTs: message.thread_ts,
        user: message.user as string,
        ...(decision.files.length > 0 && { files: decision.files }),
        ...(codeChannel && { codeChannel }),
      });
    } catch (err) {
      console.error("[Slack Socket] Message handler error:", err);
    }
  });

  // The stop button in a code channel. Slack does not move the session off
  // `processing` itself; the handler has to.
  socketClient.on("agent_session_stopped", async ({ event, ack }) => {
    await ack();

    const channel = event.channel as string | undefined;
    if (!channel) return;
    try {
      await onSessionStopped({ channel, user: event.user as string | undefined });
    } catch (err) {
      console.error("[Slack Socket] Session-stopped handler error:", err);
    }
  });

  // Block Kit clicks. With Socket Mode on, Slack sends these here and never to
  // the app's Request URL. Handled unawaited: a form response runs the agent.
  socketClient.on("interactive", async ({ body, ack }) => {
    await ack();

    onInteraction(body as SlackInteractionPayload).catch((err) => {
      console.error("[Slack Socket] Interaction handler error:", err);
    });
  });

  socketClient.on("connected", () => {
    console.log("[Slack] Socket Mode connected");
  });

  socketClient.on("disconnected", () => {
    console.warn("[Slack] Socket Mode disconnected, will reconnect...");
  });

  // Not awaited: start() can sit retrying a connection, and a reload queued
  // behind it must still run.
  socketClient.start().catch((err) => {
    console.error("[Slack] Socket Mode failed to start:", err);
  });
}

// --- Identity resolution ---

/** Slack user id -> team member id, from the roster. */
function teamSlackMap(): Map<string, UserId> {
  return teamLookup(teamRoster(), "slackId");
}

/**
 * Resolve a Slack `event.user` ID against the team roster.
 * Socket Mode events are not per-event signed, but the connection is
 * token-authenticated and `event.bot_id` is filtered upstream, so `user`
 * is treated as a verified ID.
 */
export function resolveSlackIdentity(user: string): ResolvedIdentity {
  const userId = teamSlackMap().get(String(user).toLowerCase());
  if (userId) {
    return { kind: "authenticated", userId, channel: "slack", rawSender: user };
  }
  return { kind: "guest", channel: "slack", rawSender: user };
}
