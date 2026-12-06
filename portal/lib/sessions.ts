/**
 * Opening a session as its own conversation — the side effects.
 *
 * `openSlackSession` posts a seed message, registers the thread as a
 * conversation **on the session's profile before anyone replies**, and kicks off
 * the first turn in the background. The registration is what makes the rest
 * work: every later message in that thread is found as an existing conversation,
 * keeps the profile it was created with (./messaging), lands in that
 * conversation's own container lane, and comes back by relay.
 *
 * The rules live in ./session-entry, which is pure and tested. This file is the
 * part that talks to Slack, the database and the launcher.
 */

import { sendMessage, replyInThread, isSlackConfigured, getBotUserId } from "./slack";
import { createConversation, getConversationByExternalId, appendMessages, getSetting } from "./db";
import { getAgentConfig } from "./harness";
import { handleInboundMessage } from "./messaging";
import { portalIdentity, type UserId } from "./identity";
import {
  resolveSessionProfile,
  sessionExternalId,
  sessionTitle,
  requiresMention,
  seedPost,
} from "./session-entry";

export interface OpenSlackSessionInput {
  /** What the session is for. Becomes the seed post and the first turn's prompt. */
  task: string;
  /** The profile the thread is pinned to, e.g. `coding`. Must be declared in agent.json. */
  profile?: string;
  /** Where to open it. Defaults to the configured default channel. */
  channel?: string;
  /** Conversation title; defaults to a summary of the task. */
  title?: string;
  /** The team member the session's runs are attributed to. */
  portalOwner: UserId;
}

export type OpenSlackSessionResult =
  | {
      success: true;
      conversationId: string;
      channel: string;
      threadTs: string;
      externalId: string;
      profile: string;
      executor: string;
      requiresMention: boolean;
    }
  | { success: false; error: string };

/**
 * Open a session in its own Slack thread.
 *
 * Deliberately **does not wait for the first turn.** A coding turn can run for
 * many minutes while a container cold-starts, clones and works; the caller is
 * usually an agent run answering someone in another thread, and blocking it on
 * that would hold a run open for the whole turn and time out long before the
 * answer. So the seed post is the acknowledgement, and the turn's own result is
 * relayed into the thread when it finishes (the portal posts the run's final
 * text — see ./messaging).
 */
export async function openSlackSession(
  input: OpenSlackSessionInput
): Promise<OpenSlackSessionResult> {
  if (!isSlackConfigured()) {
    return { success: false, error: "SLACK_BOT_TOKEN not configured" };
  }
  if (!input.task?.trim()) {
    return { success: false, error: "A task is required: it is the session's first turn." };
  }

  const agent = await getAgentConfig();
  const check = resolveSessionProfile(agent, input.profile);
  if (!check.ok) return { success: false, error: check.error };

  let channel = input.channel;
  if (!channel) {
    const defaultChannel = await getSetting<{ channelId: string }>("default_slack_channel");
    channel = defaultChannel?.channelId;
  }
  if (!channel) {
    return { success: false, error: "No Slack channel given and no default configured" };
  }

  const mustMention = requiresMention(channel);
  let mention: string | undefined;
  if (mustMention) {
    try {
      mention = `<@${await getBotUserId()}>`;
    } catch {
      // The post is still useful without the rendered handle.
    }
  }

  const body = seedPost({
    task: input.task,
    profile: check.profile,
    requiresMention: mustMention,
    mention,
  });

  const threadTs = await sendMessage(channel, body);
  if (!threadTs) {
    return { success: false, error: "Slack accepted the post but returned no timestamp" };
  }

  // Register the thread *before* the first turn runs, so the conversation
  // already carries the profile. A reply that arrives while the first turn is
  // still going finds it too, and is refused by the lane rather than starting a
  // second run in the same container.
  const externalId = sessionExternalId(channel, threadTs);
  const existing = await getConversationByExternalId(externalId);
  const conversation =
    existing ?? (await createConversation(sessionTitle(input.task, input.title), externalId, check.profile));

  await appendMessages(conversation.id, [
    { role: "assistant", content: body, timestamp: new Date().toISOString() },
  ]);

  // The first turn, in the background. Errors are reported into the thread
  // rather than thrown at a caller that is no longer waiting.
  void handleInboundMessage({
    text: input.task,
    externalId,
    traceName: "slack-session-open",
    identity: portalIdentity(input.portalOwner),
    traceMetadata: { channel, profile: check.profile },
    context: { originChannel: "slack" },
    // A cloud conversation relays: the run's final text is the reply. Set
    // explicitly because the pin that would force it is only written once the
    // first run has landed somewhere — and this is that run.
    deliveryMode: "auto",
    // The seed post above already said "working on it"; a second one would be
    // noise in a thread that is two messages old.
    quiet: true,
    replyFn: async (text) => {
      await replyInThread(channel!, threadTs, text);
    },
  }).catch(async (err) => {
    const error = err instanceof Error ? err.message : String(err);
    console.error(`[Sessions] First turn failed for ${externalId}:`, error);
    try {
      await replyInThread(channel!, threadTs, `The session's first turn failed: ${error}`);
    } catch {
      // Best effort.
    }
  });

  console.log(
    `[Sessions] Opened ${check.profile} session in ${channel} (thread ${threadTs}) → ${conversation.id}`
  );

  return {
    success: true,
    conversationId: conversation.id,
    channel,
    threadTs,
    externalId,
    profile: check.profile,
    executor: check.executor,
    requiresMention: mustMention,
  };
}
