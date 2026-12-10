/**
 * Mid-turn updates from a coding session into its own Slack Code channel.
 *
 * A code-channel session answers with its run's final text, relayed by the
 * portal once the run ends (`deliveryMode: "auto"`, ./slack-handler). That is
 * right for the answer, and it means a forty-minute turn is silent for forty
 * minutes — including when the session has hit something the person would
 * want to know now: it is blocked, it found the task is not what it looked
 * like, it took a decision on their behalf, it opened the pull request.
 *
 * `post_update` (harness/tools/session-update-mcp.mjs) is the one tool for
 * that. What this module enforces:
 *
 * - **Where it goes is not the agent's to say.** The tool names no channel. A
 *   cloud run's broker substitutes the session's channel from the run's own
 *   record (`BrokerScope.sessionChannel`), and a local run's launcher injects
 *   it into the tool's environment from the same record — the reply-target
 *   model. On top of that, this refuses any channel that isn't a code-channel
 *   session with a turn running right now, so a call can't land in a channel
 *   that is merely named correctly.
 * - **It is posted top-level**, as everything a session says in its channel
 *   is, through `sendMessage` — which records it as a self-post
 *   (./self-posts), so the event Slack sends back for it is dropped by the
 *   inbound filter (./slack-inbound) rather than becoming a turn.
 * - **It never replaces the answer.** It is a separate post and a separate
 *   history row, marked `update`, and the turn's final text is relayed exactly
 *   as before.
 * - **Sparingly**, by a per-turn cap (`UPDATE_CAP_PER_TURN`): a turn is one
 *   busy stretch of the conversation (./conversation-activity). The prompting
 *   is what keeps it rare; the cap is what keeps a run that ignored the
 *   prompting from turning the channel into a log.
 * - **It is recorded** in the conversation, so later turns' history and the
 *   portal see what the channel saw.
 */

import { isConversationBusy, takeUpdateBudget } from "./conversation-activity.ts";
import { codeChannelExternalId } from "./slack-inbound.ts";
import { codeChannelFromExternalId } from "./session-sweep.ts";

/** Most updates one turn may post. */
export const UPDATE_CAP_PER_TURN = 5;

/** Longest update accepted. An update is a few lines; the answer is the long form. */
export const UPDATE_MAX_CHARS = 2000;

export interface SessionUpdateDeps {
  /** The code channel's conversation id, or null if the channel is no session. */
  conversationFor: (channel: string) => Promise<string | null>;
  /** Post top-level in the channel. Must record the post as a self-post. */
  post: (channel: string, text: string) => Promise<string | undefined>;
  /** Append the update to the conversation's history. */
  record: (conversationId: string, text: string) => Promise<unknown>;
  /** Whether the conversation has a turn running. Defaults to ./conversation-activity. */
  busy?: (externalId: string) => boolean;
  /** The per-turn budget. Defaults to ./conversation-activity. */
  budget?: (externalId: string, cap: number) => { ok: boolean; used: number };
}

export interface SessionUpdateResult {
  success: boolean;
  error?: string;
  ts?: string;
  /** Updates this turn has posted, this one included. */
  used?: number;
  remaining?: number;
}

/**
 * Post one update into a session's own channel.
 *
 * `channel` is always the harness's — injected by the broker or the local
 * launcher — never something the agent typed.
 */
export async function postSessionUpdate(
  input: { channel?: string; message?: string },
  deps: SessionUpdateDeps
): Promise<SessionUpdateResult> {
  const channel = input.channel?.trim();
  const message = input.message?.trim();
  if (!channel) {
    return {
      success: false,
      error:
        "This run is not a session in a Slack Code channel, so there is nowhere to post an update. " +
        "Put it in your final message instead.",
    };
  }
  if (!message) return { success: false, error: "`text` is required and must not be empty." };
  if (message.length > UPDATE_MAX_CHARS) {
    return {
      success: false,
      error:
        `An update is a few lines (at most ${UPDATE_MAX_CHARS} characters; this is ${message.length}). ` +
        "Say the one thing the person needs now; the detail belongs in your final message.",
    };
  }

  const externalId = codeChannelExternalId(channel);
  const conversationId = codeChannelFromExternalId(externalId) ? await deps.conversationFor(channel) : null;
  if (!conversationId) {
    return { success: false, error: `${channel} is not a coding session's channel.` };
  }
  const busy = deps.busy ?? isConversationBusy;
  if (!busy(externalId)) {
    return {
      success: false,
      error: "No turn is running in this session, so there is nothing to post an update from.",
    };
  }

  const budget = (deps.budget ?? takeUpdateBudget)(externalId, UPDATE_CAP_PER_TURN);
  if (!budget.ok) {
    return {
      success: false,
      error:
        `This turn has already posted ${UPDATE_CAP_PER_TURN} updates, the most a turn may. ` +
        "Keep the rest for your final message, which is still delivered as the turn's answer.",
      used: budget.used,
      remaining: 0,
    };
  }

  const ts = await deps.post(channel, message);
  try {
    await deps.record(conversationId, message);
  } catch (err) {
    // The person has seen it; a failed record must not turn into a retry that
    // posts it twice.
    console.error(`[SessionUpdates] Posted an update in ${channel} but could not record it:`, err);
  }
  return {
    success: true,
    ...(ts && { ts }),
    used: budget.used,
    remaining: Math.max(0, UPDATE_CAP_PER_TURN - budget.used),
  };
}

/** The real Slack and database, by dynamic import for the reason ./session-close gives. */
export const realSessionUpdateDeps: SessionUpdateDeps = {
  conversationFor: async (channel) => {
    const { getConversationByExternalId } = await import("./db.ts");
    return (await getConversationByExternalId(codeChannelExternalId(channel)))?.id ?? null;
  },
  post: async (channel, text) => (await import("./slack.ts")).sendMessage(channel, text),
  record: async (conversationId, text) =>
    (await import("./db.ts")).appendMessages(conversationId, [
      { role: "assistant", content: text, timestamp: new Date().toISOString(), update: true },
    ]),
};
