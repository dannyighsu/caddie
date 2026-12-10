/**
 * Slack Message Handler
 *
 * Processes inbound Slack messages received via Socket Mode.
 * Delegates to the shared messaging handler for classification,
 * agent execution, and conversation persistence.
 *
 * This handler owns the Slack reply — the agent is launched directly
 * and the handler replies in the Slack thread with the result.
 *
 * Files uploaded with the message are downloaded into the thread's
 * run-artifacts directory and passed as channel-agnostic Attachments, the same
 * path email and Telegram use (selection in ./slack-files, download in
 * ./slack-attachments). One that was uploaded but couldn't be fetched is still
 * named in the prompt — an attachment the agent can't see at all is one it will
 * tell the sender never arrived.
 *
 * A Slack Code channel is handled differently in four ways, all because there
 * the channel *is* the conversation (see codeChannelRoute):
 *   - one conversation per channel, not per thread, so every message in it is a
 *     turn of the same agent session;
 *   - the answer is posted top-level, as Slack's lifecycle guidance asks, and
 *     threaded only when the person threaded first — and a thread reply is
 *     prefixed with a quote of its parent, since the transcript has no threads;
 *   - a new one starts on the code channel profile in Settings → Slack, since opening a code
 *     channel is itself the request for coding work;
 *   - the session status Slack shows ("Working…") is moved by the turn, and the
 *     stop button closes the session (handleSlackSessionStopped).
 */

import {
  fetchMessage,
  getBotUserId,
  isCodeChannel,
  replyInThread,
  resolveSlackIdentity,
  sendMessage,
  setCodeChannelStatus,
  updateMessage,
} from "./slack";
import { handleInboundMessage, type InboundMessageParams } from "./messaging";
import { closeSession } from "./live-sessions";
import { flushArchive } from "./session-close";
import { codeChannelFromExternalId } from "./session-sweep";
import type { SlackMessageHandler, SlackSessionStoppedHandler } from "./slack";
import { selectInboundSlackFiles, unretrievedNotice } from "./slack-files";
import { collectThreadSlackFiles, downloadSlackFiles } from "./slack-attachments";
import {
  codeChannelExternalId,
  codeChannelRoute,
  createMessageClaims,
  threadContextLine,
} from "./slack-inbound";
import { decideInteraction, closeForm, type SlackInteractionPayload } from "./slack-interactions";
import { decideOrchestratorCheck, parseCheckDecision } from "./orchestrator-checks";
import { readIntegration } from "./integration-store";
import { SLACK } from "./slack-settings";

/**
 * The profile a new code channel conversation starts on. Unset means the
 * install's default profile; `coding` is the shipped choice for an install with
 * an ephemeral executor.
 */
async function codeChannelProfile(): Promise<string | undefined> {
  return (await readIntegration(SLACK))?.codeChannelProfile || undefined;
}

/**
 * Bumped each time the person presses stop in a code channel. A turn records
 * the value it started under; if it has moved by the time the turn ends, the
 * turn was stopped, and nothing it produced — answer, error notice or status —
 * is posted. A cloud run can't be killed from here, so this is also what keeps
 * one that was stopped from answering anyway.
 *
 * Only channels with work in flight have an entry: a stop with nothing running
 * has nothing to withhold, and the entry goes when the channel's last turn ends.
 */
const stopGenerations = new Map<string, number>();

function stopGeneration(channel: string): number {
  return stopGenerations.get(channel) ?? 0;
}

/**
 * Messages being handled per code channel. The channel is marked ready only
 * when the last one finishes: a steer settles with the turn it joined, but a
 * cloud conversation runs each message as its own run, and the first of two to
 * finish must not show the channel idle while the other is still working.
 */
const inFlight = new Map<string, number>();

/** The thread-context line for a code-channel reply under `threadTs`. */
async function threadParentNote(channel: string, threadTs: string): Promise<string> {
  const parent = await fetchMessage(channel, threadTs);
  if (!parent) return threadContextLine(undefined);
  const botId = await getBotUserId().catch(() => undefined);
  return threadContextLine({ text: parent.text, fromAgent: !!botId && parent.user === botId });
}

