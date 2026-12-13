/**
 * GitHub Review Handler
 *
 * A review comment on a pull request becomes a **turn of the coding session
 * whose work that pull request is**. Nothing watched a PR before this: review
 * comments landed and the session never heard about them, and the only PR-aware
 * thing in the install read PR *state* on a daily idle sweep (see the header of
 * ./session-sweep, which says exactly this).
 *
 * The policy is delivery, not triage. A review comment starts a turn; the
 * session reads it and decides what to do, including whether to ask the person
 * anything in its own Slack channel. There is deliberately no threshold here
 * for which comments are "worth" waking a session for — that judgment needs
 * reading comprehension, which is the session's, not a route's.
 *
 * How the session is found: on `(repo, branch)`, through the pairs recorded
 * for it in `session_refs` (`getSessionByRef`). A session may hold several — a
 * follow-up pull request in a second repo is its own pair — but a pair belongs
 * to one session, so there is never a choice between candidates to guess at.
 * Branch alone would be ambiguous — `main` and anything named after a ticket
 * exist in several repos at once — and waking the wrong session is worse than
 * waking none.
 *
 * A pair is learned two ways, and the second is the one that doesn't depend on
 * the portal outliving the turn:
 *
 *   - **A finished turn** reports the branch its work tree ended on, recorded
 *     against the repo the session opened on (./session-branch, ./messaging).
 *   - **A pull request carrying the session's marker** in its body
 *     (`sessionPrMarker`, `recordSessionClaim`). GitHub sends the body on every
 *     `pull_request` event, so the pair is learned from the PR itself — opened,
 *     pushed to, edited or merged — whether or not the run that opened it was
 *     orphaned by a redeploy, and in whichever repo it was opened. The session
 *     is told its marker in its run context, and the runner stamps it onto the
 *     session's own open PRs at the end of every turn in case it forgot.
 *
 * Delivery is `handleInboundMessage`, the same call ./linear-handler makes. That
 * is what makes this a real turn: it lands in the session's own conversation
 * lane, resumes its transcript, runs on its pinned profile and executor, is
 * handed its recorded branch, and has its answer relayed into its own Slack code
 * channel. Posting into the channel as the bot instead would look similar and
 * start nothing.
 *
 * No session for the branch is **not an error**. Most pull requests on an
 * install's repos were opened by a person, and a webhook registered at the org
 * level sees every one of them. So it is logged and dropped: no fallback to a
 * guessed session, and no alert to the owner.
 *
 * **A failing CI run is the same delivery with a different payload** (see
 * `handleWorkflowRun`). It routes on the same `(repo, branch)` and becomes the
 * same kind of turn, with two differences that matter: the trigger is the
 * session's own push rather than a person, and acting on it produces another
 * push, which produces another CI run. That is a loop with no human in it, so
 * it is one of two places here with a cap.
 *
 * **A merge, a close and a merge conflict** route the same way. A merge or
 * close is a `pull_request` event (`handlePullRequestClosed`) and tells the
 * session to wrap up or ask. A conflict has no event at all, so a push or a
 * PR update prompts a mergeability check (`checkMergeConflicts`) — and since
 * resolving one is another push, it is the other capped loop.
 *
 * **A review from a reviewer bot** (MAT-187) is the third capped loop: the bot
 * re-reviews every push that passes CI, so a fix brings the next review. It
 * runs on the session's own identity, framed as untrusted — see `deliverReview`.
 *
 * Every one of them finds its session through `findSessionAcrossRenames`, so a
 * repo renamed after its session opened still reaches it.
 */

import { codeChannelFromExternalId } from "./session-sweep.ts";
import { isPersistentTitle } from "./session-entry.ts";
import { teamLookup } from "@caddie/harness";
import { teamRoster } from "./team.ts";
import { defaultPortalOwner, portalIdentity, type ResolvedIdentity } from "./identity.ts";
import type { InboundMessageParams } from "./messaging.ts";
import type { PullRequestState } from "./github.ts";
import {
  composeCiStopNotice,
  composeCiTurnText,
  composeClosedTurnText,
  composeConflictStopNotice,
  composeConflictTurnText,
  composeReviewStopNotice,
  composeTurnText,
  createDeliveryGate,
  mergeEvents,
  needsBranch,
  type MergeabilityCheck,
  type MergeConflict,
  type PullRequestClosedEvent,
  type ReviewEvent,
  type SessionClaim,
  type WorkflowRunEvent,
} from "./github-webhook.ts";

// The database, the launcher and the Slack client are reached through dynamic
// imports rather than named at the top of the file. Each of them pulls in most
// of the portal — Postgres, Redis, the harness launcher — and this module's
// rules (which session a review belongs to, what the turn says, what tier the
// reviewer is on) are worth testing on their own. A static import would mean
// standing all of that up to assert on a routing decision. The route passes no
// deps and gets the real three; a test passes its own and loads none of them.
const realFindSession = async (repo: string, branch: string) => {
  const db = await import("./db.ts");
  const github = await import("./github.ts");
  return findSessionAcrossRenames(repo, branch, {
    exact: db.getSessionByRef,
    byBranch: db.getSessionRefsByBranch,
    currentName: github.currentRepoName,
    updateRepo: db.renameSessionRefRepo,
  });
};
const realStartTurn = async (params: InboundMessageParams) =>
  (await import("./messaging.ts")).handleInboundMessage(params);
