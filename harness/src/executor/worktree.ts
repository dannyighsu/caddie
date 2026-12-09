/**
 * Securing a coding session's work tree
 *
 * The container's disk is ephemeral and the transcript is not. A session
 * resumed after a sleep therefore has an agent that *remembers* editing a
 * working tree that no longer exists, and will act on that memory — continuity
 * without a filesystem, which is worse than no continuity because it is
 * confident. The defence is that the session's real state lives on a pushed
 * branch (MAT-164, docs/EXECUTORS.md § Resume).
 *
 * `cloud-coding-session` tells the agent to push before its final message.
 * This is the half that doesn't depend on it remembering: after every turn in a
 * container, the runner commits and pushes whatever the turn left behind.
 *
 * ## Why securing rather than refusing
 *
 * The open question on MAT-164 was whether the runner should refuse to report a
 * turn done with an unpushed tree. It shouldn't. A turn is one process, already
 * finished by the time anything here runs, and there is nobody to send back to
 * work: refusing would mean discarding a completed turn's answer *and* still
 * losing the code. The failure being defended against is silent loss, and only
 * a push prevents it. So the runner does the push and says it did.
 *
 * Two things it will not do, because they are destructive rather than
 * protective:
 *
 * - **Never push to the default branch.** Work left dirty on `main` is a
 *   session that skipped `git checkout -b`. The work is still worth keeping, so
 *   it goes to a rescue branch named for the run instead — nothing is lost and
 *   nothing lands on a branch people pull.
 * - **Never rewrite anything.** No amend, no force, no rebase. Only a commit on
 *   top and a fast-forward push. A rejected push is reported, not retried with
 *   force.
 * - **Never commit the agent's own home.** In a container the workspace root is
 *   both the checkout and the place the launcher seeds `config/`, `.claude/` and
 *   the rest into, so what gets staged is narrowed to the repo's own files. See
 *   `seeded-paths.ts`.
 */

import { execFile } from "child_process";
import { promisify } from "util";
import { isSeededPath } from "./seeded-paths.js";

const exec = promisify(execFile);

/** Branch names that are never a session's own, as a fallback when the remote won't say. */
const DEFAULT_BRANCHES = new Set(["main", "master", "trunk"]);

/** A detached HEAD reports this as its "branch name". */
const DETACHED = "HEAD";

/**
 * Identity for the runner's own commits. The image configures no git user, and
 * a commit with none fails — so these are passed per command rather than
 * written into the container's gitconfig, where they would also be attributed
 * the agent's own commits.
 */
const COMMIT_ENV = {
  GIT_AUTHOR_NAME: "caddie-runner",
  GIT_AUTHOR_EMAIL: "runner@caddie.invalid",
  GIT_COMMITTER_NAME: "caddie-runner",
  GIT_COMMITTER_EMAIL: "runner@caddie.invalid",
};

export interface SecuredWork {
  /**
   * - `no-repo`   — the workspace isn't a git checkout; nothing to secure.
   * - `clean`     — committed and pushed already, which is the healthy turn.
   * - `secured`   — the runner committed and/or pushed what the turn left.
   * - `failed`    — it tried and could not. The loudest outcome.
   */
  kind: "no-repo" | "clean" | "secured" | "failed";
  /** The branch the work is on, once known. */
  branch?: string;
  /** Short sha of the tip after securing. */
  commit?: string;
  /** Whether the runner had to commit, i.e. the turn left an uncommitted tree. */
  committed?: boolean;
  /** Whether the runner had to send anything to the remote. */
  pushed?: boolean;
  /** Set when the work was moved off the default branch onto a rescue branch. */
  rescuedFrom?: string;
  /** Why it failed, for `failed`. */
  error?: string;
}

/**
 * A label reduced to something git will accept in a ref name. The caller's
 * label is a lane — whatever the orchestrator keys conversations by, which is a
 * uuid today and need not stay one — so the guarantee that a rescue branch is
 * nameable belongs with the code that builds the ref, not with every caller.
 */
function safeRef(label: string): string {
  return label.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 60) || "unknown";
}

/** How many paths to hand one `git add`, so a big tree can't overrun ARG_MAX. */
const ADD_BATCH = 200;

/** Run a git command in the workspace. Rejects on a non-zero exit. */
async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    env: { ...process.env, ...COMMIT_ENV },
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout.trim();
}

/** Run a git command, returning null instead of throwing. For questions, not actions. */
async function ask(cwd: string, args: string[]): Promise<string | null> {
  try {
    return await git(cwd, args);
  } catch {
    return null;
  }
}

