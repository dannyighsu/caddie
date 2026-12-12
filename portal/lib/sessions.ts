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
 * The registration is also where the session's **first turn claims the lane**.
 * Registering the conversation was never quite enough: a message said in the
 * channel while this function was still posting, inviting and writing to the
 * database found that conversation, took a shorter path to the container, and
 * won — so the brief got the lane's 409 and was discarded, and the session ran
 * a first turn that had never been told what it was for (2026-12-08, MAT-177).
 * `claimLane` is synchronous and taken here, before the first turn is kicked
 * off, so the brief holds the first place in line and a message that arrives
 * meanwhile queues behind it. See ./lane-gate.
 *
 * Opening a code channel also has to keep the channel's own bootstrap out of
 * the channel's inbound path, because a code channel takes every message in it
 * as a turn. Two posts go in here (the opening brief, and Slack's own origin
 * context block) and both came back as turns until the guard in ./self-posts
 * existed — the context block attributed to the person who asked, and early
 * enough to create the conversation row itself and leave the session with no
 * profile and no run. So: the echo is expected before the channel is created,
 * the channel is muted from the moment it has an id until its session is
 * registered, and the registration is authoritative
 * (`registerSessionConversation`). See ./self-posts for the whole account.
 *
 * The rules live in ./session-entry, which is pure and tested. This file is the
 * part that talks to Slack, the database and the launcher.
 */

import {
  sendMessage,
  replyInThread,
  isSlackConfigured,
  getBotUserId,
  createCodeChannel,
  inviteToChannel,
  slackIdForMember,
  isOriginRefusal,
  channelState,
} from "./slack";
import {
  registerSessionConversation,
  getConversationByExternalId,
  appendMessages,
  getSetting,
  listCodeChannelConversations,
} from "./db";
import { getAgentConfig } from "./harness";
import { handleInboundMessage } from "./messaging";
import { portalIdentity, type UserId } from "./identity";
import {
  normalizeRepo,
  resolveSessionProfile,
  sessionExternalId,
  sessionTitle,
  requiresMention,
  seedPost,
  decideSessionRoute,
  codeChannelSeedPost,
  codeChannelRefusal,
  codeChannelInviteProblem,
  walkCodeChannelParts,
  gateExistingCodeChannel,
  isPersistentTitle,
  withPersistentMarker,
} from "./session-entry";
import { codeChannelExternalId } from "./slack-inbound";
import { archiveNow, deferArchive, persistentCloseRefusal } from "./session-close";
import {
  summarizeSession,
  sortByIdle,
  ticketFromChannelName,
  activeRunFor,
  type SessionRecord,
  type SessionSummary,
} from "./session-sweep";
import { runningRunsByExternalId } from "./job-ledger";
import { claimLane } from "./lane-gate";
import { beginBootstrap, endBootstrap, expectOriginEcho } from "./self-posts";
import { randomUUID } from "node:crypto";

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
  /**
   * The repo the session's work is on, as `owner/name` or any URL that names
   * one. Recorded on the conversation next to the branch, which is what lets a
   * GitHub review comment find this session again — on `(repo, branch)`, since
   * branch names collide across repos. Normalized by `normalizeRepo`; one that
   * isn't recognizably a repo is left unrecorded rather than guessed at.
   */
  repo?: string;
  /**
   * The ticket this session is for, e.g. `MAT-161`. Every session gets a code
   * channel either way; the ticket names it and keys its idempotency. Omitted,
   * it is inferred from the title or the brief's *first line* only — a key
   * cited in the body is another ticket's, not this one's. See `detectTicket`.
   */
  ticket?: string;
  /** Force a code channel (true) or a thread (false), whatever the brief says. */
  codeChannel?: boolean;
  /**
   * A standing session that never auto-closes — for a recurring job that sends
   * each run's work into one long-lived session. Recorded as a `[PERSISTENT]`
   * prefix on the title, which a title can also carry itself. See
   * `isPersistentTitle` in ./session-entry.
   */
  persistent?: boolean;
  /**
   * The message that asked for this session, when there is one. Linked as the
   * new channel's origin, which is what gets its author invited and what lets
   * the closing report be shared back there.
   */
  origin?: { channel: string; messageTs: string };
}