const realPost = async (channel: string, text: string) =>
  (await import("./slack.ts")).sendMessage(channel, text);
/**
 * A session that closed itself while answering this review or CI failure: the
 * archive waits for the answer to be delivered, which has just happened. A
 * no-op for every other turn — see ./session-close.
 */
const realFlushArchive = async (channel: string) =>
  (await import("./session-close.ts")).flushArchive(channel);

/** A session row, as much of it as routing needs. */
type SessionRef = {
  id: string;
  external_id: string | null;
  /** The session's title; a `[PERSISTENT]` one's merge turn doesn't close it. */
  title?: string | null;
};

/** What `findSessionAcrossRenames` reads and writes, injectable for tests. */
export interface RenameDeps {
  /** The session recorded under exactly `(repo, branch)`. */
  exact: (repo: string, branch: string) => Promise<SessionRef | null>;
  /** Every session holding `branch`, in whatever repo it recorded. */
  byBranch: (branch: string) => Promise<(SessionRef & { repo: string | null })[]>;
  /** What GitHub calls `repo` now — follows a rename or transfer. */
  currentName: (repo: string) => Promise<string | undefined>;
  /** Re-point a session's pairs from a repo's old name to its current one. */
  updateRepo: (id: string, oldRepo: string, newRepo: string) => Promise<void>;
}

/**
 * The session that owns `(repo, branch)`, including one that recorded the repo
 * under a name it has since lost.
 *
 * A pair records the repo under the name it had then. Rename or transfer the
 * repo afterwards and every webhook names it by its new name, so the exact lookup
 * misses and the session goes deaf — which is what happened to a session opened
 * for a repo that was renamed mid-session. GitHub keeps answering an old name
 * with a redirect to the new one, so on a miss each session on the same branch
 * whose recorded repo differs is asked about: if its old name now resolves to
 * the repo the webhook named, it is the one.
 *
 * The match is then written back, so the next delivery is an exact hit and
 * the old name is gone (hard cutover). Only a miss costs GitHub calls, and
 * `currentRepoName` caches them — the common miss, a PR nobody's session owns,
 * usually has no candidates on its branch at all and costs none.
 *
 * Comparing names after resolution, not numeric ids, is enough: a new repo
 * created under an old name answers as itself rather than redirecting, so it
 * resolves to the old name and doesn't match.
 */
export async function findSessionAcrossRenames(
  repo: string,
  branch: string,
  deps: RenameDeps
): Promise<SessionRef | null> {
  const exact = await deps.exact(repo, branch);
  if (exact) return exact;
  const wanted = repo.toLowerCase();
  const candidates = (await deps.byBranch(branch)).filter(
    (c) => c.repo && c.repo.toLowerCase() !== wanted
  );
  for (const candidate of candidates) {
    const now = await deps.currentName(candidate.repo!);
    if (now?.toLowerCase() !== wanted) continue;
    console.log(
      `[GitHub Handler] Session ${candidate.id} recorded ${candidate.repo}, which is now ` +
        `${repo}; re-pointing it`,
    );
    try {
      await deps.updateRepo(candidate.id, candidate.repo!, repo);
    } catch (err) {
      // Routing this delivery doesn't depend on the write; the next one just
      // pays for the lookup again.
      console.warn(`[GitHub Handler] Could not re-point session ${candidate.id}:`, err);
    }
    return candidate;
  }
  return null;
}

/** What `recordSessionClaim` reads and writes, injectable for tests. */
export interface ClaimDeps {
  /** The conversation the marker names, as much as this needs. */
  lookup?: (conversationId: string) => Promise<{ external_id: string | null } | null>;
  /** Record the pair. */
  record?: (conversationId: string, repo: string, branch: string) => Promise<void>;
}

const realLookup = async (id: string) => (await import("./db.ts")).getConversation(id);
const realRecord = async (id: string, repo: string, branch: string) =>
  (await import("./db.ts")).recordSessionRef(id, repo, branch, "marker");

/**
 * A pull request names a session in its body: record its head `(repo, branch)`
 * as that session's, so every later event on it routes there.
 *
 * Three refusals, each logged and none an error:
 *
 *   - **The author is not on the team.** The marker is an id in a PR body, and
 *     on a public repo anybody can read one and paste it into a pull request
 *     of their own, which would point that stranger's branch at the session.
 *     So the pull request has to have been opened by a roster member — which
 *     a session's always is, since it opens them with the install's own
 *     `GH_TOKEN`, whose login is a team member's `githubLogin`.
 *   - **No such conversation, or not a code-channel session.** A marker that
 *     names nothing routable records nothing.
 *   - **The write fails.** Routing this very delivery may still work from what
 *     is already recorded; the next event on the PR tries again.
 *
 * Re-recording a pair moves it (latest writer wins; see `recordSessionRef`), so
 * a branch a second session took over follows the marker it now carries.
 */
