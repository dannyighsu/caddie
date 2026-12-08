/**
 * Traffic the harness itself put into a conversation it also listens to.
 *
 * A Slack Code channel is a conversation the agent *reads every message of*
 * (see ./slack-inbound): there is no @mention to filter on, so anything that
 * appears in it is a turn. That makes the channel's own bootstrap a hazard,
 * because opening a session writes into the very channel it is about to start
 * listening to, and Slack writes into it too.
 *
 * What went wrong on 2026-12-08 (conversation f56fa520, channel C0CQKFE3WP7):
 * `open_session` created the channel with an **origin link** — which is what
 * gets the requester invited, and is passed on every session opened from
 * somebody's own message (`createCodeChannel` in ./slack). Slack renders that
 * link as a real message *in the new channel*, authored by the origin message's
 * author and quoting it:
 *
 *     <https://…/p1765…|Context> from <#D0B1EMTU94Z>:
 *     > …the asking message…
 *
 * It carries a human `user` and no `bot_id`, so the existing "from a bot" test
 * in `decideDirectMessage` cannot see it, and it landed 0.3s *before* the
 * session's own opening post. Two things followed, and the second is the worse
 * one:
 *
 *   1. it was answered as if someone had just asked the quoted question, in the
 *      session's own channel;
 *   2. it got there first, so the *inbound* path created the channel's
 *      conversation row — titled after the context block, on no profile — and
 *      `open_session` then adopted that row instead of registering its own. The
 *      session was never pinned to its profile and never executed.
 *
 * So the guard is here, at the ingest path, rather than at any call site: three
 * registries, all keyed on things the harness knows at the moment it acts, and
 * any one of them is enough to drop a message.
 *
 *   - **Self-posts**, keyed `(channel, ts)`. Recorded by the Slack post
 *     primitives themselves (`sendMessage`, `replyInThread`), so every post the
 *     harness makes anywhere is covered — the opening brief, `post_to_slack`
 *     into a code channel, `close_session`'s closing report — and a post site
 *     added later is covered without being told about this file. This is also
 *     the belt to the braces: it holds even if Slack's attribution of our own
 *     posts changes again.
 *   - **Bootstrapping channels**, keyed on the channel. Held from the instant
 *     `agents.conversations.create` returns a channel id until the session's
 *     conversation is registered and its lane claimed. Nothing said in a
 *     channel during that window can be a person's turn: the channel did not
 *     exist a moment ago.
 *   - **Expected origin echoes**, keyed on the origin message's permalink id
 *     (`p<ts digits>`). Registered *before* the create call, which is what
 *     closes the race the bootstrap window alone cannot: the echo can be in
 *     flight before we are told the channel's id.
 *
 * All three expire. A guard that outlives its reason would silently eat a real
 * message, which is a worse failure than the one it prevents — so a crashed
 * `open_session` costs a muted channel for `BOOTSTRAP_TTL_MS`, not forever.
 *
 * On `globalThis`, as ./team's roster cache is: Next.js bundles instrumentation
 * (which owns the Slack socket listeners) separately from route handlers (which
 * is where `open_session` runs), so a module-scoped registry would leave the
 * listener looking at a different, always-empty copy.
 */

/** How long a `(channel, ts)` self-post is remembered. Slack re-delivers within seconds. */
export const SELF_POST_TTL_MS = 10 * 60 * 1000;

/** The longest a channel stays muted waiting for `endBootstrap`. */
export const BOOTSTRAP_TTL_MS = 2 * 60 * 1000;

/** How long an origin echo is expected after the create call. */
export const ORIGIN_ECHO_TTL_MS = 60 * 1000;

/** Most recent self-posts kept, as a bound on the map when nothing expires it. */
const SELF_POST_LIMIT = 2000;

interface Registry {
  /** `channel:ts` -> when it was posted. */
  posts: Map<string, number>;
  /** channel -> when the bootstrap window opened. */
  bootstrapping: Map<string, number>;
  /** Permalink message id (`p1765…`) -> when it was expected. */
  originEchoes: Map<string, number>;
}

function registry(): Registry {
  const g = globalThis as { __caddieSelfPosts?: Registry };
  g.__caddieSelfPosts ??= { posts: new Map(), bootstrapping: new Map(), originEchoes: new Map() };
  return g.__caddieSelfPosts;
}

function sweep(map: Map<string, number>, ttl: number, now: number): void {
  for (const [key, at] of map) if (now - at > ttl) map.delete(key);
}