export const handleSlackMessage: SlackMessageHandler = async ({
  text,
  channel,
  ts,
  threadTs,
  user,
  files,
  codeChannel = false,
}) => {
  const { externalId, conversationThreadTs, replyThreadTs } = codeChannelRoute(
    channel,
    ts,
    threadTs,
    codeChannel,
  );
  const identity = resolveSlackIdentity(user);
  console.log(
    `[Slack Handler] Identity: kind=${identity.kind}` +
      (identity.kind === "authenticated" ? ` userId=${identity.userId}` : "") +
      ` rawSender=${identity.rawSender}`,
  );

  // Download uploads before launching. The `[attachment:<fileName>]` markers
  // matter as much as the bytes: the messaging layer matches attachments to
  // turns by those markers, and they're stored with the message, so a file
  // stays resolvable when the thread is re-read on a later turn.
  const { fetch: toFetch, listOnly } = selectInboundSlackFiles(files ?? []);
  const { saved, failed } = await downloadSlackFiles(toFetch, channel, conversationThreadTs);
  const markers = saved.map((a) => `[attachment:${a.fileName}]`);
  const notices = [
    ...failed.map(({ file, reason }) => unretrievedNotice(file, reason)),
    ...listOnly.map(({ file, reason }) => unretrievedNotice(file, reason)),
  ];
  // A file-only message ("@buri" + a screenshot) still has to say something.
  const bodyText = text || "[Slack message with no text]";
  // In a code channel a thread reply is a turn of the channel's conversation,
  // so the agent is told which message it answers (see threadContextLine).
  // Outside one, the thread is the conversation and needs no such note.
  const threadNote =
    codeChannel && threadTs && threadTs !== ts ? [await threadParentNote(channel, threadTs)] : [];
  const promptText = [...threadNote, bodyText, ...markers, ...notices].join("\n");
  // Pass everything saved for the thread, not just this message's — the
  // messaging layer narrows it to what the conversation window references.
  const attachments = await collectThreadSlackFiles(channel, conversationThreadTs);
  if (files?.length) {
    console.log(
      `[Slack Handler] Files: saved=${saved.length} failed=${failed.length} ` +
        `listOnly=${listOnly.length} thread=${attachments.length}`,
    );
  }

  const common = {
    text: promptText,
    externalId,
    traceName: "slack-message",
    identity,
    traceMetadata: { channel, text: text.substring(0, 100) },
    context: { originChannel: "slack" },
    attachments: attachments.length > 0 ? attachments : undefined,
  } satisfies Partial<InboundMessageParams>;

  if (!codeChannel) {
    // Thread conversations exist only outside a code channel, so this is set.
    const thread = conversationThreadTs!;
    await handleInboundMessage({
      ...common,
      // Inbound conversations respond via the `reply` tool (with the escape hatch);
      // only direct portal runs auto-deliver final text.
      deliveryMode: "tool",
      replyTarget: {
        channel: "slack",
        externalId,
        slack: { channel, threadTs: thread, messageTs: ts },
      },
      // Used only for the error-notice path in tool mode.
      replyFn: async (replyText) => {
        await replyInThread(channel, thread, formatTraceLink(replyText));
      },
    });
    return;
  }

  const generation = stopGeneration(channel);
  const stopped = () => stopGeneration(channel) !== generation;
  inFlight.set(channel, (inFlight.get(channel) ?? 0) + 1);
  await setCodeChannelStatus(channel, "processing");
  try {
    await handleInboundMessage({
      ...common,
      profile: await codeChannelProfile(),
      // The channel's session status, set to `processing` just above, is what
      // says the turn is running — Slack draws it as a spinner on the channel
      // itself. The progress notices would say the same thing again as posts,
      // one per message, which is noise in the one place that doesn't need
      // them. A message that genuinely couldn't run still speaks up.
      quiet: true,
      // The run's final text is the answer. A code channel's natural profile
      // runs in a container with no `reply` tool, and `reply` threads by
      // design, where a code channel wants top-level posts — so the
      // orchestrator posts it, the same relay a cloud conversation gets.
      deliveryMode: "auto",
      replyFn: async (replyText) => {
        if (stopped()) {
          console.log(`[Slack Handler] Code channel ${channel} was stopped; not posting the turn's output`);
          return;
        }
        const formatted = formatTraceLink(replyText);
        if (replyThreadTs) await replyInThread(channel, replyThreadTs, formatted);
        else await sendMessage(channel, formatted);
      },
    });
  } finally {
    // A stopped turn was already marked ready by the stop.
    const wasStopped = stopped();
    const remaining = (inFlight.get(channel) ?? 1) - 1;
    if (remaining > 0) {
      inFlight.set(channel, remaining);
    } else {
      inFlight.delete(channel);
      stopGenerations.delete(channel);
    }
    if (remaining === 0 && !wasStopped) await setCodeChannelStatus(channel, "active");
    // A session that closed itself during this turn: its closing report is in
    // the channel and its answer has just been delivered there, so now the
    // channel can go. Last, after the status write, which an archived channel
    // would refuse. A no-op for every turn that didn't close its session —
    // which is almost all of them. See ./session-close.
    if (remaining === 0) await flushArchive(channel);
  }
};

/**
 * Tidy up after a code-channel turn whose run was reaped as orphaned: the
 * handler that would have marked the channel ready (the `finally` above) died
 * with the process that ran it, or is stuck behind a run that will never
 * report. So the channel is marked ready and its in-flight count dropped — a
 * count stuck above zero would keep every later turn from marking it ready or
 * flushing its archive. If the stuck handler does settle after all, it finds no
 * count and settles as the channel's last turn, which is what it is.
 *
 * A pending self-close archive is left to `flushStaleArchives`, which waits out
 * its grace period first. A no-op for anything that isn't a code channel.
 */
