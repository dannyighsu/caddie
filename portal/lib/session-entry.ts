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