// --- Self-posts, keyed (channel, ts) ---

/**
 * Remember a message the harness just posted. Called by the post primitives in
 * ./slack with whatever `chat.postMessage` returned; a post Slack gave no
 * timestamp for is simply not recorded, since there is then no key to match an
 * inbound event on.
 */
export function recordSelfPost(channel: string | undefined, ts: string | undefined): void {
  if (!channel || !ts) return;
  const reg = registry();
  const now = Date.now();
  sweep(reg.posts, SELF_POST_TTL_MS, now);
  reg.posts.set(`${channel}:${ts}`, now);
  while (reg.posts.size > SELF_POST_LIMIT) {
    const [oldest] = reg.posts.keys();
    reg.posts.delete(oldest);
  }
}

/** Whether this inbound message is one the harness posted. */
export function isSelfPost(channel: string | undefined, ts: string | undefined): boolean {
  if (!channel || !ts) return false;
  const reg = registry();
  const at = reg.posts.get(`${channel}:${ts}`);
  if (at === undefined) return false;
  if (Date.now() - at > SELF_POST_TTL_MS) {
    reg.posts.delete(`${channel}:${ts}`);
    return false;
  }
  return true;
}

// --- Channels mid-bootstrap ---

/**
 * Mute a channel that is being opened. Must be called synchronously, with no
 * `await` between learning the channel's id and this, so an echo already on its
 * way loses the race rather than wins it.
 */
export function beginBootstrap(channel: string): void {
  const reg = registry();
  const now = Date.now();
  sweep(reg.bootstrapping, BOOTSTRAP_TTL_MS, now);
  reg.bootstrapping.set(channel, now);
}

/** The channel's session is registered; messages in it are turns again. */
export function endBootstrap(channel: string): void {
  registry().bootstrapping.delete(channel);
}

/** Whether a channel is still being opened. Expires, so a failed open un-mutes it. */
export function isBootstrapping(channel: string | undefined): boolean {
  if (!channel) return false;
  const reg = registry();
  const at = reg.bootstrapping.get(channel);
  if (at === undefined) return false;
  if (Date.now() - at > BOOTSTRAP_TTL_MS) {
    reg.bootstrapping.delete(channel);
    return false;
  }
  return true;
}

/**
 * Slack's permalink id for a message: `p` followed by its timestamp with the
 * dot removed, as it appears in `…/archives/C123/p1765240662338000`.
 */
export function permalinkId(messageTs: string): string {
  return `p${messageTs.replace(/\./g, "")}`;
}

/**
 * Expect Slack to echo this message into a channel it is about to create as an
 * origin context block. Registered before the create call, because the echo can
 * arrive before we know the new channel's id.
 */
export function expectOriginEcho(origin: { messageTs: string } | undefined): void {
  if (!origin?.messageTs) return;
  const reg = registry();
  const now = Date.now();
  sweep(reg.originEchoes, ORIGIN_ECHO_TTL_MS, now);
  reg.originEchoes.set(permalinkId(origin.messageTs), now);
}

/**
 * Whether this message text is an origin context block we are expecting. The
 * test is the permalink id of the exact message a session was opened from, not
 * the shape of Slack's block — a specific id we generated the channel from,
 * which is what keeps this from swallowing anything a person wrote.
 */
export function isExpectedOriginEcho(text: string | undefined): boolean {
  if (!text) return false;
  const reg = registry();
  const now = Date.now();
  sweep(reg.originEchoes, ORIGIN_ECHO_TTL_MS, now);
  for (const id of reg.originEchoes.keys()) if (text.includes(id)) return true;
  return false;
}

// --- The decision ---

/**
 * Why an inbound Slack message is the harness's own traffic rather than a turn,
 * or null if it is a turn. One function so the rule is in one place and both
 * socket listeners apply the same one.
 */
export function selfTrafficReason(event: {
  channel?: string;
  ts?: string;
  text?: string;
}): string | null {
  if (isSelfPost(event.channel, event.ts)) return "our own post";
  if (isBootstrapping(event.channel)) return "channel is still being opened";
  if (isExpectedOriginEcho(event.text)) return "Slack's origin context block";
  return null;
}

/** Drop every registry. Tests only. */
export function resetSelfPosts(): void {
  const reg = registry();
  reg.posts.clear();
  reg.bootstrapping.clear();
  reg.originEchoes.clear();
}
