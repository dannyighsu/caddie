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
 * (see `getSessionByRef`), which is how GitHub treats it.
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

/**
 * The title marker that makes a session **persistent**: `[DO NOT CLOSE]` at the
 * start of its title, case-insensitive, or right after the ticket prefix
 * `codeChannelName` puts there (`MAT-161: [DO NOT CLOSE] ...`).
 *
 * A persistent session is a standing one — a recurring job sends each run's
 * work into it as a `message_session` turn, and each run produces its own pull
 * request — so a merged PR is not the end of it, and `close_session` refuses it
 * without `force`. The durable record is the `persistent` column on the
 * conversation (./db), written when the session is registered: from
 * `open_session`'s `persistent` parameter, or from this marker on the title.
 * The marker is the human-visible half — what a person names a standing session
 * so the sidebar says so — and is read once, at registration (and by the
 * one-time backfill in ./db, whose SQL pattern mirrors this one), not on every
 * read.
 *
 * What it becomes downstream: the conversation row keeps the title verbatim
 * (`[DO NOT CLOSE] nightly-fix ...`), which is why the row is what's read. The
 * Slack channel name does not: Slack slugs a Code channel's name, so the
 * brackets go and the name comes back as `do-not-close-nightly-fix-...`.
 */
export const DO_NOT_CLOSE_MARKER = "[DO NOT CLOSE]";

const DO_NOT_CLOSE_RE = /^(?:[A-Z]{2,10}-\d{1,6}(?: \(part \d+\))?: )?\[do not close\]/i;

/** Whether a session title carries the `[DO NOT CLOSE]` marker. See `DO_NOT_CLOSE_MARKER`. */
export function hasDoNotCloseMarker(title: string | null | undefined): boolean {
  if (!title) return false;
  return DO_NOT_CLOSE_RE.test(title.replace(/\s+/g, " ").trim());
}

/**
 * Whether a session being registered is persistent: asked for explicitly
 * (`open_session`'s `persistent: true`, the preferred route), or titled with
 * the marker. Either is enough; `persistent: false` does not undo a marker a
 * person put in the title, since the title is what everyone else reads.
 */
