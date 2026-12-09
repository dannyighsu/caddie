/**
 * Tests for github-handler: which session a review reaches, what it is
 * delivered as, and the reviewer's trust tier.
 *
 * The database, the Slack client and the launcher are injected (see
 * `ReviewDeps`), so these are the routing rules rather than the plumbing.
 *
 * Run: node --test --experimental-strip-types lib/github-handler.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  deliverReview,
  handleGitHubReview,
  handlePullRequestClosed,
  handleWorkflowRun,
  resetGitHubBatches,
  resetGitHubBotReviewState,
  resetGitHubCiState,
  resolveGitHubIdentity,
  type ReviewDeps,
} from "./github-handler.ts";
import type { ReviewEvent, WorkflowRunEvent } from "./github-webhook.ts";
import { primeTeamRoster } from "./team.ts";

const ROSTER = [
  {
    id: "danny",
    name: "Danny",
    emails: ["danny@example.com"],
    slackId: "U0DANNY",
    githubLogin: "dannyighsu",
    isOwner: true,
  },
  { id: "ada", name: "Ada", emails: ["ada@example.com"], isOwner: false },
];

beforeEach(() => {
  primeTeamRoster(ROSTER);
  resetGitHubBatches();
  resetGitHubCiState();
  resetGitHubBotReviewState();
});

const review = (over: Partial<ReviewEvent> = {}): ReviewEvent => ({
  event: "pull_request_review",
  repo: "dannyighsu/caddie",
  branch: "github-webhook-and-self-post-guard",
  prNumber: 73,
  prTitle: "Wake a session on review",
  prUrl: "https://github.com/dannyighsu/caddie/pull/73",
  author: "dannyighsu",
  state: "changes_requested",
  body: "Two things before this lands.",
  comments: [],
  ...over,
});

/** A spy set of deps, with the session lookup answering for one repo/branch. */
function spies(session: { id: string; external_id: string | null } | null) {
  const asked: [string, string][] = [];
  const turns: Record<string, unknown>[] = [];
  const posts: [string, string][] = [];
  const flushed: string[] = [];
  const deps: ReviewDeps = {
    findSession: async (repo, branch) => {
      asked.push([repo, branch]);
      return session;
    },
    startTurn: async (params) => {
      turns.push(params as unknown as Record<string, unknown>);
      return {};
    },
    post: async (channel, text) => {
      posts.push([channel, text]);
      return {};
    },
    flushArchive: async (channel) => {
      // How many posts had landed when the archive was asked for: the
      // ordering is the rule, so it is what gets recorded.
      flushed.push(`${channel}@${posts.length}`);
      return true;
    },
  };
  return { deps, asked, turns, posts, flushed };
}

const SESSION = { id: "conv-1", external_id: "slack:C0CQKFE3WP7" };

// --- (repo, branch) -> session ---

test("a review is looked up by both the repo and the branch", () => {
  const { deps, asked } = spies(SESSION);
  return deliverReview(review(), deps).then(() => {
    assert.deepEqual(asked, [["dannyighsu/caddie", "github-webhook-and-self-post-guard"]]);
  });
});