/**
 * The remote's default branch, which is the one never to push to. Asking the
 * remote beats a hardcoded list — plenty of repos use something else — but the
 * symbolic ref only exists if the clone set it up, hence the fallback.
 */
async function isDefaultBranch(cwd: string, branch: string): Promise<boolean> {
  const head = await ask(cwd, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head) return head.replace(/^origin\//, "") === branch;
  return DEFAULT_BRANCHES.has(branch);
}

/**
 * Stage what the turn left behind, minus the agent's own home, and say whether
 * anything ended up in the index.
 *
 * `add -u` first to pick up every change to a path the repo already tracks,
 * deletions included. Then the new files, with the seeded paths dropped —
 * `ls-files --others` rather than a bare `add -A`, because at the workspace root
 * `-A` sweeps up the install's standing instructions, its mounted repos and its
 * message history and commits them into somebody else's repository.
 *
 * Then the index is narrowed again: anything staged under the agent's home is
 * reset back out of it, *tracked paths included*. `add -u` cannot be filtered on
 * the way in for the reason seeded-paths.ts gives — the moment a pathspec list
 * contains an `:(exclude)` element, `git add` treats the whole list as explicit
 * and exits non-zero on any path an ignore rule also covers, which is the normal
 * case here — so the correction happens after the fact, with `git reset` on the
 * paths that actually landed. What that stops is the harness committing its own
 * mounts: a repo that tracks `.claude/skills` (MatildaAI/matilda tracks it as a
 * symlink) had the launcher's unlink staged as a deletion, committed as WIP and
 * pushed. See seeded-paths.ts for why a tracked seeded path is still not the
 * rescue's to commit.
 */
async function stageRepoChanges(workspace: string): Promise<boolean> {
  await git(workspace, ["add", "-u", "--", "."]);

  const others = (await ask(workspace, ["ls-files", "-z", "--others", "--exclude-standard"])) ?? "";
  const newFiles = others.split("\0").filter((p) => p !== "" && !isSeededPath(p));
  for (let i = 0; i < newFiles.length; i += ADD_BATCH) {
    await git(workspace, ["add", "--", ...newFiles.slice(i, i + ADD_BATCH)]);
  }

  const staged = (await ask(workspace, ["diff", "--cached", "-z", "--name-only"])) ?? "";
  const names = staged.split("\0").filter(Boolean);
  const seeded = names.filter(isSeededPath);
  for (let i = 0; i < seeded.length; i += ADD_BATCH) {
    await git(workspace, ["reset", "-q", "--", ...seeded.slice(i, i + ADD_BATCH)]);
  }

  return names.length > seeded.length;
}

/**
 * Make the turn's work survive the container: commit anything uncommitted, push
 * anything unpushed, and report what that took.
 *
 * Never throws. A runner that crashed trying to protect a branch would take the
 * turn's answer down with it, and the answer is the thing the person is waiting
 * for.
 *
 * @param workspace The run's working directory — a coding session clones at its
 *   root, so this is the repo (see `cloud-coding-session`).
 * @param label Short identifier for the run, used in the WIP commit message and
 *   in a rescue branch name.
 * @param opts.commitMessage The WIP commit's message, when the runner has a
 *   better account of why it is committing than "the turn ended without one" —
 *   a turn interrupted by a redeploy (./interruption.ts). Everything else about
 *   securing is identical: the same staging, the same refusals.
 */
export async function secureWorkTree(
  workspace: string,
  label: string,
  opts: { commitMessage?: string } = {}
): Promise<SecuredWork> {
  // `--is-inside-work-tree` rather than a `.git` stat: a workspace that is a
  // subdirectory of some other repo is not this session's checkout.
  const top = await ask(workspace, ["rev-parse", "--show-toplevel"]);
  if (top === null) return { kind: "no-repo" };

  try {
    // An empty repo has no HEAD commit, so there is nothing to push and
    // `rev-parse HEAD` would fail. A dirty one still gets committed below.
    const hasCommits = (await ask(workspace, ["rev-parse", "--verify", "HEAD"])) !== null;
    let branch = await git(workspace, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const dirty = (await git(workspace, ["status", "--porcelain"])) !== "";

    // Unpushed means "reachable from HEAD and from no remote branch". Phrasing
    // it against `--remotes` rather than `@{u}` is what makes the detached and
    // no-upstream cases fall out correctly instead of needing their own
    // branches here — a session that only checked a sha out to read has nothing
    // unpushed, and one whose upstream was never set has everything unpushed.
    const unpushed =
      hasCommits &&
      (await ask(workspace, ["rev-list", "--count", "HEAD", "--not", "--remotes"])) !== "0";

    // Nothing to keep and nowhere it needs to go. A session that only read code
    // ends here, which is why this is checked before the branch it sits on.
    if (!dirty && !unpushed) {
      return {
        kind: "clean",
        branch,
        commit: (await ask(workspace, ["rev-parse", "--short", "HEAD"])) ?? undefined,
      };
    }

    // Stage before deciding there is anything to commit, and let the index
    // answer rather than inferring it from `status`: everything the turn left
    // behind may be in the agent's seeded home, which shares the workspace root
    // with the checkout and is not ours to commit.
    const hasStaged = dirty ? await stageRepoChanges(workspace) : false;

    // A turn that dirtied nothing but the seeded home has nothing of the repo's
    // to keep. Say so rather than pushing a HEAD the remote already has and
    // telling the person their account of the turn was wrong.
    if (!hasStaged && !unpushed) {
      return {
        kind: "clean",
        branch,
        commit: (await ask(workspace, ["rev-parse", "--short", "HEAD"])) ?? undefined,
      };
    }

    const onDefault = branch === DETACHED || (await isDefaultBranch(workspace, branch));

    // Work on the default branch (or a detached HEAD) goes to a branch of its
    // own rather than where people pull from. Done with a refspec rather than a
    // `checkout -b`, which means nothing here moves the work tree and a second
    // rescue of the same session fast-forwards the branch it made the first
    // time instead of failing on a name that already exists. The local commit
    // staying on `main` is harmless: that checkout dies with the container, and
    // the branch is the part that survives.
    let rescuedFrom: string | undefined;
    if (onDefault) {
      rescuedFrom = branch === DETACHED ? "a detached HEAD" : branch;
      branch = `wip/${safeRef(label)}`;
    }

    let committed = false;
    if (hasStaged) {
      await git(workspace, [
        "commit",
        "--no-verify",
        "-m",
        opts.commitMessage ??
          `WIP: work in progress from cloud session ${label}\n\n` +
            `Committed by the ephemeral runner because the turn ended without ` +
            `one. The container's disk does not survive a sleep; this branch ` +
            `does. See MAT-164.`,
      ]);
      committed = true;
    }

    // A fast-forward of a named ref, never `--force`. `-u` on the session's own
    // branch so the next turn's `git status` and `@{u}` work; withheld on a
    // rescue, where it would point the default branch's upstream at the rescue
    // branch.
    await git(workspace, [
      "push",
      "--no-verify",
      ...(rescuedFrom ? [] : ["-u"]),
      "origin",
      `HEAD:refs/heads/${branch}`,
    ]);

    return {
      kind: "secured",
      branch,
      commit: (await ask(workspace, ["rev-parse", "--short", "HEAD"])) ?? undefined,
      committed,
      pushed: true,
      ...(rescuedFrom ? { rescuedFrom } : {}),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: "failed", error: message.trim() };
  }
}

/**
 * What to tell the person, or "" when there is nothing worth saying.
 *
 * A healthy turn says nothing: the agent already pushed and reported it, and a
 * second voice confirming it is noise. The two cases that do speak are the ones
 * where what the agent said and what is true have come apart — it reported a
 * turn finished with work it hadn't pushed, or the work could not be saved at
 * all. The person needs to hear those from the runner, because the agent didn't
 * know to say them.
 */
export function describeSecuredWork(work: SecuredWork): string {
  if (work.kind === "no-repo" || work.kind === "clean") return "";

  if (work.kind === "failed") {
    return (
      `⚠️ The runner could not get this turn's work onto a branch, and the ` +
      `container's disk will not survive its next sleep. Treat anything from ` +
      `this turn as unsaved.\n\n${work.error ?? "no reason given"}`
    );
  }

  const parts: string[] = [];
  if (work.committed) parts.push("committed");
  if (work.pushed) parts.push("pushed");
  const did = parts.join(" and ") || "secured";

  return (
    `ℹ️ This turn ended with work that wasn't on the remote, so the runner ` +
    `${did} it: \`${work.branch}\`${work.commit ? ` at \`${work.commit}\`` : ""}.` +
    (work.rescuedFrom
      ? ` It was on ${work.rescuedFrom === "a detached HEAD" ? work.rescuedFrom : `\`${work.rescuedFrom}\``}` +
        `, which is not a branch of this session's own, so it went to one.`
      : "") +
    ` The container's disk doesn't survive a sleep; that branch does.`
  );
}