export function isPersistentSession(input: { persistent?: boolean; title?: string | null }): boolean {
  return input.persistent === true || hasDoNotCloseMarker(input.title);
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
 * A second or later channel for one ticket says so — `MAT-161 (part 2): ...`.
 * See `codeChannelAttempt` for why a ticket ends up with more than one.
 *
 * Unticketed work is the common case now that every session gets a channel, and
 * the name then comes entirely from the brief's own first line — which is prose
 * someone typed, not a title they wrote. So it is tidied (see `tidy`) and always
 * falls back to something readable rather than to an empty string: Slack would
 * refuse one of those, and the whole session would drop to a thread over a
 * cosmetic detail.
 */
export function codeChannelName(opts: { ticket?: string; task: string; title?: string; part?: number }): string {
  const summary = firstLine(opts.title ?? opts.task, opts.ticket);
  const prefix = opts.ticket ? `${opts.ticket}${partSuffix(opts.part)}: ` : "";
  const room = CHANNEL_NAME_LIMIT - prefix.length;
  const trimmed = summary.length > room ? `${summary.slice(0, Math.max(0, room - 3)).trimEnd()}...` : summary;
  return `${prefix}${trimmed}`.trim() || "Coding session";
}

/**
 * ` (part 2)` for a ticket's second or later channel, and nothing at all for its
 * first. See `codeChannelAttempt` for why a ticket gets more than one.
 *
 * It follows the key rather than being folded into it, so `ticketFromChannelName`
 * in ./session-sweep still reads `MAT-161` off the name: the sweep, the closing
 * report and `list_sessions` all name a ticket, and all of them mean the ticket
 * rather than which of its channels this is.
 */
function partSuffix(part: number | undefined): string {
  return part !== undefined && part > 1 ? ` (part ${part})` : "";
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
 * **Ticketed work keys on the ticket and the part**, so one ticket is one
 * *live* channel however many times a session is opened for it — the property
 * we want and would otherwise have to enforce ourselves. Part 1 keys on the
 * ticket alone, so the key an install has already used doesn't change under it;
 * reopening work whose channel has been archived moves to part 2 and a channel
 * of its own (`codeChannelAttempt`).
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
export function codeChannelSessionId(opts: { ticket?: string; nonce?: string; part?: number }): string {
  if (opts.ticket) {
    const part = opts.part !== undefined && opts.part > 1 ? `-part-${opts.part}` : "";
    return `caddie-${opts.ticket.toLowerCase()}${part}`;
  }
  return `caddie-adhoc-${(opts.nonce ?? "").toLowerCase() || "session"}`;
}

/**
 * How many channels one ticket may have.
 *
 * Reopening a ticket's work walks parts upwards from 1 until it reaches one that
 * isn't archived (./sessions), and each step costs a create-and-post round trip,
 * so the walk is bounded. A ticket that has honestly been through this many
 * closed sessions is telling us something, and the thread fallback is still
 * there at the end of it.
 */
export const CODE_CHANNEL_PART_LIMIT = 20;

/**
 * The display name and idempotency key for one attempt at a session's channel.
 *
 * `part` is 1 for the first channel a ticket gets and counts up from there.
 * **Work on a ticket is reopened for real** — a review comes back, a follow-up
 * lands, the first PR turned out to be half of it — and `close_session` has
 * archived the channel by then. Slack refuses the opening post into an archived
 * channel, and this app cannot reopen one: `agents.conversations.unarchive` does
 * not exist, `conversations.unarchive` refuses bot tokens in so many words, and
 * `admin.conversations.unarchive` wants an Enterprise admin *user* token. Adding
 * a user token to every install to reopen a channel is a much larger grant than
 * the job needs.
 *
 * So the second session on a ticket gets a second channel, `MAT-161 (part 2)`,
 * and one-ticket-one-channel becomes **one ticket, one live channel at a time**
 * — which is the property that was actually wanted. It also sidesteps the
 * hazard a reopened channel would have had: the channel *is* the conversation
 * (`codeChannelExternalId`), so reusing an archived one would have handed the
 * new session the closed session's history, branch and resumable `session_id`.
 * A new channel is a new conversation, with nothing to reset.
 *
 * Unticketed work ignores `part`: its key is a fresh nonce per open, so it never
 * lands on an existing channel to begin with.
 */
export function codeChannelAttempt(input: {
  task: string;
  title?: string;
  ticket?: string;
  nonce?: string;
  part?: number;
}): { name: string; sessionId: string; part: number } {
  const part = Math.max(1, Math.trunc(input.part ?? 1));
  return {
    part,
    sessionId: codeChannelSessionId({ ticket: input.ticket, nonce: input.nonce, part }),
    name: codeChannelName({ ticket: input.ticket, task: input.task, title: input.title, part }),
  };
}

/**
 * What one attempt at a channel came back with: whatever the caller's attempt
 * produced, or an archived channel — the one outcome that is neither success nor
 * failure, since the ticket's next part is worth trying.
 */
export type PartAttempt<T> = { kind: "done"; result: T } | { kind: "archived"; channel: string };

/**
 * Open a session in the first of a ticket's channels that isn't archived,
 * walking parts upwards from 1.
 *
 * The walk is here, with the Slack side injected, because *which channel a
 * reopened piece of work gets* is a rule: start at part 1 so an install's
 * existing channels are found rather than stepped over, treat an archived
 * channel as this part being spent rather than as a failure, and give up at
 * `CODE_CHANNEL_PART_LIMIT` so a pathological ticket can't spin. Slack's
 * idempotency table is the only record of which parts exist, so there is nothing
 * to read and the walk is the lookup.
 *
 * **Unticketed work never walks.** Its key is a fresh nonce per open, so a
 * channel that comes back archived under it is not something another part would
 * fix — it means Slack returned a channel this open didn't create, and the right
 * answer is to say so.
 */
export async function walkCodeChannelParts<T>(
  input: { task: string; title?: string; ticket?: string; nonce?: string; limit?: number },
  attempt: (target: { name: string; sessionId: string; part: number }) => Promise<PartAttempt<T>>,
): Promise<{ kind: "done"; result: T } | { kind: "exhausted"; error: string }> {
  const limit = input.ticket ? Math.max(1, input.limit ?? CODE_CHANNEL_PART_LIMIT) : 1;
  let lastArchived: string | undefined;
  let parts = 0;
  for (let part = 1; part <= limit; part++) {
    parts = part;
    const outcome = await attempt(codeChannelAttempt({ ...input, part }));
    if (outcome.kind === "done") return outcome;
    lastArchived = outcome.channel;
  }
  return {
    kind: "exhausted",
    error: codeChannelArchivedFallback({
      ticket: input.ticket,
      channel: lastArchived ?? "unknown",
      parts,
    }),
  };
}

export type SessionRoute =
  | { kind: "code-channel"; ticket?: string; name: string; sessionId: string; part: number }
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
    // The first attempt. A ticket whose channel turns out to be archived is
    // retried at part 2 and upwards in ./sessions, which recomputes both of
    // these through `codeChannelAttempt`.
    ...codeChannelAttempt({ task: input.task, title: input.title, ticket, nonce: input.nonce }),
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
export function codeChannelSeedPost(opts: {
  task: string;
  profile: string;
  ticket?: string;
  part?: number;
}): string {
  const part = partSuffix(opts.part);
  const what = opts.ticket
    ? `*Coding session for ${opts.ticket}${part}* — \`${opts.profile}\``
    : `*Coding session* — \`${opts.profile}\``;
  // A part 2 channel needs one line of explanation, because somebody who knows
  // the ticket will look for the channel they remember and find an archived one
  // next to this. It also says the thing that is easy to assume wrongly: this is
  // a new session, not the old one continued, so it carries none of its history.
  const reopened = opts.ticket && part
    ? `Earlier code channels for ${opts.ticket} are archived, so this session has one of its own${part}. It starts fresh — its own branch, none of the earlier session's history.`
    : undefined;
  return [
    what,
    "",
    opts.task.trim(),
    "",
    ...(reopened ? [reopened, ""] : []),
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
 * What to say when a session couldn't have a code channel because the ones it
 * could have had are archived.
 *
 * Reopening a ticket's work normally just takes the next part
 * (`codeChannelAttempt`), so reaching this means every part up to
 * `CODE_CHANNEL_PART_LIMIT` is archived — or, with no ticket, that a key meant
 * to be unique per open somehow found an existing channel. Either way the
 * session opens in a thread, so this explains rather than errors, and it names
 * the one thing a person can do about it: a channel in Slack can be unarchived
 * by hand, which this app cannot do with a bot token.
 */
export function codeChannelArchivedFallback(opts: {
  ticket?: string;
  channel: string;
  parts: number;
}): string {
  if (!opts.ticket) {
    return `the code channel Slack returned (${opts.channel}) is archived, so the opening post was refused; this session has no ticket, so it keys on a fresh id per open and should not have landed on an existing channel at all`;
  }
  return `every code channel for ${opts.ticket} is archived, up to part ${opts.parts} (${opts.channel} last) — this app can't reopen one, since Slack only unarchives for a user token, so somebody has to unarchive one in Slack or this ticket has had its ${opts.parts} channels`;
}

/**
 * Whether a conversation row belongs to a session `open_session` registered —
 * as opposed to a row the inbound path wrote for a message that raced the
 * channel's bootstrap (MAT-177).
 *
 * The mark is the seed post. Every registration appends the session's opening
 * post, the assistant's, as the conversation's first message straight after the
 * row is written (./sessions); the inbound path writes a row whose first message
 * is the person's. So a row whose first message is the assistant's is a session,
 * and one that isn't is the race artifact registration is still allowed to
 * overwrite. Mirrored in SQL by `registerSessionConversation` (./db), which is
 * the backstop if this check is ever skipped.
 */
export function isRegisteredSession(row: { messages?: { role?: string }[] | null } | null | undefined): boolean {
  return row?.messages?.[0]?.role === "assistant";
}

/** What `open_session` does with a code channel Slack handed back. */
export type ExistingChannelDecision =
  /** Nothing registered there: open the session in it, as for a new channel. */
  | { kind: "open" }
  /** Archived: this part is spent, walk to the ticket's next one. */
  | { kind: "archived" }
  /** A session is live there. Refuse — never re-register it or queue a turn in it. */
  | { kind: "live"; error: string };

/**
 * Decide what to do with the channel Slack's idempotency key returned, before
 * anything is posted into it or registered.
 *
 * A ticket keys its channel, so a second `open_session` for a ticket whose
 * channel is still open is handed *that* channel. Until 2026-12-10 the open
 * went ahead anyway: it re-registered the conversation as the authority —
 * replacing the live session's profile, title and repo — and queued the new
 * brief as the live session's next turn. A dannyighsu/caddie brief whose first
 * line mentioned MAT-179 landed in the open "MAT-179 (part 2)" channel that
 * way, retitled it, and moved its repo from MatildaAI/matilda to
 * dannyighsu/caddie mid-run, so its PR's reviews routed to the wrong repo.
 *
 * - **A registered session, and the channel isn't known to be archived** →
 *   refuse, naming the session, and point at `message_session`. A channel
 *   Slack couldn't describe is refused too: an archived one only costs a retry,
 *   and a live one overwritten costs the session.
 * - **Archived** → the walk's next part, as it always was.
 * - **No row, or only a race artifact** → open, as for a fresh channel.
 */
export function decideExistingCodeChannel(input: {
  channel: string;
  ticket?: string;
  part: number;
  existing: { id: string; messages?: { role?: string }[] | null } | null;
  /** Slack's view of the channel; undefined when it couldn't be read. */
  state: { isArchived: boolean } | undefined;
}): ExistingChannelDecision {
  if (input.state?.isArchived) return { kind: "archived" };
  if (!input.existing || !isRegisteredSession(input.existing)) return { kind: "open" };
  const which = input.ticket
    ? `${input.ticket}${input.part > 1 ? ` (part ${input.part})` : ""}`
    : "this session";
  return {
    kind: "live",
    error:
      `${which} already has an open session — conversation ${input.existing.id}, code channel ${input.channel}` +
      (input.state ? "" : " (Slack couldn't confirm whether it is archived, so it is treated as open)") +
      ". Opening another would overwrite it, so nothing was posted, registered or queued. " +
      "To add to or redirect that session, use message_session with that conversationId or channel. " +
      "If this is separate work, open it without that ticket (pass a different `ticket`, or none, and keep the key off the brief's first line and the title).",
  };
}

/**
 * Read what `decideExistingCodeChannel` needs and decide, with the database and
 * Slack injected. This is the whole gate `open_session` runs on a channel
 * Slack handed back, before it posts or registers anything (./sessions): a
 * channel with no conversation row is new and costs no Slack call.
 */
export async function gateExistingCodeChannel(
  input: { channel: string; ticket?: string; part: number },
  deps: {
    findConversation: (externalId: string) => Promise<{ id: string; messages?: { role?: string }[] | null } | null>;
    channelState: (channel: string) => Promise<{ isArchived: boolean } | undefined>;
  }
): Promise<ExistingChannelDecision & { conversationId?: string }> {
  const existing = await deps.findConversation(`slack:${input.channel}`);
  if (!existing) return { kind: "open" };
  const decision = decideExistingCodeChannel({ ...input, existing, state: await deps.channelState(input.channel) });
  return decision.kind === "live" ? { ...decision, conversationId: existing.id } : decision;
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