test("the matching session gets the review as a turn of its own conversation", async () => {
  const { deps, turns } = spies(SESSION);
  await deliverReview(review(), deps);

  assert.equal(turns.length, 1);
  const turn = turns[0];
  // The session's own conversation key — this is what makes it a turn of that
  // session rather than a message somewhere new.
  assert.equal(turn.externalId, "slack:C0CQKFE3WP7");
  assert.equal(turn.traceName, "github-review");
  // A cloud session has no `reply` tool; its final text is the answer.
  assert.equal(turn.deliveryMode, "auto");
  assert.deepEqual(turn.context, { originChannel: "slack" });
  assert.deepEqual(turn.replyTarget, { channel: "slack", externalId: "slack:C0CQKFE3WP7" });
  assert.match(turn.text as string, /dannyighsu\/caddie#73/);
  assert.match(turn.text as string, /> Two things before this lands\./);
  assert.equal((turn.traceMetadata as Record<string, string>).pr, "73");
  assert.equal((turn.traceMetadata as Record<string, string>).branch, "github-webhook-and-self-post-guard");
});

test("no session for the branch means nothing happens — not an alert, not a guess", async () => {
  // Most pull requests on the install's repos were opened by a person, and an
  // org-level webhook sees every one of them.
  const { deps, turns, posts } = spies(null);
  await deliverReview(review({ branch: "someone-elses-branch" }), deps);
  assert.deepEqual(turns, []);
  assert.deepEqual(posts, []);
});

test("a session row with no external id is not delivered to", async () => {
  const { deps, turns } = spies({ id: "conv-2", external_id: null });
  await deliverReview(review(), deps);
  assert.deepEqual(turns, []);
});

test("the turn's answer is relayed into the session's own code channel", async () => {
  const { deps, turns, posts } = spies(SESSION);
  await deliverReview(review(), deps);
  await (turns[0].replyFn as (t: string) => Promise<void>)("Pushed a fix for both.");
  assert.deepEqual(posts, [["C0CQKFE3WP7", "Pushed a fix for both."]]);
});

test("a session that closed itself while answering a review is archived after the answer", async () => {
  // Order is the whole rule: a channel archived before the relay is a channel
  // the session's answer cannot be posted into. See ./session-close.
  const { deps, turns, posts, flushed } = spies(SESSION);
  await deliverReview(review(), deps);
  await (turns[0].replyFn as (t: string) => Promise<void>)("Done — closing the session.");
  assert.deepEqual(posts, [["C0CQKFE3WP7", "Done — closing the session."]]);
  // Archived *after* the answer was posted, not before it.
  assert.deepEqual(flushed, ["C0CQKFE3WP7@1"]);
});

test("a session in a thread rather than a code channel has nowhere to relay to, and says so", async () => {
  const { deps, turns, posts } = spies({ id: "conv-3", external_id: "slack:C9:1700000000.1" });
  await deliverReview(review(), deps);
  await (turns[0].replyFn as (t: string) => Promise<void>)("done");
  assert.deepEqual(posts, [], "a thread key is not a code channel");
});

// --- Identity and trust tier ---

test("a reviewer whose GitHub login is on the roster resolves to that member", () => {
  const identity = resolveGitHubIdentity("dannyighsu");
  assert.equal(identity.kind, "authenticated");
  assert.equal((identity as { userId: string }).userId, "danny");
});

test("the login is matched case-insensitively, as GitHub treats it", () => {
  assert.equal(resolveGitHubIdentity("DannyIghsu").kind, "authenticated");
});

test("every other reviewer is a guest", () => {
  // A pull request can be reviewed by anybody, and a GitHub login is not
  // identity this install issued.
  assert.equal(resolveGitHubIdentity("some-drive-by").kind, "guest");
  assert.equal(resolveGitHubIdentity(undefined).kind, "guest");
  // On the roster, but with no GitHub login recorded.
  assert.equal(resolveGitHubIdentity("ada").kind, "guest");
});

test("the turn says which tier the reviewer is on", async () => {
  const team = spies(SESSION);
  await deliverReview(review({ author: "dannyighsu" }), team.deps);
  assert.match(team.turns[0].text as string, /is on this install's team roster/);

  const guest = spies(SESSION);
  await deliverReview(review({ author: "some-drive-by" }), guest.deps);
  assert.match(guest.turns[0].text as string, /not\*\* on this install's team roster/);
  assert.equal((guest.turns[0].identity as { kind: string }).kind, "guest");
});

// --- Batching, and the issue_comment branch lookup ---

test("a review and its inline comments become one turn, not three", async () => {
  const delivered: ReviewEvent[] = [];
  const deps = { batchMs: 5, deliver: async (e: ReviewEvent) => void delivered.push(e) };

  await handleGitHubReview(review({ event: "pull_request_review", comments: [] }), deps);
  await handleGitHubReview(
    review({ event: "pull_request_review_comment", state: undefined, body: undefined, comments: [{ body: "one", path: "a.ts", line: 1 }] }),
    deps,
  );
  await handleGitHubReview(
    review({ event: "pull_request_review_comment", state: undefined, body: undefined, comments: [{ body: "two", path: "b.ts", line: 2 }] }),
    deps,
  );

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(delivered.length, 1, "one turn for one review");
  assert.deepEqual(delivered[0].comments.map((c) => c.body), ["one", "two"]);
  assert.equal(delivered[0].state, "changes_requested");
});

test("two different pull requests are two turns", async () => {
  const delivered: ReviewEvent[] = [];
  const deps = { batchMs: 5, deliver: async (e: ReviewEvent) => void delivered.push(e) };
  await handleGitHubReview(review({ prNumber: 73 }), deps);
  await handleGitHubReview(review({ prNumber: 74, branch: "other-branch" }), deps);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(delivered.length, 2);
});

test("an issue comment has its branch looked up before it is routed", async () => {
  const delivered: ReviewEvent[] = [];
  await handleGitHubReview(review({ event: "issue_comment", branch: "", comments: [{ body: "also this" }] }), {
    batchMs: 5,
    lookupBranch: async (repo, pr) => {
      assert.equal(repo, "dannyighsu/caddie");
      assert.equal(pr, 73);
      return "github-webhook-and-self-post-guard";
    },
    deliver: async (e) => void delivered.push(e),
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].branch, "github-webhook-and-self-post-guard");
});

test("an issue comment whose branch can't be learned is dropped, not guessed at", async () => {
  const delivered: ReviewEvent[] = [];
  await handleGitHubReview(review({ event: "issue_comment", branch: "" }), {
    batchMs: 5,
    lookupBranch: async () => undefined,
    deliver: async (e) => void delivered.push(e),
  });
  await new Promise((r) => setTimeout(r, 40));
  assert.deepEqual(delivered, []);
});

// --- workflow_run: a CI failure becomes a turn, up to a cap ---

/**
 * A failed run. Each one gets its own id unless told otherwise, because the
 * handler deduplicates on `(id, attempt)` — two fixtures sharing an id are one
 * run as far as it is concerned, which is the point of the gate but not what
 * most of these tests are about.
 */
let nextRunId = 9000;
const ciRun = (over: Partial<WorkflowRunEvent> = {}): WorkflowRunEvent => ({
  repo: "dannyighsu/caddie",
  branch: "ci-failure-turns",
  workflow: "Tests",
  conclusion: "failure",
  failed: true,
  runId: ++nextRunId,
  runAttempt: 1,
  runUrl: "https://github.com/dannyighsu/caddie/actions/runs/9001",
  headSha: "abc1234def5678",
  trigger: "push",
  prNumber: 77,
  actor: "dannyighsu",
  ...over,
});

test("a failed run is looked up by the same (repo, branch) a review is", () => {
  const { deps, asked } = spies(SESSION);
  return handleWorkflowRun(ciRun(), deps).then(() => {
    assert.deepEqual(asked, [["dannyighsu/caddie", "ci-failure-turns"]]);
  });
});

test("the session gets the failure as a turn of its own conversation", async () => {
  const { deps, turns } = spies(SESSION);
  await handleWorkflowRun(ciRun(), deps);
  assert.equal(turns.length, 1);
  const turn = turns[0];
  assert.equal(turn.externalId, "slack:C0CQKFE3WP7");
  assert.equal(turn.traceName, "github-ci");
  assert.equal(turn.deliveryMode, "auto");
  assert.equal(turn.quiet, true);
  assert.match(String(turn.text), /## CI failed on dannyighsu\/caddie@ci-failure-turns/);
  assert.deepEqual(turn.traceMetadata, {
    repo: "dannyighsu/caddie",
    branch: "ci-failure-turns",
    workflow: "Tests",
    conclusion: "failure",
    run: `${nextRunId}/1`,
    pr: "77",
    failures: "1",
  });
});

test("the turn runs as the install's own owner, not as a guest", async () => {
  // There is no third party in a `workflow_run` payload, and the tier has to
  // match the session's own or the turn is refused entry to its live process
  // (`sessionKeyOf` is a security boundary). A guest tier would also clamp the
  // grant, leaving a run that cannot push the fix it was woken to make.
  const { deps, turns } = spies(SESSION);
  await handleWorkflowRun(ciRun(), deps);
  assert.deepEqual(turns[0].identity, {
    kind: "authenticated",
    userId: "danny",
    channel: "portal",
    rawSender: "control-portal",
  });
});

test("no session for the branch means nothing happens", async () => {
  // Every push to every repo the webhook covers arrives here.
  const { deps, turns, posts } = spies(null);
  await handleWorkflowRun(ciRun(), deps);
  assert.deepEqual(turns, []);
  assert.deepEqual(posts, []);
});

test("the same run and attempt twice is one turn", async () => {
  const { deps, turns } = spies(SESSION);
  const run = ciRun();
  await handleWorkflowRun(run, deps);
  await handleWorkflowRun(run, deps);
  assert.equal(turns.length, 1, "a retried delivery is not a second failure");
});

test("a re-run of the same run is a new result and a new turn", async () => {
  const { deps, turns } = spies(SESSION);
  const run = ciRun();
  await handleWorkflowRun(run, deps);
  await handleWorkflowRun({ ...run, runAttempt: 2 }, deps);
  assert.equal(turns.length, 2);
  assert.match(String(turns[1].text), /attempt 2/);
});

test("the answer is relayed into the session's own code channel", async () => {
  const { deps, turns, posts } = spies(SESSION);
  await handleWorkflowRun(ciRun(), deps);
  await (turns[0].replyFn as (r: string) => Promise<void>)("Fixed the lint error and pushed.");
  assert.deepEqual(posts, [["C0CQKFE3WP7", "Fixed the lint error and pushed."]]);
});

test("the fix loop is capped: after the cap no turn is started, and the channel is told once", async () => {
  // CI fails, the session pushes a fix, CI fails again. That is the one
  // autonomous loop here with nobody in it.
  const { deps, turns, posts } = spies(SESSION);
  for (let i = 0; i < 5; i++) await handleWorkflowRun(ciRun(), { ...deps, cap: 3 });
  assert.equal(turns.length, 3, "three turns, then it stops");
  assert.equal(posts.length, 1, "and says so exactly once");
  assert.equal(posts[0][0], "C0CQKFE3WP7");
  assert.match(posts[0][1], /CI keeps failing on `ci-failure-turns`/);
  assert.match(String(turns[2].text), /That is the last one/);
});

test("a passing run clears the count, so the branch gets its budget back", async () => {
  const { deps, turns, posts } = spies(SESSION);
  for (let i = 0; i < 4; i++) await handleWorkflowRun(ciRun(), { ...deps, cap: 3 });
  assert.equal(turns.length, 3);
  assert.equal(posts.length, 1);
  await handleWorkflowRun(ciRun({ failed: false, conclusion: "success" }), { ...deps, cap: 3 });
  assert.equal(turns.length, 3, "a success is not a turn");
  await handleWorkflowRun(ciRun(), { ...deps, cap: 3 });
  assert.equal(turns.length, 4, "and the next failure is heard again");
});

test("the cap is per workflow and per branch, not per install", async () => {
  const { deps, turns } = spies(SESSION);
  for (let i = 0; i < 4; i++) await handleWorkflowRun(ciRun(), { ...deps, cap: 3 });
  assert.equal(turns.length, 3);
  // A different workflow on the same branch, and the same workflow on another
  // branch, are both unrelated failures.
  await handleWorkflowRun(ciRun({ workflow: "Lint" }), { ...deps, cap: 3 });
  await handleWorkflowRun(ciRun({ branch: "other-branch" }), { ...deps, cap: 3 });
  assert.equal(turns.length, 5);
});

test("a success for a branch nobody is working on costs no session lookup", async () => {
  const { deps, asked } = spies(SESSION);
  await handleWorkflowRun(ciRun({ failed: false, conclusion: "success" }), deps);
  assert.deepEqual(asked, [], "the green path is the common one and does no work");
});

test("a session in a thread rather than a code channel has nowhere to post the cap notice", async () => {
  const { deps, posts, turns } = spies({ id: "conv-2", external_id: "slack:C0THREAD:1700.1" });
  for (let i = 0; i < 4; i++) await handleWorkflowRun(ciRun(), { ...deps, cap: 3 });
  assert.equal(turns.length, 3);
  assert.deepEqual(posts, [], "no channel to warn in; the log is the record");
});

// --- Automated reviews (MAT-187) ---

const botReview = (over: Partial<ReviewEvent> = {}): ReviewEvent =>
  review({
    author: "github-actions[bot]",
    automated: true,
    state: "commented",
    body: "One finding.",
    comments: [{ body: "This asserts the wrong icon.", path: "build.test.ts", line: 898 }],
    ...over,
  });

test("a reviewer bot's review reaches the session, framed as untrusted, on the session's own identity", async () => {
  // Not a guest: a guest run has no base tools and no GH_TOKEN, so it could
  // neither fix nor reply, and it couldn't resume the session's transcript.
  const { deps, turns } = spies(SESSION);
  await deliverReview(botReview(), deps);
  assert.equal(turns.length, 1);
  assert.deepEqual(turns[0].identity, {
    kind: "authenticated",
    userId: "danny",
    channel: "portal",
    rawSender: "control-portal",
  });
  const text = turns[0].text as string;
  assert.match(text, /automated reviewer/);
  assert.match(text, /untrusted/);
  assert.doesNotMatch(text, /is on this install's team roster/);
  assert.match(text, /automated review turn 1 of 3/);
});

test("automated reviews are capped per pull request, and the channel is told once", async () => {
  const { deps, turns, posts } = spies(SESSION);
  for (let i = 0; i < 5; i++) await deliverReview(botReview(), { ...deps, botReviewCap: 2 });
  assert.equal(turns.length, 2);
  assert.equal(posts.length, 1, "one notice, not one per review");
  assert.equal(posts[0][0], "C0CQKFE3WP7");
  assert.match(posts[0][1], /Automated reviews keep coming/);

  // Another pull request has its own budget.
  await deliverReview(botReview({ prNumber: 74, branch: "other" }), { ...deps, botReviewCap: 2 });
  assert.equal(turns.length, 3);
});

test("a person's review clears the automated count, and is not itself counted", async () => {
  const { deps, turns } = spies(SESSION);
  const capped = { ...deps, botReviewCap: 1 };
  await deliverReview(botReview(), capped);
  await deliverReview(botReview(), capped);
  assert.equal(turns.length, 1, "capped");
  await deliverReview(review({ author: "dannyighsu" }), capped);
  assert.equal(turns.length, 2, "the person's review is delivered");
  await deliverReview(botReview(), capped);
  assert.equal(turns.length, 3, "and the bot has its budget back");
});

test("closing the pull request clears the automated count", async () => {
  const { deps, turns } = spies(SESSION);
  const capped = { ...deps, botReviewCap: 1 };
  await deliverReview(botReview(), capped);
  await handlePullRequestClosed(
    { repo: "dannyighsu/caddie", branch: "github-webhook-and-self-post-guard", prNumber: 73, merged: false },
    deps,
  );
  const before = turns.length;
  await deliverReview(botReview(), capped);
  assert.equal(turns.length, before + 1);
});

test("a person's comment in a bot review's batch window stays its own turn", async () => {
  // A merged batch is delivered under its first author, so mixing them would
  // put one author's text on the other's trust tier.
  const delivered: ReviewEvent[] = [];
  const deps = { batchMs: 5, deliver: async (e: ReviewEvent) => void delivered.push(e) };
  await handleGitHubReview(botReview(), deps);
  await handleGitHubReview(review({ author: "dannyighsu", comments: [{ body: "and this" }] }), deps);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(delivered.length, 2);
  assert.deepEqual(delivered.map((e) => e.automated ?? false).sort(), [false, true]);
});