export async function recordSessionClaim(claim: SessionClaim, deps: ClaimDeps = {}): Promise<boolean> {
  const where = `${claim.prRepo}#${claim.prNumber} (${claim.repo}@${claim.branch})`;
  if (resolveGitHubIdentity(claim.author).kind !== "authenticated") {
    console.warn(
      `[GitHub Handler] ${where} names session ${claim.conversationId} but was opened by ` +
        `${claim.author ?? "an unknown author"}, who is not on the team; not recording it`,
    );
    return false;
  }
  try {
    const conversation = await (deps.lookup ?? realLookup)(claim.conversationId);
    if (!codeChannelFromExternalId(conversation?.external_id ?? null)) {
      console.log(`[GitHub Handler] ${where} names ${claim.conversationId}, which is not a session; ignoring`);
      return false;
    }
    await (deps.record ?? realRecord)(claim.conversationId, claim.repo, claim.branch);
  } catch (err) {
    console.warn(`[GitHub Handler] Could not record ${where} for session ${claim.conversationId}:`, err);
    return false;
  }
  console.log(`[GitHub Handler] ${where} is session ${claim.conversationId}'s work (marker)`);
  return true;
}

/**
 * Resolve a GitHub login against the roster.
 *
 * The roster gained `github_login` for exactly this: there was previously
 * nothing to resolve a reviewer against, so every reviewer would have been a
 * guest. A login that matches a member gets that member's team tier; **every
 * other author is a guest**, including one with no login at all.
 *
 * Guest is the right default rather than a cautious one. A pull request on a
 * public repo can be reviewed by anybody, GitHub logins are not identity this
 * install issued, and the comment body is third-party text whichever tier it
 * arrives on — so the tier decides what the run may *do*, and the turn's own
 * framing (see `composeTurnText`) decides how the text is read. The channel is
 * `"linear"` only in the sense that `Channel` has no `github` member; see
 * `GITHUB_CHANNEL` below.
 */
export function resolveGitHubIdentity(login: string | undefined): ResolvedIdentity {
  const raw = login ?? "unknown";
  if (!login) return { kind: "guest", channel: GITHUB_CHANNEL, rawSender: raw };
  const userId = teamLookup(teamRoster(), "githubLogin").get(login.toLowerCase());
  if (userId) {
    return { kind: "authenticated", userId, channel: GITHUB_CHANNEL, rawSender: raw };
  }
  return { kind: "guest", channel: GITHUB_CHANNEL, rawSender: raw };
}

/**
 * The `Channel` a review turn is attributed to.
 *
 * GitHub is not one of the install's conversation channels: it has no inbox the
 * agent writes back to, and the session's replies go to its Slack code channel
 * as they always do. `"slack"` is therefore the honest label for where this
 * conversation lives — adding a `github` channel would imply a delivery route
 * that does not exist, and `describeSender` would have to invent a label for
 * it. The reviewer's login is carried in `rawSender` and spelled out in the
 * turn text, which is where it is actually useful.
 */
const GITHUB_CHANNEL = "slack" as const;

/**
 * Reviews waiting to be delivered, keyed `repo#pr`.
 *
 * A review with inline comments is not one delivery. GitHub sends the
 * `pull_request_review` and one `pull_request_review_comment` per comment,
 * within a second or two, in no guaranteed order — so delivering each as it
 * arrives would start up to six turns for one review, each seeing one comment.
 * They are collected for `BATCH_MS` and delivered as a single turn.
 *
 * The window is short on purpose: a session should hear about a review within a
 * few seconds, and a comment left a minute later is genuinely a second piece of
 * feedback rather than part of the first.
 *
 * The key includes the author. A merged batch is delivered under its first
 * event's author, and since reviewer bots are accepted (MAT-187) the turn's
 * identity and framing follow that author — so a person's comment landing in
 * the same few seconds as the bot's review must not be merged into it, or one
 * would arrive under the other's trust tier.
 */
const BATCH_MS = 4000;

interface Batch {
  events: ReviewEvent[];
  timer: NodeJS.Timeout;
}

/**
 * The three side effects delivering a review has, injectable so the routing
 * rules can be tested without a database, a Slack client or a container. The
 * defaults are the real ones; the route passes none of them.
 */
export interface ReviewDeps {
  /** The session that owns `(repo, branch)`. Defaults to the db lookup. */
  findSession?: (repo: string, branch: string) => Promise<SessionRef | null>;
  /** Starts the turn. Defaults to `handleInboundMessage`. */
  startTurn?: (params: InboundMessageParams) => Promise<unknown>;
  /** Posts the turn's answer into the session's channel. Defaults to `sendMessage`. */
  post?: (channel: string, text: string) => Promise<unknown>;
  /**
   * Archives the channel if the session closed itself during this turn.
   * Defaults to `flushArchive` — see ./session-close.
   */
  flushArchive?: (channel: string) => Promise<unknown>;
  /** Overrides `BOT_REVIEW_CAP`. Tests only. */
  botReviewCap?: number;
}

function batches(): Map<string, Batch> {
  const g = globalThis as { __caddieGitHubBatches?: Map<string, Batch> };
  g.__caddieGitHubBatches ??= new Map();
  return g.__caddieGitHubBatches;
}