export type OpenSlackSessionResult =
  | {
      success: true;
      /** `thread` in a conversation thread, `code-channel` in a channel of its own. */
      kind: "thread" | "code-channel";
      conversationId: string;
      channel: string;
      /** The seed post's timestamp. In a code channel the conversation is the channel, not this thread. */
      threadTs: string;
      externalId: string;
      profile: string;
      executor: string;
      /** The repo recorded on the session, when the brief named one. */
      repo?: string;
      /** Whether the session is persistent (its title carries `[PERSISTENT]`). */
      persistent: boolean;
      requiresMention: boolean;
      /** Code channel only: its display name, the ticket it is for, and who was invited. */
      channelName?: string;
      ticket?: string;
      invited?: boolean;
      /** Set when the explicit invite didn't go through, saying why and what it means. */
      inviteProblem?: string;
      /** Set when a code channel was wanted but couldn't be created, and why. */
      fellBackToThread?: string;
    }
  | {
      success: false;
      error: string;
      /**
       * Set when the ticket's channel already has a live session. Final: it is
       * not a reason to fall back to a thread, since the caller asked for that
       * ticket's session and one exists — `message_session` is how to reach it.
       */
      liveSession?: { conversationId: string; channel: string };
    };

/**
 * The result of one attempt at a code channel, plus the one outcome that is
 * neither success nor failure: Slack's idempotency key returned a channel that
 * has been archived, so this part of the ticket is spent and the next one is
 * worth trying. `archived` carries the channel it was, for the log and for the
 * explanation if every part turns out to be archived.
 */
type CodeChannelOutcome = OpenSlackSessionResult | { success: false; archived: string; error: string };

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
  if (!(await isSlackConfigured())) {
    return { success: false, error: "Slack is not configured (Settings → Slack)" };
  }
  if (!input.task?.trim()) {
    return { success: false, error: "A task is required: it is the session's first turn." };
  }
  // `persistent: true` is recorded on the title, the one place every reader
  // looks — so it has to be there before the title names the channel and the
  // conversation. With no title given, the task stands in for it, as it would.
  if (input.persistent === true) {
    input = { ...input, title: withPersistentMarker(input.title ?? input.task) };
  }

  const agent = await getAgentConfig();
  const check = resolveSessionProfile(agent, input.profile);
  if (!check.ok) return { success: false, error: check.error };

  const repo = await canonicalRepo(normalizeRepo(input.repo));
  if (input.repo && !repo) {
    console.warn(`[Sessions] "${input.repo}" isn't a repo reference; opening the session without one`);
  }

  // Every session gets a code channel of its own, ticket or not; a thread is
  // what `codeChannel: false` asks for. A code channel that can't be created is
  // a reason to fall back, not to fail: the session still opens, in a thread,
  // and says why. That fall-back now carries every session's worth of load
  // rather than only the ticketed ones, so it has to stay correct with no ticket
  // to name.
  //
  // The nonce is the idempotency key for an unticketed channel (see
  // `codeChannelSessionId`): unique per open, so two ad-hoc sessions never
  // collide into one channel, and stable across the one retry below.
  const nonce = randomUUID().slice(0, 12);
  const route = decideSessionRoute({
    task: input.task,
    title: input.title,
    ticket: input.ticket,
    codeChannel: input.codeChannel,
    nonce,
  });
  let fellBackToThread: string | undefined;
  if (route.kind === "code-channel") {
    const opened = await openCodeChannelSession({
      input,
      ticket: route.ticket,
      nonce,
      profile: check.profile,
      executor: check.executor,
      repo,
    });
    if (opened.success) return opened;
    // A live session already holds the ticket's channel: refused, not degraded.
    // A thread would be a second session for the same ticket beside the first.
    if (opened.liveSession) return opened;
    fellBackToThread = opened.error;
    console.warn(`[Sessions] No code channel for ${route.ticket ?? route.name}: ${opened.error}`);
  }

  // Only the thread route needs a channel to post into: a code channel is
  // created, not chosen, so an install with no default channel can still open a
  // session — which is every session now, unless Slack refuses the channel or
  // the caller asked for a thread.
  let channel = input.channel;
  if (!channel) {
    const defaultChannel = await getSetting<{ channelId: string }>("default_slack_channel");
    channel = defaultChannel?.channelId;
  }
  if (!channel) {
    return {
      success: false,
      error:
        "No Slack channel given and no default configured" +
        (fellBackToThread ? `, and no code channel either: ${fellBackToThread}` : ""),
    };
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
  // Registered as the authority, as the code-channel path is: the seed post
  // that names this thread was made a line ago, so a row already under this key
  // is something that raced us rather than a conversation worth preserving.
  const externalId = sessionExternalId(channel, threadTs);
  const title = sessionTitle(input.task, input.title);
  const conversation = await registerSessionConversation({
    externalId,
    title,
    profile: check.profile,
    ...(repo && { repo }),
  });

  // The brief's place in the lane queue, taken synchronously — no `await`
  // between the conversation existing and this — so a reply that arrives while
  // the rest of this function runs queues behind the opening turn instead of
  // racing it to the container. See ./lane-gate.
  const laneTicket = claimLane(conversation.id);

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
  }, { laneTicket }).catch(async (err) => {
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
    kind: "thread",
    conversationId: conversation.id,
    channel,
    threadTs,
    externalId,
    profile: check.profile,
    executor: check.executor,
    ...(repo && { repo }),
    persistent: isPersistentTitle(title),
    requiresMention: mustMention,
    ...(fellBackToThread && { fellBackToThread }),
  };
}

