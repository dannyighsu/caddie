/**
 * Which branch a coding session's next turn is handed, and which one the
 * conversation keeps afterwards.
 *
 * A cloud coding turn runs in a container whose disk does not survive a sleep,
 * while its transcript does. A resumed turn therefore has an agent that
 * remembers a working tree that is gone, and the recovery — re-clone, check the
 * session's branch out — only works if the turn is *told* the branch name. The
 * transcript holds it in the sense that it was typed there once; the
 * conversation record holds it in the sense that reading it cannot go wrong.
 * This module is that record's two rules. See MAT-164, `AgentInput.branch` and
 * `harness/src/executor/worktree.ts`.
 *
 * Pure on purpose, the way ./session-entry is: the rules are what's worth
 * testing, and they are otherwise two lines buried in the middle of a function
 * that also talks to Slack, Postgres and the launcher. ./messaging and
 * ./portal-run are the parts that do the talking.
 *
 * The branch here is the one the *next turn is handed*. Which GitHub events
 * reach the session is a different record — every `(repo, branch)` pair it
 * holds, in `session_refs` — and a finished turn is only one of the two ways a
 * pair is learned (`refAfterRun`); the other is the session's marker on a pull
 * request, which doesn't need the turn to finish. See ./github-handler.
 */

/** As much of a conversation as these rules need. */
export interface BranchRecord {
  /** The branch last recorded for this conversation, or null if none is. */
  branch: string | null;
}

/** As much of a conversation as `refAfterRun` needs. */
export interface RefRecord {
  /** The repo the session was opened on, or null if its brief named none. */
  repo: string | null;
}

/** As much of a run's result as these rules need. */
export interface BranchResult {
  /** The branch the run's work ended on, observed from its work tree. */
  branch?: string;
}

/**
 * The branch to launch this turn with, from the conversation's record.
 *
 * `undefined` rather than null because that is what `AgentInput.branch` omits
 * to, and omitting it is correct in both cases it happens: a session's first
 * turn, which has no branch yet because the agent hasn't named one, and every
 * conversation that is not a coding session at all.
 */
export function branchForTurn(conversation: BranchRecord): string | undefined {
  return conversation.branch ?? undefined;
}

/**
 * The branch to persist after a run, or `null` to leave the record untouched.
 *
 * Two rules, and the second is the one that matters:
 *
 * - **A reported branch always wins.** The runner reads it off the work tree
 *   rather than taking the agent's word, so a turn that created the branch,
 *   switched to a different one, or had its work rescued onto `wip/<lane>`
 *   corrects the record by doing it. This is why the branch is not pinned the
 *   way the executor is: where a conversation runs must never move, but where
 *   its code sits is a fact the next turn is entitled to change.
 * - **Silence never erases.** A run that reported no branch is not a run that
 *   says there is no branch: it is a dispatch that never reached a container, a
 *   turn that answered a question without touching the checkout, or a container
 *   whose workspace isn't a repo. Writing null there would lose the one name
 *   the next turn needs, which is precisely the failure this field exists to
 *   prevent — the record would forget exactly when the disk did.
 */
export function branchAfterRun(
  conversation: BranchRecord,
  result: BranchResult
): string | null {
  if (!result.branch) return null;
  if (result.branch === conversation.branch) return null;
  return result.branch;
}

/**
 * Branches that are never one session's work, whatever a work tree says.
 *
 * A turn that only read code ends clean on the default branch and reports it.
 * Handing that to the next turn is harmless; routing on it is not — every
 * failing CI run on `main` would become a turn of whichever session last sat
 * there. The runner's own rescue never leaves work on these (it moves it to
 * `wip/<lane>`), so nothing a session wrote is lost by refusing them here.
 */
const SHARED_BRANCHES = new Set(["main", "master", "develop", "trunk", "HEAD"]);

/**
 * The `(repo, branch)` pair a finished run proves is this session's, or null.
 *
 * The repo is the one the session opened on: the runner reports the branch of
 * the checkout at the workspace root, which is that repo's clone. Work in any
 * other repo is learned from its pull request's marker instead, which names
 * the repo itself. Recorded on every turn that reports a branch, not only when
 * the branch changed — recording an existing pair is a no-op, and it is what
 * re-claims a pair another session had taken.
 */
export function refAfterRun(
  conversation: RefRecord,
  result: BranchResult
): { repo: string; branch: string } | null {
  if (!conversation.repo || !result.branch) return null;
  if (SHARED_BRANCHES.has(result.branch)) return null;
  return { repo: conversation.repo, branch: result.branch };
}
