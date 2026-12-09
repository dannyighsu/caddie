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
 * How the session is found: on `(repo, branch)`. A conversation records the
 * branch its work is on after every run (./session-branch) and the repo it is
 * on when it is opened (`open_session`), and `getSessionByRepoBranch` is the
 * pair. Branch alone would be ambiguous — `main` and anything named after a
 * ticket exist in several repos at once — and waking the wrong session is worse
 * than waking none.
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
 * it is the one place here with a cap.
 */

import { codeChannelFromExternalId } from "./session-sweep.ts";
import { teamLookup } from "@caddie/harness";
import { teamRoster } from "./team.ts";
import { defaultPortalOwner, portalIdentity, type ResolvedIdentity } from "./identity.ts";
import type { InboundMessageParams } from "./messaging.ts";
import {
  composeCiStopNotice,
  composeCiTurnText,
  composeTurnText,
  createDeliveryGate,
  mergeEvents,
  needsBranch,
  type ReviewEvent,
  type WorkflowRunEvent,
} from "./github-webhook.ts";

// The database, the launcher and the Slack client are reached through dynamic
// imports rather than named at the top of the file. Each of them pulls in most
// of the portal — Postgres, Redis, the harness launcher — and this module's
// rules (which session a review belongs to, what the turn says, what tier the
// reviewer is on) are worth testing on their own. A static import would mean
// standing all of that up to assert on a routing decision. The route passes no
// deps and gets the real three; a test passes its own and loads none of them.
const realFindSession = async (repo: string, branch: string) =>
  (await import("./db.ts")).getSessionByRepoBranch(repo, branch);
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
  findSession?: (
    repo: string,
    branch: string
  ) => Promise<{ id: string; external_id: string | null } | null>;
  /** Starts the turn. Defaults to `handleInboundMessage`. */
  startTurn?: (params: InboundMessageParams) => Promise<unknown>;
  /** Posts the turn's answer into the session's channel. Defaults to `sendMessage`. */
  post?: (channel: string, text: string) => Promise<unknown>;
  /**
   * Archives the channel if the session closed itself during this turn.
   * Defaults to `flushArchive` — see ./session-close.
   */
  flushArchive?: (channel: string) => Promise<unknown>;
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
  const key = `${event.repo.toLowerCase()}#${event.prNumber}`;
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

  const identity = resolveGitHubIdentity(event.author);
  const trusted = identity.kind === "authenticated";
  const text = composeTurnText(event, { trusted });
  const externalId = session.external_id;

  console.log(
    `[GitHub Handler] ${event.event} on ${event.repo}#${event.prNumber} → session ${session.id} ` +
      `(${externalId}, branch ${event.branch}) author=${event.author ?? "unknown"} ` +
      `identity=${identity.kind}${identity.kind === "authenticated" ? `:${identity.userId}` : ""} ` +
      `comments=${event.comments.length}`,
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

/** Drop every pending batch. Tests only. */
export function resetGitHubBatches(): void {
  for (const batch of batches().values()) clearTimeout(batch.timer);
  batches().clear();
}

/** Forget every failure count and handled run. Tests only. */
export function resetGitHubCiState(): void {
  const g = globalThis as { __caddieGitHubCi?: unknown };
  delete g.__caddieGitHubCi;
}
