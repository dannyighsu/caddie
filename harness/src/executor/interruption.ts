/**
 * A run interrupted by the runner being shut down
 *
 * The container platform stops instances on its own schedule — a rollout of a
 * new image, host maintenance — and it does so by sending `SIGTERM` to the
 * container's main process, then `SIGKILL` if it is still running fifteen
 * minutes later (Cloudflare Containers, "Rollouts": "The process has up to 15
 * minutes to exit after `SIGTERM`"). Until this module, a turn caught by that
 * died as `claude session exited with code 143: no output`: a generic agent
 * failure, nothing said to the conversation, and whatever the turn had not yet
 * pushed went down with the disk. That was a coding session 29 minutes into its
 * work on 2026-12-09, during the redeploy that made `caddie-runner` version 10.
 *
 * Fifteen minutes is plenty to do better, so the runner now treats `SIGTERM` as
 * a request to stop *this turn* cleanly (`Runner.interrupt`):
 *
 *   1. Stop the engine. The turn cannot finish in the time left, and a turn
 *      still writing to the tree is not one anything can commit.
 *   2. Secure the work tree exactly as every turn does (./worktree.ts) — the
 *      same staging, the same refusal to push to the default branch or to
 *      force — but with a commit message that says why it exists.
 *   3. Report the run as a **named** failure: `AgentResult.interruption` says
 *      what happened and where the work is, and the text the person sees says
 *      it was a redeploy, not a crash, and that replying resumes the turn.
 *   4. Keep answering polls until the orchestrator has collected that result,
 *      then exit — before the platform has to `SIGKILL` anything.
 *
 * **Why the next message resumes it rather than an automatic retry.** The
 * conversation keeps its session id, its transcript and (via `result.branch`)
 * its branch, so a reply continues exactly where the turn stopped. A retry
 * would also work, but it would be a second full turn nobody asked for,
 * launched into a platform that is in the middle of replacing instances — the
 * replacement may itself be rolled — and re-running a long prompt that the
 * person, now told what happened, may well want to change. A redeploy is a
 * deliberate act by the operator, not a flake, so handing the decision back to
 * the person is the honest answer. It also keeps "one run per lane" trivially
 * true: the interrupted run ends, the lane frees, and nothing starts until a
 * message does. (The orchestrator's automatic re-dispatch on a *lost* run,
 * MAT-181, is untouched: that is for an instance that vanished without saying
 * anything, which is still what a run looks like if the platform kills it
 * before this path can report.)
 */

import type { RunInterruption } from "../agent/types.js";
import type { SecuredWork } from "./worktree.js";

/**
 * The failure's name, as it appears at the head of `AgentResult.error` and in
 * the run ledger. Stable on purpose: it is what a person searches the logs for.
 */
export const RUNNER_REDEPLOY = "interrupted by a runner redeploy";

/**
 * The WIP commit's message. The first line is what shows up in `git log
 * --oneline` on the session branch, which is where the next turn looks first.
 */
export function interruptedCommitMessage(label: string): string {
  return (
    `WIP: interrupted by a runner redeploy\n\n` +
    `Committed by the ephemeral runner for cloud session ${label}: the container ` +
    `was told to shut down (SIGTERM) while this turn was still running, so the ` +
    `runner stopped the agent and saved what it had left in the work tree. ` +
    `Unfinished work — the next turn continues from here.`
  );
}

/** Fold what securing the work tree came to into the interruption record. */
export function interruptionFrom(secured: SecuredWork): RunInterruption {
  const wipPushed = secured.kind === "secured";
  return {
    reason: "runner-redeploy",
    wipPushed,
    ...(secured.branch ? { branch: secured.branch } : {}),
    ...(secured.commit ? { commit: secured.commit } : {}),
    ...(secured.kind === "failed" ? { wipError: secured.error ?? "no reason given" } : {}),
    ...(secured.kind === "no-repo" ? { noRepo: true } : {}),
    ...(secured.rescuedFrom ? { rescuedFrom: secured.rescuedFrom } : {}),
  };
}

/** `AgentResult.error` for an interrupted run: the name, then the facts. */
export function interruptionError(i: RunInterruption, cause?: string): string {
  const where = i.wipPushed
    ? `work in progress pushed to ${i.branch}${i.commit ? ` at ${i.commit}` : ""}`
    : i.wipError
      ? `work in progress NOT saved: ${i.wipError}`
      : i.noRepo
        ? "no git checkout in the workspace, nothing to push"
        : `nothing unsaved to push${i.branch ? ` (branch ${i.branch})` : ""}`;
  return (
    `Run ${RUNNER_REDEPLOY}: the container was told to shut down mid-turn; ${where}.` +
    (cause ? ` Engine: ${cause}` : "")
  );
}

/**
 * What the conversation is told. Written for the person, not the log: it was a
 * redeploy and not a crash, whether their work was saved and where, and what
 * to do next.
 */
export function describeInterruption(i: RunInterruption): string {
  const head =
    `⚠️ This turn was interrupted by a runner redeploy — the container running ` +
    `it was replaced mid-turn. It didn't crash, and it didn't finish.`;

  let saved: string;
  if (i.wipPushed) {
    saved =
      `Its work in progress was committed and pushed to \`${i.branch}\`` +
      (i.commit ? ` at \`${i.commit}\`` : "") +
      ` as a WIP commit` +
      (i.rescuedFrom
        ? ` (it was on ${i.rescuedFrom === "a detached HEAD" ? i.rescuedFrom : `\`${i.rescuedFrom}\``}, which isn't this session's branch, so it went to one of its own)`
        : "") +
      `.`;
  } else if (i.wipError) {
    saved =
      `The runner could not push its work in progress, so anything this turn ` +
      `hadn't pushed itself is lost: ${i.wipError}`;
  } else if (i.noRepo) {
    saved =
      `The runner found no git checkout at the root of the workspace, so it had ` +
      `nothing it could push. If this turn cloned a repository somewhere else, ` +
      `whatever it hadn't pushed itself is lost.`;
  } else {
    saved =
      `There were no unpushed changes to save` +
      (i.branch ? `; everything it did is already on \`${i.branch}\`` : "") +
      `.`;
  }

  const next = i.noRepo
    ? `Reply here to pick the turn up again.`
    : `Reply here to resume the turn: the next one continues this conversation ` +
      `from the branch.`;

  return `${head}\n\n${saved}\n\n${next}`;
}
