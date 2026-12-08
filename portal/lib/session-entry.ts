/**
 * Opening a session as its own conversation — the pure part.
 *
 * A coding session is not this install's agent with its tools removed: it is a
 * sub-agent on a repo, in a container, on its own profile (see
 * `harness/agent/CODING.md`). It therefore wants to *begin* as its own
 * conversation, pinned to that profile from birth, rather than a live thread
 * being switched to another executor at turn three — which would change the
 * capability set under the person using it, drop the live session and change how
 * replies are delivered, all mid-conversation.
 *
 * So: one Slack thread = one conversation = one container lane = one branch.
 *
 * Everything here is pure, so the rules (which profile may be opened, where a
 * reply has to be addressed, what the seed post says) are testable without a
 * Slack client or a database. The side effects live in ./sessions.
 */

import type { AgentConfig, ExecutorClass } from "@caddie/harness";

export type SessionProfileCheck =
  | { ok: true; profile: string; executor: ExecutorClass }
  | { ok: false; error: string };

/**
 * Resolve the profile a session will be opened on.
 *
 * A profile must be *declared* in `agent.json`. The launcher only warns about an
 * unknown profile and runs the base configuration instead, which is right for a
 * scheduled job (a typo shouldn't take the job down) and wrong here: the whole
 * point of the pre-registered conversation is that every later turn in the
 * thread runs on that profile, so a typo would silently create a thread of
 * full-capability assistant runs under a name that promised a sandbox.
 */
export function resolveSessionProfile(
  agent: Pick<AgentConfig, "profiles" | "executor">,
  name: string | undefined
): SessionProfileCheck {
  const known = Object.keys(agent.profiles ?? {});
  if (!name) {
    return {
      ok: false,
      error: `A profile is required to open a session. Declared profiles: ${known.join(", ") || "(none)"}`,
    };
  }
  const profile = agent.profiles?.[name];
  if (!profile) {
    return {
      ok: false,
      error: `Unknown profile "${name}". Declared profiles: ${known.join(", ") || "(none)"}`,
    };
  }
  return {
    ok: true,
    profile: name,
    executor: (profile.executor ?? agent.executor ?? "persistent") as ExecutorClass,
  };
}

/** The conversation key for a Slack thread, as the inbound handler builds it. */
export function sessionExternalId(channel: string, threadTs: string): string {
  return `slack:${channel}:${threadTs}`;
}

/**
 * Whether a person has to @mention the bot for their replies in this thread to
 * reach the agent.
 *
 * Slack delivers channel messages to this app only as `app_mention`
 * (`portal/slack-app-manifest.yml` subscribes to `app_mention`, `message.im`
 * and `message.mpim`), so in a channel every turn needs the mention, while in a
 * 1:1 DM every message already arrives. A session is far nicer in a DM for that
 * reason — but a channel session is still legitimate, so the seed post says
 * which kind of thread the person is in rather than the feature refusing one.
 *
 * Slack ids carry their kind in the first character: `D` is a 1:1 DM.
 */
export function requiresMention(channel: string): boolean {
  return !channel.startsWith("D");
}

/** A conversation title a person can find later in the portal's list. */
export function sessionTitle(task: string, given?: string): string {
  const source = (given ?? task).replace(/\s+/g, " ").trim();
  if (!source) return "Coding session";
  return source.length > 80 ? `${source.slice(0, 77)}...` : source;
}

/**
 * The message that opens the thread. It is also the session's "working on it":
 * the first turn is kicked off in the background, so this post is what stands in
 * the thread while a container cold-starts, clones and begins (MAT-165).
 */
export function seedPost(opts: {
  task: string;
  profile: string;
  requiresMention: boolean;
  /** A rendered Slack mention for the bot, e.g. `<@U123>`, when one is known. */
  mention?: string;
}): string {
  const who = opts.mention ?? "me";
  const how = opts.requiresMention
    ? `Reply in this thread and mention ${who} — in a channel Slack only delivers messages that mention the bot.`
    : `Reply in this thread to steer it.`;
  return [
    `*Coding session opened* — \`${opts.profile}\``,
    "",
    opts.task.trim(),
    "",
    `Working on the first turn now; it runs in a container, so give it a few minutes. ${how}`,
    `Every turn in this thread goes to this session, and its work lives on a branch.`,
  ].join("\n");
}

// --- Slack Code channels ---
//
// A session that belongs to a ticket gets its own Slack Code channel, named for
// the ticket; a session that doesn't gets a thread, as before. The reasoning is
// that a code channel is a durable, findable home for one piece of tracked work
// — Slack titles it, shows session status in it, and takes every message in it
// as a turn with no @mention — while an ad-hoc two-line fix shouldn't mint a
// channel (or a ticket number) to live in. See docs/SLACK-CODE.md.