export async function settleOrphanedTurn(externalId: string): Promise<void> {
  const channel = codeChannelFromExternalId(externalId);
  if (!channel) return;
  inFlight.delete(channel);
  stopGenerations.delete(channel);
  try {
    await setCodeChannelStatus(channel, "active");
  } catch (err) {
    console.warn(`[Slack Handler] Could not mark ${channel} ready after its orphaned turn:`, err);
  }
}

/** A trailing trace URL, as Slack mrkdwn. */
function formatTraceLink(text: string): string {
  return text.replace(/\n(https?:\/\/[^\s]+)$/, (_, url) => `\n<${url}|View trace>`);
}

/**
 * The stop button in a code channel. Closes the channel's live session, which
 * ends the turn in flight at once on the persistent executor; on the ephemeral
 * one there is no held-open process, so the run finishes in its container and
 * only its answer is withheld. Either way the channel is marked ready, which
 * Slack leaves to the app.
 *
 * The conversation itself survives: the next message resumes the same Claude
 * session, so "stop, do it this way instead" works as it does in a thread.
 */
export const handleSlackSessionStopped: SlackSessionStoppedHandler = async ({ channel, user }) => {
  console.log(`[Slack Handler] Stop pressed in code channel ${channel} by ${user ?? "unknown"}`);
  if (inFlight.has(channel)) stopGenerations.set(channel, stopGeneration(channel) + 1);
  await closeSession(codeChannelExternalId(channel));
  await setCodeChannelStatus(channel, "active");
};

/** A form takes one answer: a double click, or a second person, stands down. */
const claimForm = createMessageClaims();

/**
 * A form response from either transport. It runs as an inbound message from the
 * person who clicked, in the thread the form was posted in, so it gets that
 * thread's history and their trust tier like anything else they'd say there.
 *
 * The form closes first: that's the person's confirmation it went through, and a
 * run can take minutes. A failed close is logged and the answer still delivered.
 */
export async function handleSlackInteraction(payload: SlackInteractionPayload): Promise<void> {
  // An approve/deny click on an orchestrator check's form is a decision the
  // portal acts on, not something said to the session: it must not start a
  // turn in the code channel it was posted in. See ./orchestrator-checks.
  const checkDecision = parseCheckDecision(payload);
  if (checkDecision) {
    await handleCheckDecision(payload, checkDecision);
    return;
  }

  const decision = decideInteraction(payload);
  if (decision.action === "skip") {
    console.log(`[Slack Handler] Skipping interaction: ${decision.reason}`);
    return;
  }

  const { text, channel, ts, threadTs, user, closedBlocks, fallbackText } = decision;
  if (!claimForm(channel, ts)) {
    console.log(`[Slack Handler] Form already answered: channel=${channel} ts=${ts}`);
    return;
  }

  try {
    await updateMessage(channel, ts, fallbackText, closedBlocks);
  } catch (err) {
    console.error(`[Slack Handler] Failed to close form in ${channel} (${ts}):`, err);
  }

  const codeChannel = await isCodeChannel(channel);
  await handleSlackMessage({ text, channel, ts, threadTs, user, codeChannel });
}

/**
 * A click on an orchestrator check's approve/deny form. The team-member check
 * comes first and leaves the form open when it fails, so a guest's click can't
 * use up the form; the store then settles the decision once, whoever clicks.
 */
async function handleCheckDecision(
  payload: SlackInteractionPayload,
  decision: NonNullable<ReturnType<typeof parseCheckDecision>>
): Promise<void> {
  const result = await decideOrchestratorCheck(decision);
  console.log(
    `[Slack Handler] Orchestrator check ${decision.id}: ${decision.approve ? "approve" : "deny"} ` +
      `by ${decision.user} → ${result.outcome}`
  );
  const { channel, ts } = decision;
  if (result.outcome === "not-a-team-member") {
    await replyInThread(channel, ts, `<@${decision.user}>, only a team member can approve or deny this check.`).catch(
      (err) => console.error(`[Slack Handler] Couldn't answer a non-member's click in ${channel}:`, err)
    );
    return;
  }
  if (result.outcome !== "approved" && result.outcome !== "denied") return;
  const verdict =
    result.outcome === "approved"
      ? `Approved by <@${decision.user}> — running on the orchestrator. The result will arrive here as the session's next turn.`
      : `Denied by <@${decision.user}>. The session is told; nothing ran.`;
  const blocks = [
    ...closeForm(payload.message?.blocks ?? [], decision.user).slice(0, -1),
    { type: "context", elements: [{ type: "mrkdwn", text: verdict }] },
  ];
  try {
    await updateMessage(channel, ts, payload.message?.text ?? "Orchestrator check", blocks);
  } catch (err) {
    console.error(`[Slack Handler] Failed to close check form in ${channel} (${ts}):`, err);
  }
}
