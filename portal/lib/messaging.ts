/**
 * Shared Messaging Handler
 *
 * Channel-agnostic logic for processing inbound messages from any platform
 * (Slack, Telegram, email, etc.). Handles classification, agent execution,
 * conversation persistence, and tracing.
 *
 * Channel-specific adapters call handleInboundMessage() with a reply function
 * and channel-specific metadata.
 */

import { getLauncher, profileExecutor } from "./harness";
import type { AgentResult, ExecutorClass } from "@caddie/harness";
import {
  createConversation,
  getConversationByExternalId,
  appendMessages,
  updateConversationExecutor,
  updateConversationBranch,
  type Message,
} from "./db";
import { branchForTurn, branchAfterRun } from "./session-branch";
import { currentTimePST } from "./helpers";
import { assembleInboundPrompt, promptAttachments, type Attachment } from "./inbound-prompt";
import {
  toTrustTier,
  toRunIdentity,
  type ResolvedIdentity,
} from "./identity";
import {
  createTraceId,
  createTrace,
  completeTrace,
  getTraceUrl,
  isTracingEnabled,
} from "./tracing";
import {
  beginRun,
  finishFromResult,
  failOrchestration,
  finishSkipped,
} from "./job-ledger";
import {
  getOrOpenSession,
  type SessionKey,
} from "./live-sessions";
import { recordReplyTarget } from "./reply-targets";
import {
  REPLY_NUDGE_PROMPT,
  countAssistantTurns,
  needsReplyNudge,
  mergeUsage,
} from "./reply-check";

/**
 * Where an agent's `reply()` tool should deliver, injected into the run as
 * `CADDIE_REPLY_TARGET` so the tool (and the control API behind it) can send
 * into the *current* conversation without the agent supplying — or being able to
 * change — the target. Channel-specific handles carry what each channel needs to
 * deliver and thread correctly.
 */
export interface ReplyTarget {
  channel: "email" | "slack" | "telegram" | "linear";
  /** Conversation key, e.g. `email:<threadId>` — where the assistant turn is recorded. */
  externalId: string;
  /** Email: the inbound message to reply to (preserves In-Reply-To threading). */
  email?: { messageId: string };
  /** Slack: the channel and thread to reply in. */
  slack?: { channel: string; threadTs: string };
  /** Telegram: the chat and (optionally) the message to reply to. */
  telegram?: { chatId: string; replyToMessageId?: number };
  /** Linear: the agent session to post the response into. */
  linear?: { agentSessionId: string };
}

export type { Attachment } from "./inbound-prompt";

/**
 * What a cloud conversation posts before its turn starts. Not recorded as an
 * assistant turn: it is delivery furniture, and putting it in the history would
 * feed "On it." back into every later prompt as something the session said.
 */
export const CLOUD_TURN_ACK = "On it — working in the container. This can take a few minutes.";

export interface InboundMessageParams {
  /** The message text (already cleaned of mention markup, etc.) */
  text: string;
  /** Channel-specific external ID, e.g. "slack:C123:ts" or "telegram:chatId" */
  externalId: string;
  /** Channel name for tracing, e.g. "slack-message" or "telegram-message" */
  traceName: string;
  /**
   * Verified sender identity produced by the channel handler's identity
   * resolver. This is a TRUSTED field — the messaging layer does not
   * re-derive or re-verify it. Profile selection (intent) stays orthogonal
   * to trust; this drives the trust tier passed to the launcher.
   */
  identity: ResolvedIdentity;
  /** Trace metadata (channel-specific context) */
  traceMetadata?: Record<string, string>;
  /**
   * Send a reply back to the originating channel. In `deliveryMode: "auto"` this
   * delivers the agent's final text. In `"tool"` mode it is used only for the
   * error path (delivering a failure notice) — normal replies go out via the
   * agent's `reply()` tool instead.
   */
  replyFn: (text: string) => Promise<void>;
  /** Optional: additional context to pass to the agent prompt */
  context?: Record<string, string>;
  /**
   * Optional per-run context block injected into the prompt just before the
   * current message (e.g. the email envelope). NOT persisted to history.
   */
  promptContext?: string;
  /**
   * How the agent's response reaches the user:
   *   - "auto" (default): the harness delivers the final text and records it as
   *     the assistant turn. Used by Slack/Telegram.
   *   - "tool": the agent must call its `reply()` tool to respond; final text is
   *     trace-only and the assistant turn is recorded at send time (by the
   *     control `reply` action), not here. Requires `replyTarget`.
   */
  deliveryMode?: "auto" | "tool";
  /** Where `reply()` delivers; required (and only used) in "tool" mode. */
  replyTarget?: ReplyTarget;
  /**
   * Suppress the "working on it" acknowledgement a cloud turn would otherwise
   * post before launching. Set by the caller that already said so — opening a
   * session posts a seed message that is itself the acknowledgement (./sessions).
   */
  quiet?: boolean;
  /** Optional: file attachments, already downloaded to the workspace */
  attachments?: Attachment[];
  /**
   * The profile a *new* conversation starts on. An existing conversation keeps
   * the profile it was created with, so this can't move a thread mid-flight.
   * For a channel whose very kind is the person's choice of profile — a Slack
   * Code channel is a request for coding work — never for anything read out of
   * the message text.
   */
  profile?: string;
}

