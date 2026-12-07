/**
 * Real git, real remote, real pushes. The thing under test is a sequence of git
 * commands and the states a work tree can be left in, which a mock of `execFile`
 * would assert the shape of rather than the behaviour of — and the behaviour is
 * the whole question. A bare repo in a temp dir is cheap enough to do properly.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { secureWorkTree, describeSecuredWork } from "./worktree.js";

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
