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

import { getLauncher, profileExecutor, workspace } from "./harness";
import { hasTranscript, type AgentResult, type ExecutorClass } from "@caddie/harness";
import {
  createConversation,
  getConversationByExternalId,
  appendMessages,
  updateConversationExecutor,
  updateConversationBranch,
  recordSessionRef,
  updateSessionId,
  type Message,
} from "./db";
import { branchForTurn, branchAfterRun, refAfterRun } from "./session-branch";
import { codeChannelFromExternalId } from "./session-sweep";
import { sessionPrMarker } from "./github-webhook";
import { resumptionFor, sessionKeyForRecord } from "./session-resume";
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
  traceUrlFor,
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
import { claimLane, awaitLane, releaseLane, type LaneTicket } from "./lane-gate";
import { holdTurn, drainPendingTurns } from "./pending-turns";
import { beginActivity } from "./conversation-activity";
import { notifyInboundFailure, noteInboundDelivery } from "./inbound-failure-alerts";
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
  /**
   * Slack: the channel and thread to reply in, plus the ts of the message
   * itself — `react` needs the message, not the thread it sits in.
   */
  slack?: { channel: string; threadTs: string; messageTs?: string };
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

/**
 * What a steered message is told. Short on purpose: the answer is coming from
 * the turn this joined, and this only has to say the message was not lost.
 *
 * It exists because the thing it replaces was silence. A message for a busy
 * lane used to end as a failed run that delivered nothing — see MAT-177 — so
 * whichever path a message takes now, the conversation is told which one.
 */
export const STEERED_NOTICE =
  "Got it — folding this into the turn I'm already working on. It'll come back in that answer.";

/** What a message that had to wait for the lane is told. Same reason. */
export const HELD_NOTICE =
  "Got it — the earlier turn is still finishing, so I'll pick this up as the next turn of this session.";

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
   * Suppress the progress notices this layer would otherwise post — the
   * cloud-turn acknowledgement, the steer notice and the held notice. Set by a
   * caller whose channel already says the same thing another way: opening a
   * session posts a seed message that is itself the acknowledgement
   * (./sessions), and a Slack Code channel carries a session status Slack
   * draws as a spinner (./slack-handler), which says "working" without
   * spending a message on it.
   *
   * It silences the routine notices only. A message that could not be run at
   * all still says so — see the `expired` callback on a held turn — because
   * silence there is the failure MAT-177 is about.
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
 *
 * A conversation on the **ephemeral** executor has no local session to hold
 * open, and reaches the same three outcomes over the wire instead (MAT-177).
 * Its container lane is already running a turn, or it isn't:
 *   - mid-turn: the dispatcher folds this message into that turn and comes back
 *     `steered`, and — exactly as on the live-session path — this call does not
 *     own the result
 *   - mid-turn and not steerable: `laneBusy`, and the message is held to run as
 *     the conversation's next turn (./pending-turns). It is never dropped
 *   - free: an ordinary run
 * Two messages in the same second are *ordered* rather than raced, so the brief
 * that opens a session can't lose its place to a message in the channel it is
 * opening (./lane-gate).
 */