export interface InboundMessageResult {
  rawText?: string;
  conversationId: string;
  profile?: string;
  /** The job-run ledger id for this execution (for linking replays). */
  runId?: string;
}

/**
 * Process an inbound message from any channel.
 *
 * 1. Lookup or create conversation by external ID
 * 2. Create new conversations on the default profile
 * 3. Route the message into the conversation's *live* agent session, opening one
 *    if there isn't a matching one (see ./live-sessions). Three outcomes:
 *      - the session is mid-turn: the message steers that turn, and this call
 *        does not own the result (whoever started the turn delivers it)
 *      - the session is idle: the message is the next turn of the same Claude
 *        conversation
 *      - no session could be opened: fall back to a one-shot run
 * 4. Persist messages
 * 5. Reply via the provided replyFn
 */
export async function handleInboundMessage(
  params: InboundMessageParams,
  opts: { replayOf?: string } = {}
): Promise<InboundMessageResult> {
  const {
    text,
    externalId,
    traceName,
    traceMetadata,
    replyFn,
    context,
    promptContext,
    attachments,
    identity,
    replyTarget,
  } = params;
  const requestedDeliveryMode = params.deliveryMode ?? "auto";

  const trustTier = toTrustTier(identity);

  // Remember this message's reply handle before anything else. A live session
  // outlives the message that opened it, so `reply` has to answer the newest
  // message in the conversation rather than the one whose handle is baked into
  // the process environment. See ./reply-targets.
  recordReplyTarget(replyTarget);

  const traceId = createTraceId();
  await createTrace(
    traceId,
    {
      ...traceMetadata,
      identityKind: identity.kind,
      identityUser: identity.kind === "authenticated" ? identity.userId : "guest",
      trustTier,
    },
    `${traceName}-run`
  );

  // Assigned once the conversation (and thus the profile) is known, right before
  // the launch. A throw before that point predates any job identity and is
  // handled by the outer catch's channel reply; it isn't ledgered.
  let runId: string | undefined;

  try {
    let conversation = await getConversationByExternalId(externalId);
    let profile: string | undefined;

    if (conversation) {
      // An existing thread keeps whatever profile it was created with, so a
      // profile chosen once (e.g. from the portal) carries across replies.
      profile = conversation.profile ?? undefined;
    } else {
      // Inbound messages run the default profile unless the channel itself is
      // the choice (`params.profile`). Profiles are an explicit choice — made
      // from the portal, on a scheduled job, or by opening a Slack Code
      // channel — never inferred from message text.
      const title = text.length > 80 ? text.substring(0, 80) + "..." : text;
      conversation = await createConversation(title, externalId, params.profile);
      profile = conversation.profile ?? undefined;
      console.log(`[Messaging] New thread (${traceName})`);
    }

    // Where this conversation's runs go. The pin records the executor its
    // first run actually landed on, and later turns follow it: the transcript
    // `--resume` needs is on that machine, and a container lane's filesystem
    // state is on that instance. A profile whose executor changed must not
    // strand a live conversation.
    const pinnedExecutor = (conversation.executor as ExecutorClass | null) ?? undefined;

    // Where this conversation's runs will land when nothing is pinned yet: the
    // profile's own executor. The pin is fact and always wins — a profile whose
    // executor changed must not strand a conversation whose transcript and
    // workspace are somewhere else — but without this, the *first* turn of a
    // thread opened on a cloud profile would be treated as a persistent run:
    // delivery would wait for a `reply()` the run cannot make, and the sender
    // would get silence followed by a nudge.
    const effectiveExecutor = pinnedExecutor ?? (await profileExecutor(profile));

    // How the answer reaches the person. A cloud run cannot call `reply()` —
    // the egress capabilities need the control API and placement refuses them
    // on `ephemeral` — so for a conversation that runs there, the orchestrator
    // relays: the run's final text *is* the reply, which is exactly what "auto"
    // delivery already does. Forcing it here (rather than asking each channel
    // to know) also makes the prompt correct, since `assembleInboundPrompt`
    // tells the agent which of the two it is.
    const deliveryMode = effectiveExecutor === "ephemeral" ? "auto" : requestedDeliveryMode;
    if (deliveryMode !== requestedDeliveryMode) {
      console.log(
        `[Messaging] ${traceName}: conversation is pinned to the ephemeral ` +
          `executor — relaying the run's final text instead of waiting for reply()`
      );
    }

    // Build prompt with conversation history for continuity. Each run is a
    // fresh session — no --resume — so prior messages are prepended, tagged with
    // each turn's sender so mixed authenticated/guest threads stay attributable.
    // See ./inbound-prompt (shared with the eval runner).
    const fullPrompt = assembleInboundPrompt({
      messages: conversation.messages,
      text,
      identity,
      deliveryMode,
      promptContext,
      threadContext: conversation.thread_context,
      attachments,
    });

    // Open the ledger row before launching, with the full inbound params (minus
    // the non-serializable replyFn closure) as the replay envelope. If the
    // process dies mid-run, the reaper flips this to failed/orphaned; either
    // way the message is replayable from the portal.
    const { replyFn: _replyFn, ...serializableParams } = params;
    runId = await beginRun(
      { source: "inbound", params: serializableParams },
      {
        profile,
        label: `${traceName}: ${text.substring(0, 60)}${text.length > 60 ? "..." : ""}`,
        traceId,
        replayOf: opts.replayOf,
      }
    );

    // Record the inbound turn BEFORE launching. Ordering in a conversation is
    // insertion order (messages is a JSONB array), and in "tool" mode the
    // agent's `reply()` appends its assistant turn *during* the run — so if the
    // inbound message were appended afterwards, every turn-pair would be stored
    // (and replayed into the next prompt) reversed: the answer before the
    // question. Appending here makes the guarantee explicit: a mid-run reply
    // can only land after the message that prompted it.
    //
    // The prompt above was built from the pre-append snapshot
    // (`conversation.messages`) with `text` as the current message, so this
    // does not double-render the inbound turn for this run.
    const currentSeq = await appendMessages(conversation.id, [
      {
        role: "user",
        content: text,
        timestamp: new Date().toISOString(),
        sender:
          identity.kind === "authenticated"
            ? { kind: "authenticated", userId: identity.userId }
            : { kind: "guest" },
      },
    ]);

    // A cloud turn is slow in a way a person can't see: a cold container has to
    // start, clone and read before it does anything, and nothing reaches the
    // thread until the whole turn is done, because the answer *is* the run's
    // final text. Without this the thread simply goes quiet for minutes. Posted
    // after the inbound turn is recorded, so the order in history is the order
    // the person saw. Best effort: a failed acknowledgement must not cost them
    // the answer.
    if (effectiveExecutor === "ephemeral" && !params.quiet) {
      try {
        await replyFn(CLOUD_TURN_ACK);
      } catch (err) {
        console.error(`[Messaging] ${traceName}: could not post the cloud-turn acknowledgement:`, err);
      }
    }

    const launcher = getLauncher();
    const launchInput = {
      profile,
      executor: pinnedExecutor,
      // One lane is one container instance, so the conversation is the unit:
      // its turns reach the same workspace, and two conversations never share
      // one. Ignored on the persistent executor.
      lane: conversation.id,
      // The branch this session's work is on, from the conversation's own
      // record rather than from the agent's memory of naming it. A container
      // that slept has lost the checkout but not the transcript, so a resumed
      // turn needs to be told where to recover from — see MAT-164 and
      // `AgentInput.branch`. Undefined on a session's first turn, and on every
      // conversation that isn't a coding session.
      branch: branchForTurn(conversation),
      identity: toRunIdentity(identity),
      prompt: fullPrompt,
      // The files the prompt names, as records. On this machine the paths in
      // the prompt are the files; for a conversation pinned to the ephemeral
      // executor they are paths on a disk the container can't see, so the
      // dispatcher carries the bytes out and repoints the prompt. Same list the
      // prompt rendered, so the two can't disagree — see `promptAttachments`.
      attachments: promptAttachments({ messages: conversation.messages, text, attachments }).map(
        (a) => ({ fileName: a.fileName, mimeType: a.mimeType, path: a.filePath })
      ),
      context: {
        currentTime: currentTimePST(),
        ...context,
      },
      additionalEnv: {
        CADDIE_TRACE_ID: traceId,
        // In "tool" mode, tell the agent's reply() tool which conversation it's
        // in. Injected by the harness (not agent-supplied) so replies can only
        // land in the current thread.
        ...(deliveryMode === "tool" && replyTarget
          ? { CADDIE_REPLY_TARGET: JSON.stringify(replyTarget) }
          : {}),
        // The message this run is handling — the one thing a guest run's
        // `purge_content` may remove. Injected, never agent-supplied.
        ...(currentSeq !== null
          ? { CADDIE_CURRENT_MESSAGE: JSON.stringify({ conversationId: conversation.id, seq: currentSeq }) }
          : {}),
      },
    };
    // Route into the conversation's live session. What must match for a message
    // to be let into an existing session is the trust tier, the profile and the
    // delivery mode — see SessionKey, which explains why injecting across a
    // trust boundary is not an option.
    const sessionKey: SessionKey = {
      trustTier,
      profile,
      deliveryMode,
      executor: pinnedExecutor,
    };
    const { prompt: _p, ...sessionLaunchInput } = launchInput;
    const { session, opened, resumed } = await getOrOpenSession({
      externalId,
      key: sessionKey,
      launchInput: sessionLaunchInput,
    });

    let result: AgentResult;
    if (session) {
      // A session that already holds this conversation — live, or resumed from
      // the conversation's previous session — gets only the new message and its
      // envelope; the engine has the real history, not a render of it. A
      // genuinely new session gets the full inbound prompt, history included.
      const continuing = !opened || resumed;
      const turnPrompt = !continuing
        ? fullPrompt
        : assembleInboundPrompt({
            messages: [],
            text,
            identity,
            deliveryMode,
            promptContext,
            attachments,
            continuing: true,
          });

      const turn = await session.send(turnPrompt, { currentTime: currentTimePST() });

      if (turn.steered) {
        // This message was injected into a turn that was already running. That
        // turn's own handler owns the result: it records the assistant turn and
        // delivers the reply. Doing either here would send one answer twice.
        //
        // The ledger row is closed as skipped rather than succeeded, because no
        // run was launched for this message — it is part of another one. The
        // row stays in the Runs list so the message is still visible and
        // replayable.
        const note =
          `Steered into the turn already running for this conversation ` +
          `(session ${session.sessionId}). No separate run was launched.`;
        console.log(`[Messaging] ${traceName}: ${note}`);
        await finishSkipped(runId!, false, note);
        await completeTrace(traceId, { success: true });
        return { conversationId: conversation.id, profile, runId };
      }

      result = turn.result;
    } else {
      // No live session — a runtime without streaming input, a placement
      // refusal, or an engine that wouldn't start. The message still gets
      // handled, just without steering.
      result = await launcher.launch(launchInput);
    }

    // Record where it actually ran, not where it was meant to: a no-op after
    // the first run, and the thing every later turn of this thread is pinned
    // to. Written from the result so the pin is fact rather than intent — a
    // run that was refused placement and failed never pins the conversation.
    if (result.executor) {
      await updateConversationExecutor(conversation.id, result.executor);
    }

    // And where the work is, which the run read off its work tree. Written
    // per turn rather than pinned once: a turn that created or switched the
    // branch is the turn whose record has to change. The rule — including why
    // a run that reported nothing must not erase what is there — is
    // ./session-branch.
    const nextBranch = branchAfterRun(conversation, result);
    if (nextBranch) {
      await updateConversationBranch(conversation.id, nextBranch);
    }

    // In "tool" mode a run that delivered no reply leaves the sender with
    // silence (e.g. it ended its turn "waiting" on background work). Resume the
    // session once with a reminder; a second silent ending is accepted as
    // deliberate. Delivered replies are recorded as assistant turns at send
    // time, so an unchanged count means nothing went out. See ./reply-check.
    if (deliveryMode === "tool" && result.success && result.sessionId) {
      const repliesAfter = countAssistantTurns(
        (await getConversationByExternalId(externalId))?.messages ?? []
      );
      const nudge = needsReplyNudge({
        deliveryMode,
        success: result.success,
        sessionId: result.sessionId,
        repliesBefore: countAssistantTurns(conversation.messages),
        repliesAfter,
      });
      if (nudge) {
        console.log(
          `[Messaging] No reply delivered (${traceName}) — nudging session ${result.sessionId} once with a reply reminder`
        );
        // Through the live session when there is one: the process is still up,
        // so the nudge is simply the next turn rather than a cold --resume.
        const nudged =
          session && !session.closed
            ? (await session.send(REPLY_NUDGE_PROMPT, { currentTime: currentTimePST() })).result
            : await launcher.launch({
                ...launchInput,
                prompt: REPLY_NUDGE_PROMPT,
                sessionId: result.sessionId,
                context: { ...launchInput.context, currentTime: currentTimePST() },
              });
        result = {
          ...nudged,
          sessionId: nudged.sessionId || result.sessionId,
          usage: mergeUsage(result.usage, nudged.usage),
        };
      }
    }

    const rawText = result.rawText;

    // Record the assistant turn — only in "auto" mode. In "tool" mode the
    // agent's `reply()` tool already recorded what it actually sent (via the
    // control `reply` action) *during* the run, so history mirrors the real,
    // user-visible conversation rather than the trace-only final text. The
    // inbound turn was recorded before the launch, which is what keeps those
    // mid-run appends landing after the message that prompted them.
    if (deliveryMode === "auto" && rawText) {
      await appendMessages(conversation.id, [
        {
          role: "assistant",
          content: rawText,
          timestamp: new Date().toISOString(),
        },
      ]);
    }

    // Deliver. In "auto" mode the final text IS the reply. In "tool" mode the
    // agent already delivered (or deliberately stayed silent) via `reply()`, and
    // the final text is trace-only — so we send nothing here.
    if (deliveryMode === "auto" && rawText) {
      const traceUrl = isTracingEnabled() ? getTraceUrl(traceId) : null;
      const traceLink = traceUrl ? `\n${traceUrl}` : "";
      await replyFn(rawText + traceLink);
    }

    // Reflect the run's actual outcome — an API-layer failure returns no
    // rawText and populates `error`, and must not be recorded as a success.
    // (The owner is alerted about API-layer failures via the launcher wrapper.)
    await completeTrace(traceId, {
      success: result.success,
      error: result.error,
    });

    // Record the run's outcome in the ledger — an API-layer failure returns no
    // rawText and populates `error`, and is classified apart from an agent-task
    // error so the Runs list shows why it failed.
    await finishFromResult(runId, result);

    return {
      rawText,
      conversationId: conversation.id,
      profile,
      runId,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err) || "Unknown error";
    console.error(`[Messaging] Handler error (${traceName}):`, error);
    if (err instanceof Error && err.stack) {
      console.error(`[Messaging] Stack:`, err.stack);
    }

    // If the row was opened before the throw, close it as an orchestration
    // failure so the message stays visible and replayable.
    if (runId) await failOrchestration(runId, error);

    await completeTrace(traceId, { success: false, error });

    try {
      await replyFn(`Sorry, something went wrong: ${error}`);
    } catch {
      // Best effort
    }

    throw err;
  }
}