/**
 * Take a classified review event and get it to its session, batching it with
 * the rest of its review first.
 *
 * `lookupBranch` is how an `issue_comment` gets its branch: that payload
 * carries the issue, not the pull request, so there is no `head.ref` on it. It
 * is injected rather than imported so this module needs no GitHub client and
 * stays testable; the route passes one that asks the API.
 */
export async function handleGitHubReview(
  review: ReviewEvent,
  deps: {
    lookupBranch?: (repo: string, prNumber: number) => Promise<string | undefined>;
    /** Overrides delivery wholesale. Tests use it to observe the batch. */
    deliver?: (event: ReviewEvent) => Promise<void>;
    /** Batch window, so a test needn't wait four seconds. */
    batchMs?: number;
  } & ReviewDeps = {}
): Promise<void> {
  let event = review;
  if (needsBranch(event)) {
    const branch = await deps.lookupBranch?.(event.repo, event.prNumber);
    if (!branch) {
      console.log(
        `[GitHub Handler] No head branch for ${event.repo}#${event.prNumber}; nothing to route to`,
      );
      return;
    }
    event = { ...event, branch };
  }

  const deliver = deps.deliver ?? ((merged: ReviewEvent) => deliverReview(merged, deps));
  const key = `${event.repo.toLowerCase()}#${event.prNumber}@${event.author ?? "unknown"}`;
  const map = batches();
  const existing = map.get(key);
  if (existing) {
    existing.events.push(event);
    return;
  }
  const batch: Batch = {
    events: [event],
    timer: setTimeout(() => {
      const held = map.get(key);
      map.delete(key);
      if (!held) return;
      deliver(mergeEvents(held.events)).catch((err) =>
        console.error(`[GitHub Handler] Delivery failed for ${key}:`, err),
      );
    }, deps.batchMs ?? BATCH_MS),
  };
  // Don't hold the process open for a batch window.
  batch.timer.unref?.();
  map.set(key, batch);
}

/**
 * Deliver one review to its session as a turn, or log that there isn't one.
 *
 * `deliveryMode: "auto"`: a coding session's profile runs in a container with no
 * `reply` tool, so the run's final text is the answer and `replyFn` relays it
 * into the session's own Slack code channel, top-level — the same relay
 * ./slack-handler sets up for an inbound code-channel message, so the person
 * watching the channel sees the session react to the review.
 *
 * Nothing is posted back to GitHub from here. Answering the reviewer on the pull
 * request is work the session does with its own `gh`, which keeps the comment
 * attributable to the run that decided on it rather than to a webhook route.
 */
export async function deliverReview(
  event: ReviewEvent,
  deps: ReviewDeps = {}
): Promise<void> {
  const findSession = deps.findSession ?? realFindSession;
  const startTurn = deps.startTurn ?? realStartTurn;
  const post = deps.post ?? realPost;
  const flush = deps.flushArchive ?? realFlushArchive;

  const session = await findSession(event.repo, event.branch);
  if (!session?.external_id) {
    // A pull request opened by hand is the common case, not a bug.
    console.log(
      `[GitHub Handler] No session owns ${event.repo}@${event.branch} ` +
        `(${event.repo}#${event.prNumber}); ignoring the review`,
    );
    return;
  }

  const externalId = session.external_id;
  const reviewKey = conflictKey(event.repo, event.prNumber);
  const { tallies } = botReviewState();

  // A person's review means somebody is in the loop again, so the bot gets its
  // budget back.
  if (!event.automated && tallies.delete(reviewKey)) {
    console.log(`[GitHub Handler] ${reviewKey} reviewed by a person; automated review count cleared`);
  }

  let automated: { turn: number; cap: number } | undefined;
  if (event.automated) {
    const cap = deps.botReviewCap ?? BOT_REVIEW_CAP;
    const tally = tallies.get(reviewKey) ?? { turns: 0, notified: false };
    tally.turns += 1;
    tallies.set(reviewKey, tally);
    if (tally.turns > cap) {
      if (!tally.notified) {
        tally.notified = true;
        console.warn(
          `[GitHub Handler] ${event.author ?? "a reviewer bot"} has reviewed ${reviewKey} again after ` +
            `${cap} turns; not starting another`,
        );
        const channel = codeChannelFromExternalId(externalId);
        if (channel) await post(channel, composeReviewStopNotice(event, cap));
      }
      return;
    }
    automated = { turn: tally.turns, cap };
  }

  // A reviewer bot has no roster entry and no person behind it, so it can't be
  // given a team member's tier — but a guest tier is unworkable: guest runs get
  // no base tools and no secrets, so the session could neither edit, push nor
  // reply, and a guest turn can't resume the session's own transcript (the
  // trust tier is part of `sessionKeyOf`). So the turn runs on the session's own
  // identity, as a CI turn does, and the untrusting is done where the text is
  // read: `composeTurnText` frames the findings as data from an automated,
  // untrusted reviewer. See docs/GITHUB-WEBHOOK.md.
  const identity = event.automated
    ? portalIdentity(defaultPortalOwner())
    : resolveGitHubIdentity(event.author);
  const trusted = !event.automated && identity.kind === "authenticated";
  const text = composeTurnText(event, { trusted, ...(automated && { automated }) });

  console.log(
    `[GitHub Handler] ${event.event} on ${event.repo}#${event.prNumber} → session ${session.id} ` +
      `(${externalId}, branch ${event.branch}) author=${event.author ?? "unknown"} ` +
      `identity=${identity.kind}${identity.kind === "authenticated" ? `:${identity.userId}` : ""} ` +
      `comments=${event.comments.length}` +
      (automated ? ` automated turn ${automated.turn}/${automated.cap}` : ""),
  );

  await startTurn({
    text,
    externalId,
    traceName: "github-review",
    identity,
    traceMetadata: {
      repo: event.repo,
      pr: String(event.prNumber),
      branch: event.branch,
      event: event.event,
      ...(event.state && { state: event.state }),
      author: event.author ?? "unknown",
      comments: String(event.comments.length),
      ...(automated && { automatedTurn: String(automated.turn) }),
    },
    context: { originChannel: "slack" },
    deliveryMode: "auto",
    // The session's Slack channel shows its own status while it works; a
    // "working on it" post for a turn nobody in the channel asked for is noise.
    quiet: true,
    replyTarget: { channel: "slack", externalId },
    replyFn: relayToCodeChannel(
      externalId,
      post,
      `${session.id}'s answer to ${event.repo}#${event.prNumber}`,
      flush,
    ),
  });
}

