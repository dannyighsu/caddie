/**
 * The hook's decisions, against real git repos.
 *
 * What changed in MAT-164 is *which question* the hook asks — the repo a push
 * would act on, rather than whether the command string mentions `mounts/`. A
 * mock of `git rev-parse` would assert that the new question gets asked; only
 * real work trees assert that it gets the right answer. Three of them are built
 * per test: the live install, a session's own clone at its workspace root, and
 * a repo mounted under `mounts/`.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const HOOK = join(__dirname, "block-git.py");

let root: string;
/** The checkout the harness runs from — the one that must never be pushed. */
let live: string;
/** A cloud session's workspace, which is also its clone of the target repo. */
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

/** A work tree with one commit and the given `origin` URL. */
function makeRepo(path: string, originUrl: string): string {
  mkdirSync(path, { recursive: true });
  git(path, "init", "-q", "-b", "main");
  git(path, "remote", "add", "origin", originUrl);
  writeFileSync(join(path, "README"), "hello");
  git(path, "add", "README");
  git(path, "commit", "-q", "-m", "first");
  return path;
}

interface Decision {
  allowed: boolean;
  reason: string;
}

/** Run the hook on a Bash command, as Claude Code would. */
function hook(
  command: string,
  opts: { cwd?: string; harnessRoot?: string | null; toolName?: string } = {}
): Decision {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  delete env.CADDIE_WORKSPACE;
  if (opts.harnessRoot === null) delete env.HARNESS_ROOT;
  else env.HARNESS_ROOT = opts.harnessRoot ?? join(live, "harness");

  const payload = JSON.stringify({
    tool_name: opts.toolName ?? "Bash",
    tool_input: { command },
    cwd: opts.cwd ?? ws,
  });
  const r = spawnSync("python3", ["-I", HOOK], { input: payload, encoding: "utf-8", env });
  expect(r.status, `hook exited ${r.status}: ${r.stderr}`).toBe(0);

  const out = r.stdout.trim();
  if (!out) return { allowed: true, reason: "" };
  const parsed = JSON.parse(out);
  const decision = parsed.hookSpecificOutput?.permissionDecision;
  return {
    allowed: decision !== "deny",
    reason: parsed.hookSpecificOutput?.permissionDecisionReason ?? "",
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "block-git-test-"));
  writeFileSync(join(root, "gitconfig"), "");

  // The live install: a caddie checkout, with HARNESS_ROOT inside it.
  live = join(root, "caddie");
  makeRepo(live, "git@github.com:dannyighsu/caddie.git");
  mkdirSync(join(live, "harness", "scripts"), { recursive: true });
  mkdirSync(join(live, "portal"), { recursive: true });

  // The session's workspace, which *is* its clone of the repo under work.
  ws = join(root, "workspace");
  makeRepo(ws, "https://github.com/someone/their-app.git");

  // And a mounted repo inside that workspace.
  makeRepo(join(ws, "mounts", "other-app"), "https://github.com/someone/other-app.git");
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("block-git: the live caddie checkout", () => {
  it("denies a push from inside it", () => {
    const d = hook("git push -u origin my-branch", { cwd: live });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("live caddie checkout");
  });

  it("denies a push from a subdirectory of it", () => {
    const d = hook("git push", { cwd: join(live, "harness", "scripts") });
    expect(d.allowed).toBe(false);
  });

  it("denies `git -C <live> push` from elsewhere", () => {
    const d = hook(`git -C ${live} push origin main`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });

  it("denies a push after a `cd` into it", () => {
    const d = hook(`cd ${live} && git push origin HEAD`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });

  it("denies when one of several pushes targets it", () => {
    const d = hook(`git push && git -C ${live} push`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });

  it("names the clone route in the deny message", () => {
    const d = hook("git push", { cwd: live });
    expect(d.reason).toContain("mount-repo.py");
    expect(d.reason).toContain("workspace root");
  });
});

describe("block-git: a session's own clone at the workspace root", () => {
  it("allows pushing it — this is the case the old rule got wrong", () => {
    expect(hook("git push -u origin my-task-branch").allowed).toBe(true);
  });

  it("allows pushing it when it is a clone of caddie itself", () => {
    git(ws, "remote", "set-url", "origin", "https://github.com/dannyighsu/caddie.git");
    mkdirSync(join(ws, "harness"), { recursive: true });
    mkdirSync(join(ws, "portal"), { recursive: true });
    const d = hook("git push -u origin bogtrotter/mat-164");
    expect(d.allowed, d.reason).toBe(true);
  });

  it("allows a push with no `mounts/` anywhere in the command", () => {
    expect(hook("git push --no-verify origin HEAD:refs/heads/wip").allowed).toBe(true);
  });
});

describe("block-git: mounted repos", () => {
  it("allows `cd mounts/<name> && git push`", () => {
    expect(hook("cd mounts/other-app && git push -u origin feature").allowed).toBe(true);
  });

  it("allows `git -C mounts/<name> push`", () => {
    expect(hook("git -C mounts/other-app push origin feature").allowed).toBe(true);
  });

  it("denies a mount path that mentions `mounts/` but resolves into the install", () => {
    // The old rule allowed this outright: the string contains `mounts/`.
    const d = hook(`git -C mounts/../../caddie push origin main`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });
});

describe("block-git: fail closed", () => {
  it("denies a push whose directory is not a work tree", () => {
    const plain = join(root, "not-a-repo");
    mkdirSync(plain, { recursive: true });
    const d = hook("git push origin main", { cwd: plain });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("could not work out which repository");
  });

  it("denies a push whose directory does not exist", () => {
    const d = hook(`git -C ${join(root, "gone")} push`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });

  it("denies a push it cannot tokenize", () => {
    const d = hook(`git push origin "unbalanced`, { cwd: ws });
    expect(d.allowed).toBe(false);
  });

  it("denies a caddie-looking repo when HARNESS_ROOT is unset", () => {
    git(ws, "remote", "set-url", "origin", "git@github.com:dannyighsu/caddie.git");
    const d = hook("git push origin main", { harnessRoot: null });
    expect(d.allowed).toBe(false);
    expect(d.reason).toContain("HARNESS_ROOT unset");
  });

  it("still allows an unrelated repo when HARNESS_ROOT is unset", () => {
    expect(hook("git push origin main", { harnessRoot: null }).allowed).toBe(true);
  });

  it("recognises the install by its harness/ + portal/ marker with no caddie remote", () => {
    git(ws, "remote", "set-url", "origin", "https://github.com/someone/unrelated.git");
    mkdirSync(join(ws, "harness"), { recursive: true });
    mkdirSync(join(ws, "portal"), { recursive: true });
    const d = hook("git push origin main", { harnessRoot: null });
    expect(d.allowed).toBe(false);
  });
});

describe("block-git: what it must not block", () => {
  it("allows every other git subcommand in the install", () => {
    for (const cmd of [
      "git status",
      "git log --oneline -3",
      "git add -A",
      "git commit -m 'wip'",
      "git fetch origin",
      "git pull --ff-only",
      "git push-is-not-a-subcommand",
    ]) {
      expect(hook(cmd, { cwd: live }).allowed, cmd).toBe(true);
    }
  });

  it("allows a command that only quotes the words, like a grep for them", () => {
    for (const cmd of [
      `grep -rn "git push" docs/`,
      `echo 'git push origin main'`,
      `rg --fixed-strings 'git push' .`,
    ]) {
      expect(hook(cmd, { cwd: live }).allowed, cmd).toBe(true);
    }
  });

  it("ignores tools that are not Bash", () => {
    expect(hook("git push", { cwd: live, toolName: "Read" }).allowed).toBe(true);
  });

  it("allows `gh pr create`, which is how a session gets a PR open", () => {
    expect(hook("gh pr create --title t --body b", { cwd: live }).allowed).toBe(true);
  });
});

describe("block-git: never breaks the agent", () => {
  it("exits 0 and says nothing on malformed stdin", () => {
    const r = spawnSync("python3", ["-I", HOOK], { input: "not json", encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  it("exits 0 and says nothing on an empty payload", () => {
    const r = spawnSync("python3", ["-I", HOOK], { input: "{}", encoding: "utf-8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });

  it("exits 0 and says nothing when there is no command", () => {
    const r = spawnSync("python3", ["-I", HOOK], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: {} }),
      encoding: "utf-8",
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("");
  });
});