/**
 * Open the session in a Slack Code channel of its own.
 *
 * The channel is a better home than a thread for any session, which is why it
 * is now the default rather than a ticket's privilege: Slack titles it, shows
 * the agent's session status in it, takes every message in it as a turn with no
 * @mention, gives the person a stop button, and keeps the session's traffic out
 * of the channel the work was asked in. The portal already handles all of that for a channel *Slack* opens
 * (see ./slack-handler) — the only new thing here is opening one ourselves and
 * pinning its conversation to the session's profile before the first turn, as
 * the thread path does.
 *
 * A ticket's channel is **walked by part**. Its idempotency key means a second
 * session for `MAT-161` is handed the channel the first one used, which is the
 * property we want right up until `close_session` archived it: Slack refuses the
 * opening post into an archived channel, and no call available to a bot token
 * reopens one (see `codeChannelAttempt`). So an archived channel is not a
 * failure, it is the signal to try `MAT-161 (part 2)` — a channel of its own for
 * genuinely reopened work, with its own conversation, branch and history. The
 * walk starts at part 1 every time rather than from anything we store, because
 * Slack's idempotency table is the only honest record of which parts exist.
 *
 * Failure returns a reason rather than throwing: the caller falls back to a
 * thread, which is worse but still a working session.
 */
async function openCodeChannelSession(opts: {
  input: OpenSlackSessionInput;
  ticket?: string;
  /** Uniqueness for an unticketed channel's idempotency key; stable across retries. */
  nonce: string;
  profile: string;
  executor: string;
  /** Normalized `owner/name`, or undefined when the brief named no repo. */
  repo?: string;
}): Promise<OpenSlackSessionResult> {
  const { input, ticket, nonce } = opts;

  const walked = await walkCodeChannelParts(
    { task: input.task, title: input.title, ticket, nonce },
    async (target) => {
      const outcome = await attemptCodeChannel({ ...opts, ...target });
      if (!("archived" in outcome)) return { kind: "done", result: outcome };
      console.warn(
        `[Sessions] Code channel for ${ticket} part ${target.part} is archived (${outcome.archived}); trying the next part`,
      );
      return { kind: "archived", channel: outcome.archived };
    },
  );
  return walked.kind === "done" ? walked.result : { success: false, error: walked.error };
}

/**
 * One attempt at a channel: create it, and open the session in it.
 *
 * `archived` on the way out is the one outcome the caller retries — Slack handed
 * back an existing channel that has been archived, so this part is spent and the
 * next one is worth trying. Every other failure is final and already carries the
 * prose the session's thread fallback will quote.
 */