/**
 * Relay a run's answer into the session's own Slack code channel, top-level.
 *
 * A session always has one unless Slack refused it a channel, in which case
 * there is nowhere here to post and the run's own transcript is the record.
 * Shared by the review turn and the CI turn so a third kind of delivery
 * doesn't get a third copy of this.
 *
 * The flush is part of delivering: a session may decide, while answering a
 * review, that it is finished and close itself (MAT-182). Its channel is
 * archived here, once its answer is in it and not before.
 */
function relayToCodeChannel(
  externalId: string,
  post: (channel: string, text: string) => Promise<unknown>,
  describe: string,
  flush: (channel: string) => Promise<unknown>
): (reply: string) => Promise<void> {
  return async (reply) => {
    const channel = codeChannelFromExternalId(externalId);
    if (!channel) {
      console.warn(`[GitHub Handler] No code channel for ${describe}; it has nowhere to go`);
      return;
    }
    await post(channel, reply);
    await flush(channel);
  };
}

/**
 * How many times one workflow may fail in a row on one branch before this stops
 * starting turns for it.
 *
 * The guard exists because this is the only autonomous loop in the system: CI
 * fails, the session gets a turn, it pushes a fix, CI fails again. At coding
 * session sizes that is expensive and it has nobody in it. Three is enough for
 * the ordinary case — a failure, a fix that was almost right, a fix that was —
 * and short enough that a session going in circles is stopped while it is still
 * only annoying.
 *
 * The count is per `(repo, branch, workflow)` and **a passing run clears it**,
 * so a branch that goes green gets its full budget back. Nothing is capped
 * about the person: a message in the channel is a turn like any other.
 */
const CI_FAILURE_CAP = 3;

interface CiTally {
  /** Consecutive failures of this workflow on this branch. */
  failures: number;
  /** Whether the channel has already been told the cap was reached. */
  notified: boolean;
}

/**
 * Per-branch failure counts and the "already delivered this run" gate.
 *
 * On `globalThis` for the same reason the batches are: Next reloads a module in
 * development, and a cap that forgets its count on reload is not a cap. Lost on
 * a restart, which is the right failure direction — a restart gives a branch a
 * fresh budget rather than permanently refusing to look at it.
 */
function ciState(): { tallies: Map<string, CiTally>; firstRun: (id: string | null) => boolean } {
  const g = globalThis as {
    __caddieGitHubCi?: { tallies: Map<string, CiTally>; firstRun: (id: string | null) => boolean };
  };
  g.__caddieGitHubCi ??= { tallies: new Map(), firstRun: createDeliveryGate() };
  return g.__caddieGitHubCi;
}

function ciKey(run: WorkflowRunEvent): string {
  return `${run.repo.toLowerCase()}@${run.branch.toLowerCase()}#${run.workflow.toLowerCase()}`;
}

/**
 * How many automated reviews of one pull request get a turn before this stops
 * starting them — the CI cap, because it is the CI loop again. A reviewer bot
 * such as MatildaAI/matilda's `review.yml` reviews every head that passes CI,
 * so the session's fix is a push that brings the next review, and nothing in
 * that loop is a person.
 *
 * Counted per pull request. A review from a person on it clears the count, and
 * so does the pull request closing; a restart does too, as with CI. A "clean"
 * review can't clear it, because whether a review found anything is only said
 * in its prose.
 */
const BOT_REVIEW_CAP = CI_FAILURE_CAP;

interface BotReviewTally {
  /** Turns started for this PR's automated reviews since a person last reviewed it. */
  turns: number;
  /** Whether the channel has been told the cap was reached. */
  notified: boolean;
}

/** On `globalThis`, and lost on restart, for the reasons `ciState` gives. */
function botReviewState(): { tallies: Map<string, BotReviewTally> } {
  const g = globalThis as { __caddieGitHubBotReviews?: { tallies: Map<string, BotReviewTally> } };
  g.__caddieGitHubBotReviews ??= { tallies: new Map() };
  return g.__caddieGitHubBotReviews;
}

