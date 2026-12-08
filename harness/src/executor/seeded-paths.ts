/**
 * The agent's seeded home, as a list of paths — defined once.
 *
 * On the orchestrator the agent's workspace (`~/.caddie`) is not a git repo and
 * none of this matters. In a container it is: `cloud-coding-session` tells the
 * session to clone the target repo *at the workspace root*, because Claude Code
 * discovers `CLAUDE.md` from the working directory and a repo one level down
 * means the project's own conventions never load. So the workspace root is both
 * the checkout and the place the launcher seeds the agent's home into —
 * `.claude/`, `config/`, and whatever the run writes beside them.
 *
 * Which makes a bare `git add -A` at that root a bug with teeth: it commits the
 * install's standing instructions, its mounted repos and its run records into
 * somebody else's repository, and the runner then pushes it (MAT-164).
 *
 * Two surfaces need the same answer, which is why the list lives here rather
 * than in either of them:
 *
 *   - `secureWorkTree` stages with these as `:(exclude)` pathspecs, so the
 *     rescue path cannot sweep them in.
 *   - The clone step writes them into `.git/info/exclude`, so the *agent's* own
 *     `git status` and `git add -A` are clean too — `info/exclude` rather than a
 *     `.gitignore`, because a `.gitignore` would be a change to someone else's
 *     codebase, showing up in the diff and the PR.
 *
 * ## Only ever untracked files
 *
 * Both mechanisms are deliberately confined to files git doesn't already track.
 * `info/exclude` is gitignore semantics, which never apply to a tracked path.
 * The staging in `secureWorkTree` gets there by staging tracked changes first
 * (`git add -u`) and only then adding new files with the exclusions. A repo that
 * genuinely tracks a `config/` directory of its own therefore still has its
 * changes committed; what is skipped is the seeded copy appearing where the repo
 * has nothing.
 */

import { execFile } from "child_process";
import { readFile, writeFile, mkdir } from "fs/promises";
import { dirname, resolve } from "path";
import { promisify } from "util";

const exec = promisify(execFile);

/**
 * Top-level entries of the agent's home, relative to the workspace root.
 *
 * Everything here is written by the harness or by one of the agent's own tools,
 * never by the repo under work. Keep it to the workspace *root* — a bare name
 * also matches deep in the tree under gitignore rules, and `harness/agent/config`
 * is a real tracked path in this very repo.
 *
 * `artifacts` is deliberately absent: the agent's artifacts live under
 * `runs/<month>/<day>/artifacts/`, and `artifacts/` at the root is a tracked
 * directory of caddie's own.
 */
export const SEEDED_PATHS: readonly string[] = [
  ".claude", // settings.json (symlinked to the harness's), assembled skills, skills-src
  ".rag", // the local-rag index, model cache and sync manifest
  ".playwright-mcp", // the browser capability's scratch
  ".env", // and .env.local, .env.* — the run's materialized secrets
  "config", // standing instructions and member profiles (the install's, not the repo's)
  "conversations", // the portal's mirror of message history
  "jobs", // job procedures
  "state", // per-job steering notes
  "mounts", // repo checkouts made by the repo-mount skill
  "runs", // run records and artifacts
  "tickets", // the retired local ticket files; installs that ran it still have them
  "outreach", // the outreach data directory
];

/**
 * Is this repo-relative path part of the agent's home rather than the repo's?
 *
 * Matches on the first path segment only, which is what keeps it anchored at
 * the workspace root: `harness/agent/config` is a real tracked path in this very
 * repo and must not be caught by the `config` entry.
 *
 * Deliberately *not* done with `git add`'s `:(exclude)` pathspecs. Those read
 * well, and they stage the right thing — but the moment a pathspec list
 * contains an exclude element, `git add` starts treating the whole list as
 * explicit and exits non-zero on any path that is also covered by an ignore
 * rule. Since the same paths are written into `.git/info/exclude` (below), that
 * is the normal case, and a rescue path that fails on the normal case is worse
 * than no rescue path. So the file list is filtered here and handed to `git add`
 * as plain paths.
 */
export function isSeededPath(relPath: string): boolean {
  const first = relPath.split("/")[0];
  if (!first) return false;
  if (first.startsWith(".env")) return true;
  return SEEDED_PATHS.includes(first);
}

/** Marks the block this writes, so rewriting it is idempotent. */
const BLOCK_START = "# --- caddie: the agent's seeded home (managed) ---";
const BLOCK_END = "# --- end caddie ---";

/**
 * The block written into `.git/info/exclude`. Root-anchored (`/name/`) so these
 * only ever mean the workspace root, and directory-suffixed so a *file* of the
 * same name in the repo is still seen.
 */
export function seededExcludeBlock(): string {
  const lines = SEEDED_PATHS.map((p) =>
    p === ".env" ? "/.env*" : `/${p}/`
  );
  return [
    BLOCK_START,
    "# Written by the caddie runner. This is the agent's own home, which shares",
    "# the workspace root with your checkout — it is not part of this repo, and",
    "# an exclude here (rather than a .gitignore) keeps it out of your diff.",
    ...lines,
    BLOCK_END,
  ].join("\n");
}

/** Replace a previously written block, or append one. */
export function mergeExcludeBlock(existing: string): string {
  const block = seededExcludeBlock();
  const start = existing.indexOf(BLOCK_START);
  if (start !== -1) {
    const endIdx = existing.indexOf(BLOCK_END, start);
    const end = endIdx === -1 ? existing.length : endIdx + BLOCK_END.length;
    return existing.slice(0, start) + block + existing.slice(end);
  }
  const base = existing.length === 0 || existing.endsWith("\n") ? existing : existing + "\n";
  return `${base}${base ? "\n" : ""}${block}\n`;
}

/**
 * Keep the agent's seeded home out of the checkout's `git status`.
 *
 * Called by the ephemeral runner before every turn, which covers every turn
 * after the one that cloned; the clone itself happens mid-turn, so
 * `cloud-coding-session` tells the agent to do it there. Both write the same
 * block and re-running is a no-op, so it does not matter which got there first.
 *
 * Never throws. A workspace that isn't a repo — the normal case for a run that
 * isn't a coding session — returns false and is not an error.
 */
export async function writeSeededGitExclude(workspace: string): Promise<boolean> {
  let gitDir: string;
  try {
    const { stdout } = await exec("git", ["rev-parse", "--absolute-git-dir"], {
      cwd: workspace,
    });
    gitDir = stdout.trim();
    if (!gitDir) return false;
  } catch {
    return false;
  }

  try {
    const file = resolve(gitDir, "info", "exclude");
    const existing = await readFile(file, "utf-8").catch(() => "");
    const merged = mergeExcludeBlock(existing);
    if (merged === existing) return true;
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, merged, "utf-8");
    return true;
  } catch {
    return false;
  }
}
