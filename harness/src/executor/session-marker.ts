/**
 * Session marker: put the session's marker on its own pull requests at the end
 * of a turn, so the portal can learn from GitHub which session they belong to.
 *
 * The portal routes a pull request's review, CI, conflict and merge to a
 * coding session by `(repo, branch)`. It used to learn that pair only when a
 * turn finished and its result came home — which a turn orphaned by a portal
 * redeploy never does, and which only ever covered the repo at the workspace
 * root. On 2026-12-09 that left three sessions deaf to their own merges.
 *
 * The fix is a line in the pull request's body (`AgentInput.sessionMarker`,
 * composed by the portal) that every `pull_request` webhook carries. The agent
 * is told to include it. This is the backstop for when it didn't: at the end
 * of every turn the runner finds the branches the turn pushed, in every repo in
 * the workspace, and adds the marker to their open pull requests. Editing the
 * body sends GitHub's `pull_request` `edited` event, and that delivery doesn't
 * depend on anything about this run reaching the orchestrator.
 *
 * It only edits **pull requests opened by the account it runs as** — the
 * session's own. A person's pull request the session pushed a fix to is theirs
 * to describe.
 *
 * Never throws and never fails the turn: a pull request left unmarked is the
 * state things were in before this existed.
 */

import { readdir, readFile, stat } from "fs/promises";
import { join, relative, sep } from "path";
import { execFile } from "child_process";
import { promisify } from "util";

/** A branch a turn pushed, and the GitHub repo it went to. */
export interface PushedRef {
  /** `owner/name`. */
  repo: string;
  branch: string;
}

export interface MarkerDeps {
  /** Runs a command and returns stdout; rejects on a non-zero exit. */
  run?: (cmd: string, args: string[], cwd?: string) => Promise<string>;
}

const realRun = async (cmd: string, args: string[], cwd?: string) => {
  const { stdout } = await promisify(execFile)(cmd, args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
};

/** Directories never searched for repos: the agent's home and dependency trees. */
const SKIP_DIRS = new Set(["node_modules", ".git", ".claude", "runs", "conversations", "state"]);

/**
 * Git checkouts in the workspace: the root, and anything up to two levels
 * below it. A second repo is cloned next to the first, or under `mounts/`.
 */
export async function findRepos(workspace: string, depth = 2): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string, level: number): Promise<void> {
    if (await isDir(join(dir, ".git"))) found.push(dir);
    if (level >= depth) return;
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const child = join(dir, name);
      if (await isDir(child)) await walk(child, level + 1);
    }
  }
  await walk(workspace, 0);
  return found;
}

async function isDir(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Remote-tracking branches this checkout pushed at or after `sinceSec`, read
 * from their reflogs. A push updates `refs/remotes/<remote>/<branch>` with the
 * message `update by push`, which is exactly "this checkout pushed that branch"
 * — without a hook, which the repo's own `core.hooksPath` could displace.
 */
export async function pushedBranches(
  repoDir: string,
  sinceSec: number
): Promise<{ remote: string; branch: string }[]> {
  const root = join(repoDir, ".git", "logs", "refs", "remotes");
  const files: string[] = [];
  async function walk(dir: string): Promise<void> {
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const path = join(dir, name);
      if (await isDir(path)) await walk(path);
      else files.push(path);
    }
  }
  await walk(root);

  const pushed: { remote: string; branch: string }[] = [];
  for (const file of files) {
    const [remote, ...rest] = relative(root, file).split(sep);
    const branch = rest.join("/");
    if (!remote || !branch || branch === "HEAD") continue;
    let log: string;
    try {
      log = await readFile(file, "utf-8");
    } catch {
      continue;
    }
    if (log.split("\n").some((line) => pushedSince(line, sinceSec))) pushed.push({ remote, branch });
  }
  return pushed;
}

/** One reflog line: `<old> <new> <name> <<email>> <unix> <tz>\t<message>`. */
function pushedSince(line: string, sinceSec: number): boolean {
  const tab = line.indexOf("\t");
  if (tab < 0) return false;
  if (!line.slice(tab + 1).startsWith("update by push")) return false;
  const match = /\s(\d+)\s[+-]\d{4}$/.exec(line.slice(0, tab));
  return !!match && Number(match[1]) >= sinceSec;
}

/** `owner/name` from a GitHub remote URL, or undefined for anything else. */
export function githubRepoFromUrl(url: string): string | undefined {
  const match = /github\.com[:/]+([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/i.exec(
    url.trim()
  );
  return match ? `${match[1]}/${match[2]}` : undefined;
}

/**
 * Add `marker` to the open pull requests, opened by this account, whose head
 * is a branch the turn pushed. Returns the ones it edited, as `owner/name#N`.
 */
export async function stampSessionPullRequests(
  workspace: string,
  marker: string,
  sinceSec: number,
  deps: MarkerDeps = {}
): Promise<string[]> {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN && !deps.run) return [];
  const run = deps.run ?? realRun;
  const stamped: string[] = [];
  try {
    const refs: PushedRef[] = [];
    for (const dir of await findRepos(workspace)) {
      for (const { remote, branch } of await pushedBranches(dir, sinceSec)) {
        const url = await run("git", ["remote", "get-url", remote], dir).catch(() => "");
        const repo = githubRepoFromUrl(url);
        if (repo && !refs.some((r) => r.repo === repo && r.branch === branch)) {
          refs.push({ repo, branch });
        }
      }
    }
    if (refs.length === 0) return [];

    const me = (await run("gh", ["api", "user", "--jq", ".login"])).trim().toLowerCase();
    for (const { repo, branch } of refs) {
      const listed = await run("gh", [
        "pr", "list", "--repo", repo, "--head", branch, "--state", "open",
        "--json", "number,body,author", "--limit", "10",
      ]).catch(() => "[]");
      const prs = JSON.parse(listed || "[]") as {
        number: number;
        body?: string;
        author?: { login?: string };
      }[];
      for (const pr of prs) {
        if (pr.author?.login?.toLowerCase() !== me) continue;
        const body = pr.body ?? "";
        if (body.includes(marker)) continue;
        await run("gh", [
          "pr", "edit", String(pr.number), "--repo", repo,
          "--body", `${body.trimEnd()}\n\n${marker}\n`.trimStart(),
        ]);
        stamped.push(`${repo}#${pr.number}`);
      }
    }
  } catch (err) {
    console.warn(`[Runner] Could not mark the session's pull requests: ${(err as Error).message}`);
  }
  if (stamped.length > 0) {
    console.log(`[Runner] Added the session marker to ${stamped.join(", ")}`);
  }
  return stamped;
}