async function attemptCodeChannel(opts: {
  input: OpenSlackSessionInput;
  name: string;
  ticket?: string;
  /** Which of the ticket's channels this is; 1 for its first. */
  part: number;
  /**
   * Slack's idempotency key for the create call. Always set — derived from the
   * ticket and part, or from a per-open nonce when there is no ticket — because
   * the retry below re-creates with it, and a retry with no key can leave two
   * channels.
   */
  sessionId: string;
  profile: string;
  executor: string;
  repo?: string;
}): Promise<CodeChannelOutcome> {
  const { input, name, ticket, sessionId } = opts;

  // Slack renders the origin link as a message *in the new channel*, quoting the
  // asking message and attributed to its author — so it is expected here, before
  // the create call, rather than recognized afterwards. The echo can be in
  // flight before `created.channelId` exists, which is the one race the
  // channel-scoped mute below cannot close on its own. See ./self-posts.
  expectOriginEcho(input.origin);

  // The origin link is what gets the requester invited (Slack invites the origin
  // message's author itself) and what lets the closing report be shared back on
  // that message. Slack refuses some origins — an externally shared channel, for
  // one — so a refusal that names the origin is retried without it.
  let created = await createCodeChannel({ name, sessionId, origin: input.origin });
  if (!created.ok && isOriginRefusal(created.code)) {
    console.warn(`[Sessions] Origin link refused (${created.code}); creating "${name}" without one`);
    created = await createCodeChannel({ name, sessionId });
  }
  if (!created.ok) {
    return { success: false, error: codeChannelRefusal(created.code, created.needed, ticket) };
  }
  const channel = created.channelId;

  // Mute the channel synchronously — no `await` between learning its id and
  // this — so anything Slack has already written into it loses the race instead
  // of winning it. Lifted once the session's conversation is registered and its
  // lane claimed, below; it also expires on its own, so a failed open costs a
  // couple of muted minutes rather than a permanently deaf channel.
  beginBootstrap(channel);
  try {
    // A ticket's key hands back its channel when one exists, and that channel
    // may hold a live session. Decided before anything is posted, registered or
    // queued, because each of those is a change to that session: registration
    // would overwrite its profile, title and repo, and the brief would run as
    // its next turn (2026-12-10, MAT-179). Checked inside the mute, so a row
    // found here existed before this open — nothing said in the channel since
    // the create call can have written one. See `decideExistingCodeChannel`.
    const gate = await gateExistingCodeChannel(
      { channel, ticket, part: opts.part },
      { findConversation: getConversationByExternalId, channelState }
    );
    if (gate.kind === "archived") {
      return {
        success: false,
        archived: channel,
        error: `the code channel for ${ticket ?? "this session"} (${channel}, part ${opts.part}) is archived`,
      };
    }
    if (gate.kind === "live") {
      console.warn(`[Sessions] Refused to open over the live session ${gate.conversationId} in ${channel}`);
      return {
        success: false,
        error: gate.error,
        liveSession: { conversationId: gate.conversationId!, channel },
      };
    }
    return await finishCodeChannelSession({ ...opts, channel });
  } finally {
    endBootstrap(channel);
  }
}

/**
 * The rest of opening a code channel, with the channel muted for its duration.
 * Split out so `beginBootstrap`/`endBootstrap` wrap every path out of it,
 * including the failure returns — a channel left muted by an early return would
 * swallow the person's first real message.
 */