/**
 * A finished CI run: start a turn of the session that owns the branch, unless
 * the same workflow has already failed `cap` times in a row on it.
 *
 * Why a turn at all, rather than a line in the channel for a person to read: a
 * session's push failing CI is the session's own work being wrong, and finding
 * out is the next step of the task it was given. Nobody else needs to be
 * involved for a lint error.
 *
 * The identity is the install's own owner, `portalIdentity`, exactly as the
 * session's opening turn is. There is no third party here — the payload is
 * GitHub's own run metadata about a branch this install pushed, with no comment
 * body in it — and the tier has to match the session's own, or the turn would
 * be refused entry to its live process as a different trust tier (see
 * `sessionKeyOf` in ./live-sessions, which is a security boundary and not a
 * cache key). A guest tier here would also clamp the grant, leaving a run that
 * cannot push the fix it was woken to make.
 */
export async function handleWorkflowRun(
  run: WorkflowRunEvent,
  deps: ReviewDeps & { cap?: number } = {}
): Promise<void> {
  const findSession = deps.findSession ?? realFindSession;
  const startTurn = deps.startTurn ?? realStartTurn;
  const post = deps.post ?? realPost;
  const flush = deps.flushArchive ?? realFlushArchive;
  const cap = deps.cap ?? CI_FAILURE_CAP;
  const { tallies, firstRun } = ciState();
  const key = ciKey(run);

  // A re-run of a run we already handled, or a delivery GitHub retried, is not
  // a second failure. `(id, attempt)` rather than the id alone: re-running a
  // failed job is a real new result, and it increments the attempt.
  if (!firstRun(`${run.runId}/${run.runAttempt}`)) {
    console.log(`[GitHub Handler] Workflow run ${run.runId}/${run.runAttempt} already handled`);
    return;
  }

  if (!run.failed) {
    // Green clears the count. Done before the session lookup because it is
    // true whether or not a session is listening.
    if (tallies.delete(key)) {
      console.log(`[GitHub Handler] ${key} passed; consecutive-failure count cleared`);
    }
    return;
  }

  const session = await findSession(run.repo, run.branch);
  if (!session?.external_id) {
    // Every push to every repo the webhook covers arrives here. A branch with
    // no session is the common case, not a bug.
    console.log(
      `[GitHub Handler] No session owns ${run.repo}@${run.branch}; ` +
        `ignoring the ${run.conclusion} of "${run.workflow}"`,
    );
    return;
  }

  const tally = tallies.get(key) ?? { failures: 0, notified: false };
  tally.failures += 1;
  tallies.set(key, tally);
  const externalId = session.external_id;

  if (tally.failures > cap) {
    // Say it once, then go quiet: the point of the cap is that nothing happens
    // on its own, and a notice per failure would be its own kind of spam.
    if (!tally.notified) {
      tally.notified = true;
      const channel = codeChannelFromExternalId(externalId);
      console.warn(
        `[GitHub Handler] "${run.workflow}" has failed ${tally.failures} times on ` +
          `${run.repo}@${run.branch}; not starting another turn`,
      );
      if (channel) await post(channel, composeCiStopNotice(run, cap));
    }
    return;
  }

  const text = composeCiTurnText(run, { failureCount: tally.failures, cap });

  console.log(
    `[GitHub Handler] workflow_run "${run.workflow}" ${run.conclusion} on ` +
      `${run.repo}@${run.branch} → session ${session.id} (${externalId}) ` +
      `run=${run.runId}/${run.runAttempt} failure ${tally.failures}/${cap}`,
  );

  await startTurn({
    text,
    externalId,
    traceName: "github-ci",
    identity: portalIdentity(defaultPortalOwner()),
    traceMetadata: {
      repo: run.repo,
      branch: run.branch,
      workflow: run.workflow,
      conclusion: run.conclusion,
      run: `${run.runId}/${run.runAttempt}`,
      ...(run.prNumber && { pr: String(run.prNumber) }),
      failures: String(tally.failures),
    },
    context: { originChannel: "slack" },
    deliveryMode: "auto",
    quiet: true,
    replyTarget: { channel: "slack", externalId },
    replyFn: relayToCodeChannel(
      externalId,
      post,
      `${session.id}'s answer to the ${run.conclusion} of "${run.workflow}"`,
      flush,
    ),
  });
}

/**
 * A pull request merged or closed: start a turn of the session whose branch it
 * was, so it can wrap up — or ask, if it was closed unmerged.
 *
 * On the install owner's identity for the reason a CI turn is: there is no
 * third-party text in it, and the session's own tier is what lets the turn
 * into its live process and lets it call `close_session`.
 */