export async function handleInboundMessage(
  params: InboundMessageParams,
  opts: {
    replayOf?: string;
    /**
     * A place in the conversation's lane queue, already claimed by the caller.
     *
     * `open_session` claims one the moment the session's channel exists, before
     * it posts, registers and kicks off the first turn — so the opening brief
     * holds the lane's first turn from birth and a message said in that channel
     * meanwhile queues behind it instead of beating it there. Passed in rather
     * than claimed here because the ordering is only as honest as the point the
     * claim is taken from. See ./lane-gate and ./sessions.
     */
    laneTicket?: LaneTicket;
  } = {}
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

  // This message's place in the conversation's lane queue, and the lane itself,
  // read by the `finally` that releases the one and drains the other.
  let laneTicket: LaneTicket | undefined = opts.laneTicket;
  let laneOf: string | undefined;
  // Set when this call ended by holding its own message. There is then nothing
  // of ours that finished, so draining the conversation would only retry the
  // message we just held against a lane that is still busy.
  let heldOwnMessage = false;
  // Whether anything actually reached the person. A failed run that delivered
  // nothing is the silence MAT-177 is about, and the only case worth telling
  // the default channel about — a run that failed and said so has already told
  // them. The cloud-turn acknowledgement deliberately does not count.
  let delivered = false;

  /**
   * Post one of the routine progress notices, unless the channel already shows
   * progress another way (`quiet`). Best effort either way: a notice that
   * didn't post must never cost the person the answer behind it.
   */
  const postNotice = async (notice: string, what: string): Promise<boolean> => {
    if (params.quiet) return false;
    try {
      await replyFn(notice);
      return true;
    } catch (err) {
      console.error(`[Messaging] ${traceName}: could not post the ${what}:`, err);
      return false;
    }
  };

  // This message holds the conversation's turn until it returns — which, for a
  // message steered into the running turn or held behind it, is at once, and
  // costs nothing: the handler that owns the run holds it too. A Slack Code
  // channel's "processing" status is derived from these holds, whichever path
  // started the turn (./conversation-activity).
  const releaseActivity = beginActivity(externalId);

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

    // Take this message's place in the conversation's lane queue, synchronously
    // and before anything else that awaits: the lane is one container with one
    // workspace, and two messages that arrive together have to be ordered
    // somewhere or the loser is discarded. Only `ephemeral` needs it —
    // `persistent` has one workspace and `./live-sessions` already serializes
    // its session creation. The caller's ticket wins when it has one, which is
    // how a session's opening brief keeps the first turn. See ./lane-gate.
    laneOf = conversation.id;
    laneTicket =
      opts.laneTicket ??
      (effectiveExecutor === "ephemeral" ? claimLane(conversation.id) : undefined);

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

    // The prompt for an engine that knows nothing about this thread: prior
    // messages prepended, tagged with each turn's sender so mixed
    // authenticated/guest threads stay attributable. What a cold session gets
    // — a first turn, or one that couldn't resume. See ./inbound-prompt
    // (shared with the eval runner).
    const fullPrompt = assembleInboundPrompt({
      messages: conversation.messages,
      text,
      identity,
      deliveryMode,
      promptContext,
      threadContext: conversation.thread_context,
      attachments,
    });

    // The same message for an engine that already holds this conversation: no
    // history, because re-rendering it would replay the thread into a process
    // that lived through it. Used by a live session's later turns, by a
    // one-shot run that is resuming this conversation's session (see
    // ./session-resume), and sent with a cloud run as what to inject if it
    // finds the lane mid-turn.
    const continuingPrompt = assembleInboundPrompt({
      messages: [],
      text,
      identity,
      deliveryMode,
      promptContext,
      attachments,
      continuing: true,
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
            ? {
                kind: "authenticated",
                userId: identity.userId,
                ...(identity.via && { via: identity.via }),
              }
            : { kind: "guest" },
      },
    ]);

    // A cloud turn is slow in a way a person can't see: a cold container has to
    // start, clone and read before it does anything, and nothing reaches the
    // thread until the whole turn is done, because the answer *is* the run's
    // final text. Without this the thread simply goes quiet for minutes. Posted
    // after the inbound turn is recorded, so the order in history is the order
    // the person saw. A channel that shows progress of its own skips it
    // (`quiet`).
    if (effectiveExecutor === "ephemeral") {
      await postNotice(CLOUD_TURN_ACK, "cloud-turn acknowledgement");
    }

    const launcher = getLauncher();

    // What must match for this message to be let into a session this
    // conversation already has — whether that session is still live or only
    // survives as a transcript. See SessionKey, which explains why continuing
    // one across a trust boundary is not an option.
    const sessionKey: SessionKey = {
      trustTier,
      profile,
      deliveryMode,
      executor: pinnedExecutor,
    };

    // Does this turn continue the session the conversation's last run left
    // behind? One answer, and it decides both the session id this launches
    // with and which of the two prompts goes with it — deciding those apart is
    // how a resumed run ends up replaying history the engine already holds, or
    // a cold run ends up with no history at all. See ./session-resume.
    //
    // The live-session path below does not use this: ./live-sessions keeps its
    // own in-process resume, for a process that may not have exited at all.
    const resumption = await resumptionFor({
      conversation,
      key: sessionKey,
      prompts: { full: fullPrompt, continuing: continuingPrompt },
      // The orchestrator's own copy, which is the one the dispatcher will read
      // when it exports the transcript for the container.
      hasTranscript: (sessionId) => hasTranscript(sessionId, { workspace }),
    });
    if (resumption.refusal) {
      // Said out loud with the reason, the way ./live-sessions logs the same
      // refusal: the turn runs either way, so a silent downgrade would show up
      // only as an agent that had forgotten the thread.
      console.log(
        `[Messaging] ${traceName}: not resuming session ${conversation.session_id} — ` +
          `${resumption.refusal}`
      );
    } else if (resumption.sessionId) {
      console.log(
        `[Messaging] ${traceName}: resuming session ${resumption.sessionId} — ` +
          `sending this message only, not the rendered thread`
      );
    }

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
      // The code channel this conversation *is*, when it is one: what lets the
      // session close itself from inside its own turn. The agent names no
      // channel — the dispatcher keeps this on the orchestrator and the broker
      // substitutes it — so a session can end itself and nothing else. Null
      // for every conversation that isn't a code channel, which cannot close
      // anything. See `AgentInput.sessionChannel` and MAT-182.
      sessionChannel: codeChannelFromExternalId(externalId) ?? undefined,
      // What the session puts in its pull requests' bodies, so GitHub's own
      // events say whose branch it is — see `sessionPrMarker`. Only a code
      // channel is a session a pull request can route back to.
      sessionMarker: codeChannelFromExternalId(externalId)
        ? sessionPrMarker(conversation.id)
        : undefined,
      identity: toRunIdentity(identity),
      // Both from the one resumption above, never picked separately.
      prompt: resumption.prompt,
      // The session this turn continues, or undefined for a fresh one. The
      // dispatcher carries the transcript out to the container from here; on
      // this machine `--resume` simply reads it. Undefined on a first turn,
      // and whenever the key or the transcript said no.
      sessionId: resumption.sessionId,
      // What to inject if this message turns out to land on a lane that is
      // already running a turn: the new message and its envelope, without the
      // rendered history `fullPrompt` carries for a cold run. The engine in
      // that container already holds the conversation. See
      // `AgentInput.steerPrompt` and MAT-177.
      steerPrompt: continuingPrompt,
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
    // Route into the conversation's live session. Both the prompt and the
    // session id are stripped: a live session is sent its prompt per turn, and
    // which session it continues is ./live-sessions' own decision, made from
    // the process it may still be holding rather than from the record a
    // one-shot `--resume` reads.
    const { prompt: _p, sessionId: _s, ...sessionLaunchInput } = launchInput;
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
      const turnPrompt = continuing ? continuingPrompt : fullPrompt;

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
      // refusal, an engine that wouldn't start, or (the usual case here) a
      // conversation on the ephemeral executor, whose agent process lives in a
      // container and is reached over the wire instead.
      //
      // Wait for this message's place in the lane queue before dispatching, so
      // two messages that arrived together reach the container in the order
      // they were said rather than in whatever order the event loop ran their
      // handlers. Released as soon as the run is dispatched (the dispatcher's
      // `onDispatched` hook), not when the turn ends — the next message should
      // get far enough to be steered into this turn.
      if (laneTicket) await awaitLane(laneTicket);
      result = await launcher.launch(launchInput);

      if (result.steered) {
        // The lane was mid-turn and this message was folded into that turn
        // (MAT-177). Same ownership rule as the live-session steer above: the
        // turn it joined settles once, in the handler that started it, and that
        // handler records the assistant turn and delivers the reply. Doing
        // either here would answer one turn twice.
        const note =
          `Added to the turn already running in this conversation's container ` +
          `lane. No separate run was launched.`;
        console.log(`[Messaging] ${traceName}: ${note}`);
        await finishSkipped(runId!, false, note);
        await completeTrace(traceId, { success: true });
        // Say so in the conversation. The 409 this replaces said nothing at
        // all, and "it went into the turn that's running" is the difference
        // between a person waiting and a person knowing they were heard. A
        // channel with a running indicator of its own is already saying it.
        delivered = await postNotice(STEERED_NOTICE, "steer notice");
        return { conversationId: conversation.id, profile, runId };
      }

      if (result.laneBusy) {
        // The lane was mid-turn and the message could not be added to it — the
        // turn was finishing, the injection was refused, the container is on an
        // older build. The floor: hold it and run it as this conversation's
        // next turn. Dropping it is the one unacceptable outcome, and dropping
        // it is exactly what used to happen here. See ./pending-turns.
        const note = `Held to run as this conversation's next turn: ${result.error}`;
        console.log(`[Messaging] ${traceName}: ${note}`);
        await finishSkipped(runId!, false, note);
        await completeTrace(traceId, { success: true });
        heldOwnMessage = true;
        // A held message is a turn still to run, so it keeps the conversation
        // busy until it has run or been given up on — even when the turn it is
        // waiting behind belongs to no handler in this process. Its own run
        // takes a hold before this one is released, so there is no gap.
        const releaseHeld = beginActivity(externalId);
        holdTurn(externalId, {
          label: `${traceName}: ${text.substring(0, 60)}`,
          run: async () => {
            try {
              return await handleInboundMessage(params, { replayOf: opts.replayOf });
            } finally {
              releaseHeld();
            }
          },
          expired: async (waitedMs) => {
            try {
              await replyFn(
                `I couldn't get this message to the turn that was running, and the ` +
                  `lane hasn't freed in ${Math.round(waitedMs / 60_000)} minutes. ` +
                  `Send it again when the session is idle:\n\n> ${text.substring(0, 300)}`
              );
            } finally {
              releaseHeld();
            }
          },
        });
        delivered = await postNotice(HELD_NOTICE, "held notice");
        return { conversationId: conversation.id, profile, runId };
      }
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
    // And the pair GitHub events route on — see refAfterRun for which
    // branches never count. Not fatal: the turn is done and answered.
    const ref = refAfterRun(conversation, result);
    if (ref) {
      await recordSessionRef(conversation.id, ref.repo, ref.branch, "run").catch((err) =>
        console.warn(`[Session] Could not record ${ref.repo}@${ref.branch}:`, err)
      );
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

    // The session this turn leaves behind, so the next one can continue it
    // instead of re-deriving the thread from a render of it. Stored with the
    // key it ran under — see ./session-resume for why that key is not simply
    // the one we launched with.
    //
    // After the reply nudge above, not alongside the executor and branch
    // writes: a nudge is a second `--resume` into the same conversation and
    // `result` is reassigned from its outcome, so recording the id earlier
    // would pin the next turn to the session this turn stopped using.
    //
    // Guarded on the session id rather than on `result.success`, and the
    // distinction matters: an id is only populated once an engine actually
    // ran, so a dispatch that was refused or never reached a container stores
    // nothing, while a turn that *ran* and failed stores the session it failed
    // in. That turn's history is real, and the next turn — often someone
    // saying "that didn't work" — is exactly the one that needs it.
    if (result.sessionId) {
      await updateSessionId(
        conversation.id,
        result.sessionId,
        sessionKeyForRecord(sessionKey, result)
      );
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
      const traceUrl = await traceUrlFor(traceId).catch(() => null);
      const traceLink = traceUrl ? `\n${traceUrl}` : "";
      await replyFn(rawText + traceLink);
      delivered = true;
    }

    // In "tool" mode nothing is sent from here: the agent's `reply()` recorded
    // what it actually sent, during the run. An unchanged assistant-turn count
    // therefore means the conversation heard nothing.
    if (deliveryMode === "tool") {
      const repliesAfter = countAssistantTurns(
        (await getConversationByExternalId(externalId))?.messages ?? []
      );
      delivered = repliesAfter > countAssistantTurns(conversation.messages);
    }

    // Make this class of failure audible. A run that failed *and said so* needs
    // nothing here — the person has the error. A run that failed and delivered
    // nothing is the silence this ticket is about, and the ledger row was its
    // only trace. Best-effort and throttled per conversation; see
    // ./inbound-failure-alerts.
    if (!result.success && !delivered) {
      await notifyInboundFailure({
        externalId,
        label: `${traceName} (${externalId})`,
        error: result.error ?? "the run failed without an error message",
      });
    } else if (delivered) {
      await noteInboundDelivery(externalId, `${traceName} (${externalId})`);
    }

    // Reflect the run's actual outcome — an API-layer failure returns no
    // rawText and populates `error`, and must not be recorded as a success.
    // (The owner is alerted about API-layer failures via the launcher wrapper.)
    // A configured capability that didn't connect goes on the trace by name and
    // reason, so "why couldn't it read the ticket?" is answerable after the
    // fact rather than only from the agent's own account (MAT-169).
    await completeTrace(traceId, {
      success: result.success,
      error: result.error,
      ...(result.capabilityFailures?.length
        ? { capabilityFailures: result.capabilityFailures }
        : {}),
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
      delivered = true;
    } catch {
      // Best effort
    }

    // Nothing reached the conversation, so nothing but a ledger row records
    // that this message existed. That is the failure mode MAT-177 is about,
    // and it is louder here than anywhere: the handler threw before it could
    // even say so.
    if (!delivered) {
      await notifyInboundFailure({
        externalId,
        label: `${traceName} (${externalId})`,
        error,
      }).catch(() => {});
    }

    throw err;
  } finally {
    // Give up this message's place in the lane queue, whatever happened. The
    // dispatcher's hook normally does it the moment the run is accepted; this
    // is the backstop for a message that never got that far, and is a no-op
    // when the ticket is already gone.
    if (laneTicket) releaseLane(laneTicket);
    // And run whatever was held behind this turn. The common reason a message
    // is held is that this very run was holding the lane, so this is the
    // prompt trigger; ./pending-turns also has a timer for the holder that
    // isn't a run in this process.
    if (laneOf && !heldOwnMessage) void drainPendingTurns(externalId);
    // Last, after the drain has (synchronously) started whatever was held, so
    // a held turn that starts now is counted before this one lets go.
    releaseActivity();
  }
}