/** A ticket key inside a tracker URL, e.g. `linear.app/matilda-ai/issue/MAT-161/...`. */
const TICKET_IN_URL = /\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/;

/** A bare ticket key, e.g. `MAT-161`. Upper case only: `Fix-2` is not a key. */
const TICKET_KEY = /\b([A-Z][A-Z0-9]{1,5})-(\d{1,6})\b/;

/**
 * Prefixes that match the shape of a ticket key but never are one. Without this
 * a brief mentioning `UTF-8` or `GPT-4` would open a channel titled after an
 * encoding. The cost of a miss either way is cosmetic — a channel named oddly,
 * or a session in a thread — so this is a short list of the ones that actually
 * turn up in a coding brief rather than an attempt at completeness. A caller
 * that knows can always pass `ticket` explicitly.
 */
const NOT_TICKET_PREFIXES = new Set([
  "AES", "API", "ASCII", "CSS", "CVE", "ES", "GPT", "HTML", "HTTP", "HTTPS",
  "IPV", "ISO", "JSON", "PR", "RFC", "RSA", "SHA", "SQL", "TLS", "UTF", "UTC",
]);

/**
 * The ticket key a brief names, if it names one. A tracker URL wins over a bare
 * key, since a brief that links the issue is unambiguous about which one it is.
 */
export function detectTicket(text: string): string | undefined {
  const inUrl = TICKET_IN_URL.exec(text ?? "");
  if (inUrl) return inUrl[1].toUpperCase();
  const bare = TICKET_KEY.exec(text ?? "");
  if (!bare) return undefined;
  if (NOT_TICKET_PREFIXES.has(bare[1])) return undefined;
  return `${bare[1]}-${bare[2]}`;
}

/** Slack has no documented cap on a code channel's display name; keep it legible. */
const CHANNEL_NAME_LIMIT = 80;

/**
 * The code channel's display name: the ticket, then what the work is. Slack
 * takes this as a free-form title (not a channel slug), so it keeps its spaces
 * and its case — `MAT-161: Broker the control API to cloud runs`.
 *
 * The ticket is stripped out of the summary when it already opens it, so the
 * key isn't printed twice.
 */
export function codeChannelName(opts: { ticket?: string; task: string; title?: string }): string {
  const summary = firstLine(opts.title ?? opts.task, opts.ticket);
  const prefix = opts.ticket ? `${opts.ticket}: ` : "";
  const room = CHANNEL_NAME_LIMIT - prefix.length;
  const trimmed = summary.length > room ? `${summary.slice(0, Math.max(0, room - 3)).trimEnd()}...` : summary;
  return `${prefix}${trimmed}` || "Coding session";
}

/** The first sentence or line of a brief, with a leading ticket key removed. */
function firstLine(text: string, ticket?: string): string {
  let source = (text ?? "").replace(/\s+/g, " ").trim();
  if (ticket) {
    source = source.replace(new RegExp(`^${ticket}\\s*[:\\-–—]?\\s*`, "i"), "").trim();
  }
  const stop = source.search(/[.\n]/);
  const line = stop > 20 ? source.slice(0, stop) : source;
  return line.trim();
}

/**
 * The `session_id` passed to `agents.conversations.create`, which Slack treats
 * as an idempotency key: a second create with the same one returns the existing
 * channel instead of making another. Keyed on the ticket, so one ticket is one
 * channel however many times a session is opened for it — which is the property
 * we want and would otherwise have to enforce ourselves.
 */
export function codeChannelSessionId(ticket: string): string {
  return `caddie-${ticket.toLowerCase()}`;
}

export type SessionRoute =
  | { kind: "code-channel"; ticket?: string; name: string; sessionId?: string }
  | { kind: "thread" };

/**
 * Where a session opens: a code channel of its own, or a thread.
 *
 * A ticket is the trigger, because it is the thing that makes the work worth a
 * durable, separately named home — and the channel can be titled after it. An
 * ad-hoc task stays a thread rather than minting a channel (and the DM thread
 * is also the frictionless one: no @mention needed).
 *
 * `codeChannel` is an explicit override in either direction, for a caller that
 * knows better than the brief's text does.
 */
export function decideSessionRoute(input: {
  task: string;
  title?: string;
  ticket?: string;
  codeChannel?: boolean;
}): SessionRoute {
  const ticket = input.ticket?.trim().toUpperCase() || detectTicket(`${input.title ?? ""} ${input.task}`);
  const wanted = input.codeChannel ?? !!ticket;
  if (!wanted) return { kind: "thread" };
  return {
    kind: "code-channel",
    ...(ticket ? { ticket, sessionId: codeChannelSessionId(ticket) } : {}),
    name: codeChannelName({ ticket, task: input.task, title: input.title }),
  };
}