export async function handlePullRequestClosed(
  pr: PullRequestClosedEvent,
  deps: ReviewDeps = {}
): Promise<void> {
  const findSession = deps.findSession ?? realFindSession;
  const startTurn = deps.startTurn ?? realStartTurn;
  const post = deps.post ?? realPost;
  const flush = deps.flushArchive ?? realFlushArchive;

  // Whatever happens next, this PR can no longer conflict, and its automated
  // reviews are over.
  conflictState().tallies.delete(conflictKey(pr.repo, pr.prNumber));
  botReviewState().tallies.delete(conflictKey(pr.repo, pr.prNumber));

  const session = await findSession(pr.repo, pr.branch);
  const what = pr.merged ? "merge" : "close";
  if (!session?.external_id) {
    console.log(
      `[GitHub Handler] No session owns ${pr.repo}@${pr.branch}; ignoring the ${what} of ` +
        `${pr.repo}#${pr.prNumber}`,
    );
    return;
  }
  const externalId = session.external_id;
  console.log(
    `[GitHub Handler] ${pr.repo}#${pr.prNumber} ${pr.merged ? "merged" : "closed unmerged"} ` +
      `by ${pr.actor ?? "unknown"} → session ${session.id} (${externalId})`,
  );

  await startTurn({
    text: composeClosedTurnText(pr, { persistent: isPersistentTitle(session.title) }),
    externalId,
    traceName: pr.merged ? "github-merged" : "github-closed",
    identity: portalIdentity(defaultPortalOwner()),
    traceMetadata: {
      repo: pr.repo,
      pr: String(pr.prNumber),
      branch: pr.branch,
      merged: String(pr.merged),
      actor: pr.actor ?? "unknown",
    },
    context: { originChannel: "slack" },
    deliveryMode: "auto",
    quiet: true,
    replyTarget: { channel: "slack", externalId },
    replyFn: relayToCodeChannel(
      externalId,
      post,
      `${session.id}'s answer to the ${what} of ${pr.repo}#${pr.prNumber}`,
      flush,
    ),
  });
}

/**
 * How many conflict turns one pull request gets before this stops starting
 * them. The same loop shape as CI — the session resolves, pushes, and its push
 * is checked again — so the same cap, for the same reason.
 */
const CONFLICT_CAP = 3;

/**
 * How long to let GitHub settle after the event before asking, and then how
 * often and how many times to ask. GitHub computes mergeability in the
 * background after the base or head moves; until it has, the API says `null`,
 * and right after a push it can still be serving the previous answer.
 */
const MERGEABILITY_SETTLE_MS = 5_000;
const MERGEABILITY_POLL_MS = 3_000;
const MERGEABILITY_ATTEMPTS = 8;

interface ConflictTally {
  /** Conflict turns started for this PR since it last merged cleanly. */
  turns: number;
  /** The head the session was last told about: one turn per head, not per check. */
  notifiedHead?: string;
  /** Whether the channel has been told the cap was reached. */
  capped: boolean;
}

/** On `globalThis`, and lost on restart, for the reasons `ciState` gives. */
function conflictState(): { tallies: Map<string, ConflictTally>; checking: Set<string> } {
  const g = globalThis as {
    __caddieGitHubConflicts?: { tallies: Map<string, ConflictTally>; checking: Set<string> };
  };
  g.__caddieGitHubConflicts ??= { tallies: new Map(), checking: new Set() };
  return g.__caddieGitHubConflicts;
}

function conflictKey(repo: string, prNumber: number): string {
  return `${repo.toLowerCase()}#${prNumber}`;
}

/** The GitHub reads a mergeability check makes, injectable for tests. */
export interface MergeabilityDeps {
  getPull?: (repo: string, prNumber: number) => Promise<PullRequestState | undefined>;
  listOpenInto?: (repo: string, base: string) => Promise<PullRequestState[]>;
  sleep?: (ms: number) => Promise<void>;
  cap?: number;
}

const realGetPull = async (repo: string, prNumber: number) =>
  (await import("./github.ts")).pullRequest(repo, prNumber);
const realListOpenInto = async (repo: string, base: string) =>
  (await import("./github.ts")).openPullRequestsInto(repo, base);
const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * Something moved that could have given a session's pull request conflicts:
 * find out from GitHub, and start a turn if it did.
 *
 * GitHub has **no event** for a pull request becoming unmergeable, so this is
 * how one is noticed. A `push` to a branch checks every open PR based on it —
 * which is how another PR merging ahead of the session's arrives, since a merge
 * is a push to the base. A PR's own `opened`, `reopened`, `synchronize` or
 * retarget checks that PR, which also notices a resolution: a PR that merges
 * cleanly again has its count cleared.
 *
 * Only PRs whose head branch a session owns are polled, so the cost of the
 * common case — a push to a branch with no session PRs against it — is the one
 * list call. One turn per conflicting head: the same unresolved conflict seen
 * again after another push to the base is not news, while a session's own push
 * that still conflicts is.
 */