async function finishCodeChannelSession(opts: {
  input: OpenSlackSessionInput;
  name: string;
  ticket?: string;
  part: number;
  profile: string;
  executor: string;
  repo?: string;
  channel: string;
}): Promise<CodeChannelOutcome> {
  const { input, name, ticket, part, profile, executor, repo, channel } = opts;

  // The opening post goes in before anyone is invited, because it is also how we
  // learn whether this channel is usable: the idempotency key can hand back a
  // channel `close_session` archived, and Slack refuses a post into one. Posting
  // first means a channel we are about to abandon for the next part costs no
  // invite, and the person is only pulled into a channel that already has the
  // brief in it to read.
  const body = codeChannelSeedPost({ task: input.task, profile, ticket, part });
  let threadTs: string | undefined;
  try {
    threadTs = await sendMessage(channel, body);
  } catch (err) {
    // An archived channel is the commonest cause by far, and it is not a
    // failure: `close_session` archived the previous session for this ticket, so
    // the caller moves on to the ticket's next part. Everything else is final.
    const code = (err as { data?: { error?: string } }).data?.error;
    console.error(`[Sessions] Could not post into code channel ${channel}:`, code ?? err);
    if (code === "is_archived") {
      // The prose a person reads is the walk's, once it knows whether any part
      // was usable (`walkCodeChannelParts`); this one only ever shows up if that
      // outcome is read as a plain failure.
      return {
        success: false,
        archived: channel,
        error: `the code channel for ${ticket ?? "this session"} (${channel}, part ${part}) is archived`,
      };
    }
    return {
      success: false,
      error: `Slack created the channel but refused the opening post with \`${code ?? "an unknown error"}\``,
    };
  }
  if (!threadTs) {
    return { success: false, error: "Slack created the channel but returned no timestamp for the opening post" };
  }

  // Slack invites the bot as part of creation, and the origin author if there
  // was an origin. Neither covers the person this session is *for*, so invite
  // them explicitly; `already_in_channel` comes back as success.
  const memberSlackId = slackIdForMember(input.portalOwner);
  const invite: { ok: boolean; code?: string; needed?: string } = memberSlackId
    ? await inviteToChannel(channel, [memberSlackId])
    : { ok: false, code: "no_slack_id" };
  // Why it failed is carried out to the caller rather than flattened to a
  // boolean: the agent tells the person what to do about it, and the causes
  // need different things done.
  const inviteProblem = invite.ok
    ? undefined
    : codeChannelInviteProblem(invite.code, invite.needed, Boolean(input.origin));
  if (inviteProblem) {
    console.warn(`[Sessions] Could not add ${input.portalOwner} to ${channel}: ${inviteProblem}`);
  }

  // The channel *is* the conversation (codeChannelRoute), so register it under
  // the channel's own key. Pinning the profile here is what makes every later
  // message in the channel run the session's profile rather than
  // the code channel profile in Settings → Slack, the install's default for a channel
  // Slack opened and knows nothing about this one.
  // Written as the authority, not adopted: we created this channel moments ago,
  // so a row already there is the artifact of a message that raced us, and
  // keeping its title and its empty profile is what left a session unpinned and
  // unrun. See `registerSessionConversation`.
  const externalId = codeChannelExternalId(channel);
  const title = sessionTitle(name, input.title);
  const conversation = await registerSessionConversation({
    externalId,
    title,
    profile,
    ...(repo && { repo }),
  });

  // Synchronously, as in the thread path: this is a channel the person can
  // already see and type in, and everything below here awaits. The brief holds
  // the lane's first turn from the moment its conversation exists.
  const laneTicket = claimLane(conversation.id);

  await appendMessages(conversation.id, [
    { role: "assistant", content: body, timestamp: new Date().toISOString() },
  ]);

  // The first turn, in the background, exactly as the thread path does it. The
  // channel's status is not set here: `handleInboundMessage` holds the
  // conversation's turn for as long as it runs, and ./conversation-activity
  // shows the channel `processing` until the last hold on it goes — this turn,
  // a message said in the channel meanwhile, or one held behind it. Setting it
  // back to `active` from here, when this turn alone ended, is what showed a
  // channel idle for the half hour a later turn still had to run.
  void handleInboundMessage({
    text: input.task,
    externalId,
    traceName: "slack-session-open",
    identity: portalIdentity(input.portalOwner),
    traceMetadata: { channel, profile, ...(ticket && { ticket }), ...(part > 1 && { codeChannelPart: String(part) }) },
    context: { originChannel: "slack" },
    deliveryMode: "auto",
    quiet: true,
    replyFn: async (text) => {
      // Top-level, as Slack's code channel guidance asks.
      await sendMessage(channel, text);
    },
  }, { laneTicket })
    .catch(async (err) => {
      const error = err instanceof Error ? err.message : String(err);
      console.error(`[Sessions] First turn failed for ${externalId}:`, error);
      try {
        await sendMessage(channel, `The session's first turn failed: ${error}`);
      } catch {
        // Best effort.
      }
    });

  console.log(
    `[Sessions] Opened ${profile} session in code channel ${channel} ("${name}") -> ${conversation.id}`,
  );

  return {
    success: true,
    kind: "code-channel",
    conversationId: conversation.id,
    channel,
    threadTs,
    externalId,
    profile,
    executor,
    ...(repo && { repo }),
    persistent: isPersistentTitle(title),
    // Slack delivers every message in a code channel, mention or not.
    requiresMention: false,
    channelName: name,
    ...(ticket && { ticket }),
    invited: invite.ok,
    ...(inviteProblem && { inviteProblem }),
  };
}