/**
 * The message that opens a code channel. Shorter than a thread's seed post: the
 * channel needs no instructions about mentioning the bot (Slack delivers
 * everything said in a code channel) and Slack's own session indicator shows
 * when the agent is working.
 */
export function codeChannelSeedPost(opts: { task: string; profile: string; ticket?: string }): string {
  const what = opts.ticket ? `*Coding session for ${opts.ticket}* — \`${opts.profile}\`` : `*Coding session* — \`${opts.profile}\``;
  return [
    what,
    "",
    opts.task.trim(),
    "",
    "Working on the first turn now; it runs in a container, so give it a few minutes. Every message in this channel is a turn of this session — no mention needed — and its work lives on a branch.",
  ].join("\n");
}

/**
 * What to say when Slack refuses to create a code channel. The session still
 * opens — it falls back to a thread — so these are explanations rather than
 * errors, and each one names the thing a person would have to change.
 *
 * Codes are from `agents.conversations.create`; `undefined` covers a transport
 * failure that never reached Slack.
 */
export function codeChannelRefusal(code: string | undefined, needed?: string): string {
  switch (code) {
    case "feature_disabled":
      return "this app isn't authorized to create code channels — Slack Code has to be enabled for the workspace and for the installing user";
    case "missing_scope":
      return `the Slack app is missing the ${needed ?? "code_channels:manage"} scope; add it and reinstall`;
    case "not_allowed_token_type":
      return "code channels can only be created with a bot token";
    case "restricted_action":
    case "no_permission":
    case "access_denied":
      return "the workspace doesn't allow this app to create that kind of channel";
    case "channel_not_viewable":
      return "a channel already exists for this ticket but this app can't see it — someone has to invite the bot back to it";
    case "invite_failed":
    case "open_failed":
      return "Slack created the channel but couldn't finish setting it up; opening a session for the same ticket again will return that channel rather than a second one";
    case "ratelimited":
      return "Slack rate-limited the create call";
    case undefined:
      return "the create call didn't reach Slack";
    default:
      return `Slack refused it with \`${code}\``;
  }
}

/**
 * What to say when the person a code channel was opened for wasn't invited to
 * it. The cause decides what they should do, and they differ completely: a
 * missing scope needs a reinstall, a roster entry with no Slack id needs one
 * field filled in, and a channel that had an origin has already had its
 * author invited by Slack, so nothing may be wrong at all.
 *
 * `hadOrigin` is whether the channel was created with an origin link. When it
 * was, the person who asked is in the channel whatever this call came to, so
 * the warning must not tell them they can't see it.
 *
 * Codes are from `conversations.invite`, plus `no_slack_id` for the case where
 * the roster gave no id and the call was never made.
 */
export function codeChannelInviteProblem(
  code: string | undefined,
  needed: string | undefined,
  hadOrigin: boolean,
): string {
  const cause = ((): string => {
    switch (code) {
      case "no_slack_id":
        return "their roster entry has no Slack id, so there was nobody to invite — add it in the portal's team settings";
      case "missing_scope":
        return `the Slack app is missing the ${needed ?? "channels:manage"} scope; add it and reinstall`;
      case "cant_invite":
      case "cant_invite_self":
        return "Slack wouldn't accept the invite for that user";
      case "user_not_found":
        return "Slack doesn't know the id on their roster entry — check it in the portal's team settings";
      case "not_in_channel":
        return "the bot isn't in the channel it just made, so it can't invite anyone to it";
      case "ratelimited":
        return "Slack rate-limited the invite";
      case undefined:
        return "the invite call didn't reach Slack";
      default:
        return `Slack refused the invite with \`${code}\``;
    }
  })();
  // Slack invites the origin message's author when a channel is created with an
  // origin link, which is every channel opened from somebody's own message. So
  // an invite that failed usually changed nothing a person would notice.
  return hadOrigin
    ? `the explicit invite didn't go through (${cause}). Slack invites the origin message's author itself, so whoever asked for this session is most likely in the channel anyway — say it as a thing to check, not as a failure.`
    : `they could not be added to the channel, so they can't see it: ${cause}.`;
}

/**
 * The first github.com pull request URL in a block of text, canonicalized to
 * `https://github.com/<owner>/<repo>/pull/<number>`.
 *
 * A coding session opens its pull request inside its container, so the only
 * place the orchestrator ever learns the URL is the answer it is posting.
 * Slack accepts github.com alone for a code channel's PR link — GHES, GitLab
 * and Bitbucket are refused — so the pattern is deliberately narrow rather
 * than "any PR-looking link".
 */
export function pullRequestUrl(text: string): string | undefined {
  const match = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i.exec(text);
  if (!match) return undefined;
  const [, owner, repo, number] = match;
  return `https://github.com/${owner}/${repo}/pull/${number}`;
}
