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

/**
 * A repo reference as it is stored on a session and matched against a webhook:
 * `owner/name`, with anything around it stripped off.
 *
 * Briefs name a repo in every shape people write it — a clone URL, a GitHub
 * page, a bare `owner/name`, sometimes with a `.git` on the end — and the thing
 * a webhook delivers is `repository.full_name`. So one shape is chosen and
 * everything is reduced to it. The case the caller gave is kept, since that is
 * what `list_sessions` and the portal show; matching is case-insensitive in SQL
 * (see `getSessionByRepoBranch`), which is how GitHub treats it.
 *
 * Returns undefined for anything that isn't recognizably one repo, rather than
 * guessing: a session with no repo recorded is a session a webhook won't match,
 * which is a dull failure. A session recorded against the *wrong* repo could
 * put one PR's review feedback into another's lane.
 */
export function normalizeRepo(input: string | undefined): string | undefined {
  const raw = (input ?? "").trim();
  if (!raw) return undefined;
  const path = raw
    // git@github.com:owner/name.git
    .replace(/^[a-z0-9._-]+@[^:]+:/i, "")
    // https://github.com/owner/name, with any /tree/..., /pull/... after it
    .replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
    .replace(/^[^/]*github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  const parts = path.split("/").filter(Boolean);
  if (parts.length < 2) return undefined;
  const [owner, name] = parts;
  const ok = /^[A-Za-z0-9._-]+$/;
  if (!ok.test(owner) || !ok.test(name)) return undefined;
  return `${owner}/${name}`;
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
// **Every session gets a code channel of its own**, ticket or not. A code
// channel is the better home for any session: Slack titles it, shows session
// status in it, takes every message in it as a turn with no @mention, and gives
// the person a stop button — and, the reason the default changed, it contains
// the session's noise instead of spraying it over whatever channel the work was
// asked in. A ticket is no longer the trigger; it is only the best *name* for
// the channel when there is one. See docs/SLACK-CODE.md.

/** A ticket key inside a tracker URL, e.g. `linear.app/matilda-ai/issue/MAT-161/...`. */
const TICKET_IN_URL = /\/issue\/([A-Za-z][A-Za-z0-9]*-\d+)/;

/** A bare ticket key, e.g. `MAT-161`. Upper case only: `Fix-2` is not a key. */
const TICKET_KEY = /\b([A-Z][A-Z0-9]{1,5})-(\d{1,6})\b/;

/**
 * Prefixes that match the shape of a ticket key but never are one. Without this
 * a brief whose *title* is "Fix the UTF-8 handling" or "Swap the GPT-4 call"
 * would open a channel titled after an encoding or a model.
 *
 * Scoping inference to the title and first line (see `detectTicket`) did not
 * retire this list: it removed the lookalikes a brief *cites* in passing, and
 * these are the ones people write in the subject line itself. The cost of a
 * miss either way is cosmetic — a channel named oddly, or one named for the
 * task — so this stays a short list of what actually turns up at the top of a
 * coding brief rather than an attempt at completeness. A caller that knows can
 * always pass `ticket` explicitly.
 */
const NOT_TICKET_PREFIXES = new Set([
  "AES", "API", "ASCII", "CSS", "CVE", "ES", "GPT", "HTML", "HTTP", "HTTPS",
  "IPV", "ISO", "JSON", "PR", "RFC", "RSA", "SHA", "SQL", "TLS", "UTF", "UTC",
]);

/**
 * The part of a brief that may name *this* session's ticket: the title, and the
 * brief's first line.
 *
 * The distinction that matters is **position and role**, not shape. A brief
 * states its subject at the top and cites related work in the body — "see
 * MAT-177 for the steering change", "related to MAT-99" — and a cited key is a
 * real ticket key that simply isn't this work's. Scanning the whole brief and
 * taking the first match read those citations as the session's identity, which
 * named a channel after somebody else's ticket and, when that ticket's channel
 * had been archived, cost the session its channel altogether.
 *
 * The *first non-empty* line, rather than the literal first line, so a brief
 * that opens with a blank line still has a subject. Deliberately not the
 * `firstLine` helper used for the channel name: that one tidies newlines away
 * and then cuts at the first sentence-ending period, keeping everything when
 * that period lands within the first 20 characters — so a brief beginning
 * "Fix 2." would widen the region back to the entire body and reintroduce
 * exactly this bug. Naming can afford a loose heuristic; identity cannot.
 */
function ticketRegion(input: { title?: string; task?: string }): string {
  const subject = (input.task ?? "").split(/\r?\n/).find((line) => line.trim().length > 0) ?? "";
  // Joined with a newline, never a space, so no key can be formed across the
  // seam out of a title's trailing `MAT` and a brief's leading `-161`.
  return `${input.title ?? ""}\n${subject}`;
}

/**
 * The ticket key a brief names as its own, if it names one.
 *
 * Only the title and the brief's first line are considered (`ticketRegion`); a
 * key deeper in the body is a citation and is ignored. A tracker URL anywhere
 * in that region wins over a bare key, since a brief that links the issue is
 * unambiguous about which one it is.
 *
 * A caller that knows better passes `ticket` to `open_session` explicitly,
 * which beats this entirely — see `decideSessionRoute`.
 */
export function detectTicket(input: { title?: string; task?: string }): string | undefined {
  const region = ticketRegion(input);
  const inUrl = TICKET_IN_URL.exec(region);
  if (inUrl) return inUrl[1].toUpperCase();
  const bare = TICKET_KEY.exec(region);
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
 *
 * Unticketed work is the common case now that every session gets a channel, and
 * the name then comes entirely from the brief's own first line — which is prose
 * someone typed, not a title they wrote. So it is tidied (see `tidy`) and always
 * falls back to something readable rather than to an empty string: Slack would
 * refuse one of those, and the whole session would drop to a thread over a
 * cosmetic detail.
 */
export function codeChannelName(opts: { ticket?: string; task: string; title?: string }): string {
  const summary = firstLine(opts.title ?? opts.task, opts.ticket);
  const prefix = opts.ticket ? `${opts.ticket}: ` : "";
  const room = CHANNEL_NAME_LIMIT - prefix.length;
  const trimmed = summary.length > room ? `${summary.slice(0, Math.max(0, room - 3)).trimEnd()}...` : summary;
  return `${prefix}${trimmed}`.trim() || "Coding session";
}

/**
 * Markup a brief's first line may carry that has no business in a channel title.
 *
 * A title is read, not parsed: backticks and asterisks around a symbol are
 * legible in Markdown and litter in a sidebar. Slack's own link syntax goes
 * first and separately — `<url|label>` keeps its label and a bare `<url>` is
 * dropped entirely, because a channel named half-way through a URL is worse
 * than one with the link left out (and the `.` in a hostname would otherwise
 * read as the end of the sentence). Underscores and hyphens are kept: they are
 * part of the identifiers people name.
 */
function tidy(text: string): string {
  return text
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/<([^<>|]*)\|([^<>]*)>/g, "$2")
    .replace(/<[^<>]*>/g, " ")
    .replace(/[`*#<>|]/g, "")
    .replace(/^\s*[-–—•\d.)\]]+\s+/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** The first sentence or line of a brief, with a leading ticket key removed. */
function firstLine(text: string, ticket?: string): string {
  let source = tidy(text ?? "");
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
 * channel instead of making another.
 *
 * **Ticketed work keys on the ticket**, so one ticket is one channel however
 * many times a session is opened for it — the property we want and would
 * otherwise have to enforce ourselves.
 *
 * **Unticketed work keys on a per-open nonce**, because the ticket's property is
 * the wrong one here: two ad-hoc sessions are two pieces of work and must not
 * collide into one channel, and anything derived from the brief's text *would*
 * collide — identically-worded briefs, or a second session on the same task
 * after `close_session` archived the first, which lands on an archived channel
 * and fails. A fresh key is also what keeps the one retry in ./sessions
 * idempotent (an origin-link refusal re-creates with the same key), which is
 * why this is never simply omitted: with no `session_id` at all, that retry can
 * leave two channels behind.
 */
export function codeChannelSessionId(opts: { ticket?: string; nonce?: string }): string {
  if (opts.ticket) return `caddie-${opts.ticket.toLowerCase()}`;
  return `caddie-adhoc-${(opts.nonce ?? "").toLowerCase() || "session"}`;
}

export type SessionRoute =
  | { kind: "code-channel"; ticket?: string; name: string; sessionId: string }
  | { kind: "thread" };

/**
 * Where a session opens: a code channel of its own, or a thread.
 *
 * **A code channel is the default**, ticket or not. It is the better home for a
 * session either way — Slack titles it, shows the session's status, needs no
 * @mention, has a stop button — and it keeps the session's traffic out of
 * whatever channel the work happened to be asked in, which is the thing a thread
 * got wrong. A ticket now decides only the channel's *name* and its idempotency
 * key, not whether there is a channel.
 *
 * The ticket comes from the explicit `ticket` argument first, and otherwise
 * from the title or the brief's first line only (`detectTicket`) — a key cited
 * further down the body belongs to related work, not to this session, and
 * taking it would name this channel after someone else's ticket and key its
 * idempotency to it.
 *
 * `codeChannel` is an explicit override in either direction, for a caller that
 * knows better: `false` forces a thread next to the asking conversation.
 *
 * `nonce` is the uniqueness for an unticketed channel's idempotency key — see
 * `codeChannelSessionId`. It is an argument rather than generated here so this
 * stays pure and testable; ./sessions passes a random one per open.
 */
export function decideSessionRoute(input: {
  task: string;
  title?: string;
  ticket?: string;
  codeChannel?: boolean;
  nonce?: string;
}): SessionRoute {
  const ticket =
    input.ticket?.trim().toUpperCase() || detectTicket({ title: input.title, task: input.task });
  const wanted = input.codeChannel ?? true;
  if (!wanted) return { kind: "thread" };
  return {
    kind: "code-channel",
    ...(ticket ? { ticket } : {}),
    sessionId: codeChannelSessionId({ ticket, nonce: input.nonce }),
    name: codeChannelName({ ticket, task: input.task, title: input.title }),
  };
}

/**
 * The message that opens a code channel. Shorter than a thread's seed post: the
 * channel needs no instructions about mentioning the bot (Slack delivers
 * everything said in a code channel) and Slack's own session indicator shows
 * when the agent is working.
 *
 * The unticketed wording is the common case now that every session gets a
 * channel. It opens on what the channel is for rather than on a key nobody can
 * look up, and the brief follows it — which is the right first screen for
 * someone Slack has just dropped into a brand-new channel.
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
 *
 * This path carries much more load now that every session tries for a channel,
 * so two of the explanations take `ticket`: without one there is no key a person
 * can reason about, and telling them "a channel already exists for this ticket"
 * when the session never had a ticket sends them looking for something that
 * isn't there.
 */
export function codeChannelRefusal(code: string | undefined, needed?: string, ticket?: string): string {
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
      return ticket
        ? `a code channel already exists for ${ticket} but this app can't see it — someone has to invite the bot back to it`
        : "a code channel already exists for that session id but this app can't see it — someone has to invite the bot back to it";
    case "invite_failed":
    case "open_failed":
      return ticket
        ? `Slack created the channel but couldn't finish setting it up; opening a session for ${ticket} again will return that channel rather than a second one`
        : "Slack created the channel but couldn't finish setting it up; this session has no ticket, so opening another one for the same work would make a second channel rather than returning this one — reopening this one in Slack is the better fix";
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
        return `the Slack app is missing the ${
          needed ?? "channels:manage / groups:write"
        } scope; add it and reinstall`;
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