/**
 * The code-channel sessions that are still open, so the agent can sweep the
 * finished ones.
 *
 * `close_session` is a deliberate call and Slack archives nothing by itself, so
 * without something that *lists* them there is no way for the agent to notice a
 * channel it has forgotten — and the channels it forgets are exactly the ones a
 * PR-driven trigger can never catch, because they produced no PR to fire on.
 *
 * This reports facts and decides nothing. Whether a session is finished means
 * reading its PR and its last few turns, which is the agent's job; what it
 * cannot do without this is find out which sessions exist. The rules for reading
 * a conversation row are in ./session-sweep, pure and tested.
 *
 * Two cross-checks against Slack, both of which can only narrow the list:
 *
 * - **Archived channels are dropped** (unless asked for). A channel somebody
 *   closed is not an open session, and offering to close it again is noise.
 * - **A channel Slack says is not a code channel is dropped.** The external-id
 *   shape is ours; `record_type` is Slack's, and it is the authority on what can
 *   actually be archived.
 *
 * A channel that can't be read at all is **kept**, with `slackUnknown`. A
 * transient `conversations.info` failure must not make a real stalled session
 * vanish from the report — that is the failure this exists to prevent.
 *
 * One cross-check that can only *add* information: the ledger is asked which of
 * these conversations has a turn executing right now, and the answer goes on the
 * summary as `activeRun`. Without it the report could not distinguish a session
 * part-way through a long first turn from one whose container never picked it up
 * — both show `profile`/`executor`/`branch` null, because all three are written
 * when a run finishes. A ledger that can't be reached degrades to the old
 * behaviour rather than failing the call: no `activeRun` on any session, which
 * is what the report said before this existed.
 */
export async function listSlackSessions(input: {
  minIdleDays?: number;
  includeArchived?: boolean;
} = {}): Promise<{
  success: boolean;
  error?: string;
  count?: number;
  sessions?: (SessionSummary & { slackUnknown?: true; isArchived?: true })[];
}> {
  if (!(await isSlackConfigured())) return { success: false, error: "Slack is not configured (Settings → Slack)" };

  const now = new Date();
  const rows = await listCodeChannelConversations();
  const summaries = rows
    .map((row) => summarizeSession(row as unknown as SessionRecord, now))
    .filter((s): s is SessionSummary => s !== null);

  // Filter on idle age before asking Slack about each one: a sweep for the
  // week-old ones shouldn't spend a `conversations.info` on every session the
  // install has ever opened.
  const candidates = sortByIdle(summaries, input.minIdleDays ?? 0);

  const sessions: (SessionSummary & { slackUnknown?: true; isArchived?: true })[] = [];
  for (const session of candidates) {
    const state = await channelState(session.channel);
    if (!state) {
      sessions.push({ ...session, slackUnknown: true });
      continue;
    }
    if (!state.isCodeChannel) continue;
    if (state.isArchived && !input.includeArchived) continue;
    sessions.push({
      ...session,
      ...(state.name && { channelName: state.name }),
      ...(state.name && ticketFromChannelName(state.name) && { ticket: ticketFromChannelName(state.name)! }),
      ...(state.isArchived && { isArchived: true as const }),
    });
  }

  // Asked once for the whole report, and only for the sessions that survived
  // the filters above. A ledger failure must not cost the caller the list:
  // every other field is already gathered, and `activeRun` is additive.
  //
  // A session that calls this from inside its own code channel sees itself
  // marked active, which is the true answer and not filtered out: the run
  // asking is a turn executing in that conversation.
  let running = new Map<string, { id: string; created_at: string }>();
  try {
    running = await runningRunsByExternalId(
      sessions.map((s) => codeChannelExternalId(s.channel))
    );
  } catch (err) {
    console.error(`[Sessions] Could not read in-flight runs for the session list:`, err);
  }

  return {
    success: true,
    count: sessions.length,
    sessions: sessions.map((s) => {
      const active = activeRunFor(running.get(codeChannelExternalId(s.channel)), now);
      return active ? { ...s, activeRun: active } : s;
    }),
  };
}

