/**
 * Real git, real remote, real pushes. The thing under test is a sequence of git
 * commands and the states a work tree can be left in, which a mock of `execFile`
 * would assert the shape of rather than the behaviour of — and the behaviour is
 * the whole question. A bare repo in a temp dir is cheap enough to do properly.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { secureWorkTree, describeSecuredWork } from "./worktree.js";
import { SEEDED_PATHS, isSeededPath, writeSeededGitExclude } from "./seeded-paths.js";

let root: string;
let remote: string;
let ws: string;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@t",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@t",
      GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  }).trim();
}

/** Branches on the remote, as `name` lines. */
function remoteBranches(): string[] {
  return git(remote, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
    .split("\n")
    .filter(Boolean)
    .sort();
}

function write(name: string, body = name): void {
  writeFileSync(join(ws, name), body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worktree-test-"));
  writeFileSync(join(root, "gitconfig"), "");
  remote = join(root, "remote.git");
  ws = join(root, "workspace");
  mkdirSync(remote, { recursive: true });
  git(root, "init", "--bare", "-q", "-b", "main", remote);

  // Seed the remote with one commit on main, the way a real clone target looks.
  const seed = join(root, "seed");
  mkdirSync(seed, { recursive: true });
  git(seed, "init", "-q", "-b", "main");
  git(seed, "remote", "add", "origin", remote);
  writeFileSync(join(seed, "README"), "hello");
  git(seed, "add", "README");
  git(seed, "commit", "-q", "-m", "first");
  git(seed, "push", "-q", "origin", "main");

  git(root, "clone", "-q", remote, ws);
  // `origin/HEAD` is what tells the code which branch not to push to.
  git(ws, "remote", "set-head", "origin", "-a");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("secureWorkTree", () => {
  it("does nothing when the workspace isn't a repo", async () => {
    const plain = mkdtempSync(join(tmpdir(), "not-a-repo-"));
    try {
      const work = await secureWorkTree(plain, "lane-1");
      expect(work.kind).toBe("no-repo");
      expect(describeSecuredWork(work)).toBe("");
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("says nothing about a turn that pushed its own work", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    write("a.txt");
    git(ws, "add", "a.txt");
    git(ws, "commit", "-q", "-m", "the agent's own commit");
    git(ws, "push", "-q", "-u", "origin", "task");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work.kind).toBe("clean");
    expect(work.branch).toBe("task");
    // The healthy turn is the silent one: the agent already reported the push.
    expect(describeSecuredWork(work)).toBe("");
  });

  it("commits and pushes a tree the turn left dirty", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    write("half-finished.txt", "work the agent never committed");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({
      kind: "secured",
      branch: "task",
      committed: true,
      pushed: true,
    });
    expect(work.rescuedFrom).toBeUndefined();
    expect(remoteBranches()).toEqual(["main", "task"]);
    // The file is actually on the remote, not merely committed locally.
    expect(git(remote, "show", "task:half-finished.txt")).toBe(
      "work the agent never committed"
    );
    // And the branch now tracks, so the next turn's `git status` is meaningful.
    expect(git(ws, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/task");
    expect(describeSecuredWork(work)).toContain("`task`");
  });

  it("pushes commits the turn made but never sent", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    write("committed.txt");
    git(ws, "add", "committed.txt");
    git(ws, "commit", "-q", "-m", "committed but not pushed");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({ kind: "secured", branch: "task", pushed: true });
    // Nothing was dirty, so the runner had no commit of its own to make.
    expect(work.committed).toBe(false);
    expect(git(remote, "log", "-1", "--format=%s", "task")).toBe(
      "committed but not pushed"
    );
  });

  it("never pushes to the default branch — work left on main goes to its own", async () => {
    write("on-main.txt", "dirty on main");

    const mainBefore = git(remote, "rev-parse", "main");
    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({
      kind: "secured",
      branch: "wip/lane-1",
      rescuedFrom: "main",
      committed: true,
      pushed: true,
    });
    expect(remoteBranches()).toEqual(["main", "wip/lane-1"]);
    // The point of the rescue: main is untouched, and the work still survives.
    expect(git(remote, "rev-parse", "main")).toBe(mainBefore);
    expect(git(remote, "show", "wip/lane-1:on-main.txt")).toBe("dirty on main");
    // `-u` is withheld on a rescue: main must not end up tracking wip/.
    expect(git(ws, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/main");
    expect(describeSecuredWork(work)).toContain("wip/lane-1");
  });

  it("fast-forwards the same rescue branch on a later turn", async () => {
    write("turn-one.txt");
    const first = await secureWorkTree(ws, "lane-1");
    expect(first.kind).toBe("secured");

    write("turn-two.txt");
    const second = await secureWorkTree(ws, "lane-1");

    // One branch per session, not one per turn — which is why the label is the
    // lane and why the rescue is a refspec rather than a `checkout -b`.
    expect(second).toMatchObject({ kind: "secured", branch: "wip/lane-1" });
    expect(remoteBranches()).toEqual(["main", "wip/lane-1"]);
    expect(git(remote, "show", "wip/lane-1:turn-one.txt")).toBe("turn-one.txt");
    expect(git(remote, "show", "wip/lane-1:turn-two.txt")).toBe("turn-two.txt");
  });

  it("invents nothing for a session that only read code", async () => {
    // Detached at a commit the remote already has, nothing modified.
    git(ws, "checkout", "-q", "--detach", "HEAD");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work.kind).toBe("clean");
    expect(remoteBranches()).toEqual(["main"]);
    expect(describeSecuredWork(work)).toBe("");
  });

  it("rescues work from a detached HEAD", async () => {
    git(ws, "checkout", "-q", "--detach", "HEAD");
    write("detached.txt");

    const work = await secureWorkTree(ws, "lane-2");

    expect(work).toMatchObject({
      kind: "secured",
      branch: "wip/lane-2",
      rescuedFrom: "a detached HEAD",
    });
    expect(git(remote, "show", "wip/lane-2:detached.txt")).toBe("detached.txt");
  });

  it("reports loudly when the work cannot be saved, and never throws", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    write("doomed.txt");
    rmSync(remote, { recursive: true, force: true });

    const work = await secureWorkTree(ws, "lane-1");

    expect(work.kind).toBe("failed");
    expect(work.error).toBeTruthy();
    const note = describeSecuredWork(work);
    // The person has to be told the work is gone, not just that a push failed.
    expect(note).toContain("unsaved");
  });

  it("keeps a ref name legal when the lane isn't", async () => {
    write("on-main.txt");

    const work = await secureWorkTree(ws, "slack:C123/thread 99");

    expect(work.kind).toBe("secured");
    expect(work.branch).toBe("wip/slack-C123-thread-99");
    expect(remoteBranches()).toContain("wip/slack-C123-thread-99");
  });
});

/**
 * In a container the workspace root is both the checkout and the place the
 * launcher seeds the agent's home into, so what the rescue path stages has to
 * be narrowed to the repo's own files (MAT-164, seeded-paths.ts).
 */
describe("secureWorkTree: the agent's seeded home", () => {
  /** Everything a launcher + a run leaves at the workspace root. */
  function seedAgentHome(): void {
    mkdirSync(join(ws, ".claude", "skills", "cloud-coding-session"), { recursive: true });
    writeFileSync(join(ws, ".claude", "settings.json"), "{}");
    writeFileSync(join(ws, ".claude", "skills", "cloud-coding-session", "SKILL.md"), "x");
    mkdirSync(join(ws, "config", "team"), { recursive: true });
    writeFileSync(join(ws, "config", "preferences.md"), "the install's standing instructions");
    writeFileSync(join(ws, "config", "team", "danny.md"), "a real person's profile");
    mkdirSync(join(ws, "runs", "2026-12", "7_monday", "artifacts"), { recursive: true });
    writeFileSync(join(ws, "runs", "2026-12", "7_monday", "run.jsonl"), "{}");
    mkdirSync(join(ws, "mounts", "some-repo"), { recursive: true });
    writeFileSync(join(ws, "mounts", "some-repo", "file.txt"), "another repo entirely");
    mkdirSync(join(ws, "conversations", "slack"), { recursive: true });
    writeFileSync(join(ws, "conversations", "slack", "1.md"), "private message history");
    mkdirSync(join(ws, "jobs"), { recursive: true });
    writeFileSync(join(ws, "jobs", "morning.md"), "a job procedure");
    mkdirSync(join(ws, "state"), { recursive: true });
    writeFileSync(join(ws, "state", "morning.md"), "steering notes");
    mkdirSync(join(ws, ".rag", "db"), { recursive: true });
    writeFileSync(join(ws, ".rag", "manifest.json"), "{}");
    writeFileSync(join(ws, ".env"), "SECRET=very");
    writeFileSync(join(ws, ".env.local"), "SECRET=also");
  }

  /** Paths in the tree the remote now has for `branch`. */
  function remoteFiles(branch: string): string[] {
    return git(remote, "ls-tree", "-r", "--name-only", branch).split("\n").filter(Boolean).sort();
  }

  it("keeps the seeded home out of the commit it rescues", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    seedAgentHome();
    write("src.ts", "the work the turn actually did");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({ kind: "secured", branch: "task", committed: true });
    // The repo's own files, and nothing of the install's.
    expect(remoteFiles("task")).toEqual(["README", "src.ts"]);
  });

  it("reports clean when the only thing the turn dirtied was its own home", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    git(ws, "push", "-q", "-u", "origin", "task");
    seedAgentHome();

    const work = await secureWorkTree(ws, "lane-1");

    // Nothing of the repo's changed, so there is nothing to say and nothing to
    // push — rather than an empty commit, or a "the runner had to step in" note
    // on a turn that did nothing wrong.
    expect(work.kind).toBe("clean");
    expect(describeSecuredWork(work)).toBe("");
    expect(remoteFiles("task")).toEqual(["README"]);
  });

  it("does not rescue the seeded home onto wip/ either", async () => {
    seedAgentHome();
    write("on-main.txt", "dirty on main");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({ kind: "secured", branch: "wip/lane-1" });
    expect(remoteFiles("wip/lane-1")).toEqual(["README", "on-main.txt"]);
  });

  it("still commits changes to a path the repo itself tracks", async () => {
    // A repo with a `config/` and a `.claude/` of its own. The exclusions are
    // for untracked seeded copies; a tracked path is the repo's business and
    // its edits must survive — which is why staging is `add -u` and then `add`,
    // not one `add -A` with exclusions.
    mkdirSync(join(ws, "config"), { recursive: true });
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(join(ws, "config", "app.yml"), "theirs: 1");
    writeFileSync(join(ws, ".claude", "settings.json"), '{"theirs":1}');
    git(ws, "add", "config/app.yml", ".claude/settings.json");
    git(ws, "commit", "-q", "-m", "the repo's own config");
    git(ws, "push", "-q", "origin", "main");
    git(ws, "checkout", "-q", "-b", "task");

    writeFileSync(join(ws, "config", "app.yml"), "theirs: 2");
    writeFileSync(join(ws, ".claude", "settings.json"), '{"theirs":2}');
    // …and the install's own seeded files land in the same directories.
    writeFileSync(join(ws, "config", "preferences.md"), "the install's, not theirs");
    mkdirSync(join(ws, ".claude", "skills"), { recursive: true });
    writeFileSync(join(ws, ".claude", "skills", "x.md"), "seeded");

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({ kind: "secured", committed: true });
    expect(git(remote, "show", "task:config/app.yml")).toBe("theirs: 2");
    expect(git(remote, "show", "task:.claude/settings.json")).toBe('{"theirs":2}');
    expect(remoteFiles("task")).toEqual([".claude/settings.json", "README", "config/app.yml"]);
  });

  it("commits a deletion the turn made", async () => {
    git(ws, "checkout", "-q", "-b", "task");
    seedAgentHome();
    rmSync(join(ws, "README"));

    const work = await secureWorkTree(ws, "lane-1");

    expect(work).toMatchObject({ kind: "secured", committed: true });
    expect(remoteFiles("task")).toEqual([]);
  });
});

describe("isSeededPath", () => {
  it("catches the agent's home at the workspace root", () => {
    for (const rel of [
      "config/preferences.md",
      "config/team/danny.md",
      ".claude/settings.json",
      ".claude/skills/x/SKILL.md",
      "mounts/some-repo/file.txt",
      "runs/2026-12/7_monday/run.jsonl",
      "conversations/slack/1.md",
      "jobs/morning.md",
      "state/morning.md",
      ".rag/manifest.json",
      ".env",
      ".env.local",
    ]) {
      expect(isSeededPath(rel), rel).toBe(true);
    }
  });

  it("matches the first segment only, so the repo's own nesting is safe", () => {
    // `harness/agent/config` is a real tracked path in this very repo, and a
    // gitignore-style bare `config` would have swallowed it.
    for (const rel of [
      "harness/agent/config/preferences.md",
      "portal/config/next.ts",
      "src/state/store.ts",
      "docs/runs.md",
      "app/.env.d.ts",
      "configuration.yml",
      "runs.txt",
    ]) {
      expect(isSeededPath(rel), rel).toBe(false);
    }
  });

  it("leaves `artifacts/` alone — that one is caddie's own tracked directory", () => {
    expect(SEEDED_PATHS).not.toContain("artifacts");
    expect(isSeededPath("artifacts/wrangler.toml")).toBe(false);
  });
});

describe("writeSeededGitExclude", () => {
  function excludeFile(): string {
    return readFileSync(join(ws, ".git", "info", "exclude"), "utf-8");
  }

  it("makes the agent's own `git status` clean", async () => {
    mkdirSync(join(ws, "config"), { recursive: true });
    writeFileSync(join(ws, "config", "preferences.md"), "the install's");
    mkdirSync(join(ws, ".claude"), { recursive: true });
    writeFileSync(join(ws, ".claude", "settings.json"), "{}");
    writeFileSync(join(ws, ".env"), "SECRET=very");
    expect(git(ws, "status", "--porcelain")).not.toBe("");

    expect(await writeSeededGitExclude(ws)).toBe(true);

    // Which is the point: the *agent's* `git add -A` is now as safe as the
    // runner's, and nothing of the install's shows up in its diff.
    expect(git(ws, "status", "--porcelain")).toBe("");
  });

  it("anchors every pattern at the repo root", async () => {
    await writeSeededGitExclude(ws);
    for (const line of excludeFile().split("\n")) {
      if (!line || line.startsWith("#")) continue;
      expect(line.startsWith("/"), line).toBe(true);
    }
  });

  it("is idempotent, and keeps whatever was already there", async () => {
    mkdirSync(join(ws, ".git", "info"), { recursive: true });
    writeFileSync(join(ws, ".git", "info", "exclude"), "# theirs\nscratch/\n");

    await writeSeededGitExclude(ws);
    const once = excludeFile();
    await writeSeededGitExclude(ws);
    await writeSeededGitExclude(ws);

    expect(excludeFile()).toBe(once);
    expect(once).toContain("scratch/");
    expect(once.match(/\/config\//g)).toHaveLength(1);
  });

  it("rewrites its own block rather than stacking a second one", async () => {
    await writeSeededGitExclude(ws);
    writeFileSync(
      join(ws, ".git", "info", "exclude"),
      excludeFile().replace("/config/", "/stale-name/")
    );

    await writeSeededGitExclude(ws);

    expect(excludeFile()).toContain("/config/");
    expect(excludeFile()).not.toContain("/stale-name/");
  });

  it("never writes a .gitignore into the repo under work", async () => {
    await writeSeededGitExclude(ws);
    expect(existsSync(join(ws, ".gitignore"))).toBe(false);
    expect(git(ws, "status", "--porcelain")).toBe("");
  });

  it("is a no-op, not an error, when the workspace isn't a repo", async () => {
    const plain = mkdtempSync(join(tmpdir(), "not-a-repo-"));
    try {
      expect(await writeSeededGitExclude(plain)).toBe(false);
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });
});