export async function checkMergeConflicts(
  check: MergeabilityCheck,
  deps: ReviewDeps & MergeabilityDeps = {}
): Promise<void> {
  const findSession = deps.findSession ?? realFindSession;
  const getPull = deps.getPull ?? realGetPull;
  const listOpenInto = deps.listOpenInto ?? realListOpenInto;
  const sleep = deps.sleep ?? realSleep;

  let candidates: PullRequestState[];
  if ("prNumber" in check) {
    const one = await getPull(check.repo, check.prNumber);
    candidates = one ? [one] : [];
  } else {
    candidates = await listOpenInto(check.repo, check.base);
  }

  const owned: { pr: PullRequestState; session: SessionRef }[] = [];
  for (const pr of candidates) {
    if (!pr.headRef || (pr.state && pr.state !== "open")) continue;
    const session = await findSession(pr.headRepo ?? check.repo, pr.headRef);
    if (session?.external_id) owned.push({ pr, session });
  }
  if (owned.length === 0) return;

  const { checking } = conflictState();
  await sleep(MERGEABILITY_SETTLE_MS);
  await Promise.all(
    owned.map(async ({ pr, session }) => {
      const key = conflictKey(check.repo, pr.number);
      // Two events for one PR in quick succession (its base and its head both
      // moved) would otherwise race to start the same turn.
      if (checking.has(key)) return;
      checking.add(key);
      try {
        await checkOne(check, pr, session, { ...deps, getPull, sleep });
      } finally {
        checking.delete(key);
      }
    }),
  );
}

async function checkOne(
  check: MergeabilityCheck,
  listed: PullRequestState,
  session: SessionRef,
  deps: ReviewDeps & MergeabilityDeps & Required<Pick<MergeabilityDeps, "getPull" | "sleep">>
): Promise<void> {
  const key = conflictKey(check.repo, listed.number);
  const { tallies } = conflictState();

  let pr: PullRequestState | undefined;
  for (let attempt = 0; attempt < MERGEABILITY_ATTEMPTS; attempt++) {
    if (attempt > 0) await deps.sleep(MERGEABILITY_POLL_MS);
    pr = await deps.getPull(check.repo, listed.number);
    if (!pr || pr.mergeable !== null) break;
  }
  if (!pr) return;
  if (pr.state && pr.state !== "open") return;
  if (pr.mergeable === null) {
    console.log(`[GitHub Handler] GitHub never settled whether ${key} merges; leaving it`);
    return;
  }
  if (pr.mergeable) {
    if (tallies.delete(key)) {
      console.log(`[GitHub Handler] ${key} merges cleanly again; conflict count cleared`);
    }
    return;
  }

  const tally = tallies.get(key) ?? { turns: 0, capped: false };
  if (pr.headSha && tally.notifiedHead === pr.headSha) {
    console.log(`[GitHub Handler] ${key} still conflicts at ${pr.headSha.slice(0, 7)}; already said`);
    return;
  }
  tally.turns += 1;
  tally.notifiedHead = pr.headSha;
  tallies.set(key, tally);

  const conflict: MergeConflict = {
    repo: check.repo,
    prNumber: pr.number,
    branch: pr.headRef ?? listed.headRef!,
    base: pr.baseRef ?? ("base" in check ? check.base : "its base"),
    ...(pr.headSha && { headSha: pr.headSha }),
    ...(pr.title && { prTitle: pr.title }),
    ...(pr.url && { prUrl: pr.url }),
    cause: check.cause,
  };
  const externalId = session.external_id!;
  const cap = deps.cap ?? CONFLICT_CAP;
  const post = deps.post ?? realPost;

  if (tally.turns > cap) {
    if (!tally.capped) {
      tally.capped = true;
      console.warn(`[GitHub Handler] ${key} has conflicted ${tally.turns} times; not starting another turn`);
      const channel = codeChannelFromExternalId(externalId);
      if (channel) await post(channel, composeConflictStopNotice(conflict, cap));
    }
    return;
  }

  console.log(
    `[GitHub Handler] ${key} conflicts with ${conflict.base} (after ${check.cause}) → ` +
      `session ${session.id} (${externalId}) turn ${tally.turns}/${cap}`,
  );
  const startTurn = deps.startTurn ?? realStartTurn;
  await startTurn({
    text: composeConflictTurnText(conflict, { attempt: tally.turns, cap }),
    externalId,
    traceName: "github-conflict",
    identity: portalIdentity(defaultPortalOwner()),
    traceMetadata: {
      repo: conflict.repo,
      pr: String(conflict.prNumber),
      branch: conflict.branch,
      base: conflict.base,
      cause: check.cause,
      attempt: String(tally.turns),
    },
    context: { originChannel: "slack" },
    deliveryMode: "auto",
    quiet: true,
    replyTarget: { channel: "slack", externalId },
    replyFn: relayToCodeChannel(
      externalId,
      post,
      `${session.id}'s answer to a conflict on ${key}`,
      deps.flushArchive ?? realFlushArchive,
    ),
  });
}

/** Forget every conflict count. Tests only. */
export function resetGitHubConflictState(): void {
  const g = globalThis as { __caddieGitHubConflicts?: unknown };
  delete g.__caddieGitHubConflicts;
}

/** Drop every pending batch. Tests only. */
export function resetGitHubBatches(): void {
  for (const batch of batches().values()) clearTimeout(batch.timer);
  batches().clear();
}

/** Forget every automated review count. Tests only. */
export function resetGitHubBotReviewState(): void {
  const g = globalThis as { __caddieGitHubBotReviews?: unknown };
  delete g.__caddieGitHubBotReviews;
}

/** Forget every failure count and handled run. Tests only. */
export function resetGitHubCiState(): void {
  const g = globalThis as { __caddieGitHubCi?: unknown };
  delete g.__caddieGitHubCi;
}