/**
 * The name GitHub knows `repo` by now, or `repo` as given when it can't say.
 *
 * Sessions were recorded as `MatildaAI/caddie`, a name that has never existed
 * (the repo is `dannyighsu/caddie`), so every pair learned from a finished turn
 * named a repo no webhook would ever mention. Asking GitHub once at open costs
 * one cached GET and fixes the case and a rename for free. A name GitHub
 * doesn't know is kept, with a warning, rather than refused: the portal's
 * token is optional and may not see a private repo the session's can. Routing
 * no longer depends on it being right in any case — a pull request's marker
 * names its own repo (see ./github-handler).
 */
async function canonicalRepo(repo: string | undefined): Promise<string | undefined> {
  if (!repo) return undefined;
  try {
    const { currentRepoName } = await import("./github");
    const current = await currentRepoName(repo);
    if (current) {
      if (current !== repo) console.log(`[Sessions] Recording ${repo} as ${current}, GitHub's name for it`);
      return current;
    }
    console.warn(
      `[Sessions] GitHub doesn't know ${repo} (or the portal's token can't see it); ` +
        `recording it as given`
    );
  } catch (err) {
    console.warn(`[Sessions] Could not check ${repo} with GitHub; recording it as given:`, err);
  }
  return repo;
}

/**
 * Close a finished session's code channel: post the closing report, then
 * archive, sharing that report back on the message the session was asked for.
 *
 * Slack never archives a code channel itself, so a finished one sits in
 * everybody's sidebar until something does. Nothing detects "the PR merged" —
 * so this is a deliberate call by whoever decides the work is done, not an
 * automatic close.
 *
 * **Two callers, one of which is the session itself.** The agent running the
 * session closes it from inside its own turn (MAT-182), and then `deferArchive`
 * is set: the report goes up now and the archive waits until the turn's own
 * answer has been delivered into the channel, because that delivery happens
 * after the run ends and cannot land in an archived channel (./session-close).
 * The orchestrator's own call leaves it unset and archives immediately — it is
 * the override for a session that died without closing itself, and there is
 * nothing left to deliver.
 *
 * **A persistent session is refused** (`persistentCloseRefusal`), by either
 * caller, unless `force` is passed because a person asked for that close. It
 * is a standing session for a recurring job and its PRs merging is not its end.
 *
 * Either way, once the channel is archived the session's lane loses its saved
 * disk state (./lane-discard) — `flushArchive` on the deferred path, `archiveNow`
 * on the immediate one, both in ./session-close. Best-effort; the close never waits on its outcome.
 *
 * The conversation row is left alone — the channel's history and the session's
 * transcript stay readable in Slack and in the portal — but it is not a
 * conversation anything will resume: this app cannot unarchive a channel, so
 * work that starts again on the ticket opens the ticket's *next* channel
 * (`walkCodeChannelParts`), as its own session with its own branch.
 */
export async function closeSlackSession(input: {
  channel: string;
  summary?: string;
  deferArchive?: boolean;
  /** Close a persistent session anyway — a person asked for it. See ./session-close. */
  force?: boolean;
}): Promise<{
  success: boolean;
  error?: string;
  summaryPosted?: boolean;
  archiveDeferred?: boolean;
  /** Set when the close was refused because the session is persistent. */
  persistent?: true;
}> {
  if (!(await isSlackConfigured())) return { success: false, error: "Slack is not configured (Settings → Slack)" };
  // Before anything is posted: a refused close must leave no closing report
  // behind in a channel that is staying open.
  const refusal = await persistentCloseRefusal(input.channel, { force: input.force });
  if (refusal) {
    return {
      success: false,
      error: refusal.error,
      summaryPosted: false,
      // Only when the row says so — a failed lookup refuses too, but is no
      // finding about the session, and the tools read this as one.
      ...(refusal.persistent && { persistent: true as const }),
    };
  }
  let summaryTs: string | undefined;
  if (input.summary?.trim()) {
    summaryTs = await sendMessage(input.channel, input.summary);
  }
  if (input.deferArchive) {
    const deferred = await deferArchive(input.channel, summaryTs);
    return { success: true, summaryPosted: !!summaryTs, archiveDeferred: deferred };
  }
  const archived = await archiveNow(input.channel, summaryTs);
  if (!archived.ok) {
    return {
      success: false,
      error: `Slack refused the archive with \`${archived.code ?? "no code"}\``,
      summaryPosted: !!summaryTs,
    };
  }
  console.log(`[Sessions] Archived code channel ${input.channel}`);
  return { success: true, summaryPosted: !!summaryTs };
}
