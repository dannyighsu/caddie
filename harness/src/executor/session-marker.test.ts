/**
 * The runner's end-of-turn backstop for the session marker: find what the turn
 * pushed — in any repo in the workspace — and put the marker on the session's
 * own open pull requests for those branches.
 *
 * Real git and real pushes for the first half, because "what did this turn
 * push" is read off reflogs and the behaviour is the question. `gh` is faked:
 * the GitHub half is a handful of calls whose arguments are the thing to check.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  findRepos,
  githubRepoFromUrl,
  pushedBranches,
  stampSessionPullRequests,
} from "./session-marker.js";

const MARKER = "<!-- caddie-session:0b6f6c2e-6a3e-4d55-9a4b-6f0c1d2e3f40 -->";

let root: string;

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
    },
  }).trim();
}

/** A clone of a fresh bare remote with one commit on `main`. */
function cloneAt(dir: string, name: string): void {
  const remote = join(root, `${name.replace(/\//g, "_")}.git`);
  git(root, "init", "-q", "--bare", "-b", "main", remote);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "remote", "add", "origin", remote);
  writeFileSync(join(dir, "README"), "x");
  git(dir, "add", "README");
  git(dir, "commit", "-q", "-m", "init");
  git(dir, "push", "-q", "-u", "origin", "main");
}

function pushBranch(dir: string, branch: string): void {
  git(dir, "checkout", "-q", "-b", branch);
  const file = `${branch.replace(/\//g, "_")}.txt`;
  writeFileSync(join(dir, file), branch);
  git(dir, "add", file);
  git(dir, "commit", "-q", "-m", branch);
  git(dir, "push", "-q", "-u", "origin", branch);
}

/** Point origin at GitHub after the fact; the reflog doesn't care. */
function claimGitHub(dir: string, name: string): void {
  git(dir, "remote", "set-url", "origin", `https://github.com/${name}.git`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "session-marker-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("what a turn pushed", () => {
  it("finds the branches pushed since the turn began, not the ones before it", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "dannyighsu/caddie");
    pushBranch(ws, "earlier-work");
    const since = Math.floor(Date.now() / 1000) + 2;
    expect(await pushedBranches(ws, since)).toEqual([]);
    const pushed = await pushedBranches(ws, 0);
    expect(pushed).toContainEqual({ remote: "origin", branch: "earlier-work" });
    expect(pushed).toContainEqual({ remote: "origin", branch: "main" });
  });

  it("keeps slashes in a branch name", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "o/r");
    pushBranch(ws, "bogtrotter/mat-187-review-yml-header");
    expect(await pushedBranches(ws, 0)).toContainEqual({
      remote: "origin",
      branch: "bogtrotter/mat-187-review-yml-header",
    });
  });

  it("finds a second repo cloned beside the first, and skips dependency trees", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "dannyighsu/caddie");
    cloneAt(join(ws, "matilda"), "MatildaAI/matilda");
    cloneAt(join(ws, "node_modules", "dep"), "x/dep");
    const repos = await findRepos(ws);
    expect(repos.sort()).toEqual([ws, join(ws, "matilda")].sort());
  });

  it("reads owner/name from GitHub remotes and nothing else", () => {
    expect(githubRepoFromUrl("https://github.com/MatildaAI/matilda.git")).toBe("MatildaAI/matilda");
    expect(githubRepoFromUrl("git@github.com:dannyighsu/caddie.git")).toBe("dannyighsu/caddie");
    expect(githubRepoFromUrl("https://x-access-token@github.com/o/r")).toBe("o/r");
    expect(githubRepoFromUrl("/tmp/remote.git")).toBeUndefined();
    expect(githubRepoFromUrl("https://gitlab.com/o/r.git")).toBeUndefined();
  });
});

describe("stamping the session's pull requests", () => {
  /** A fake `gh` over real `git`. */
  function fakeGh(prs: Record<string, { number: number; body: string; author: string }[]>) {
    const edits: string[][] = [];
    const listed: string[] = [];
    const run = async (cmd: string, args: string[], cwd?: string) => {
      if (cmd === "git") return git(cwd ?? root, ...args);
      if (args[0] === "api") return "DannyIghsu\n";
      if (args[0] === "pr" && args[1] === "list") {
        const key = `${args[args.indexOf("--repo") + 1]}@${args[args.indexOf("--head") + 1]}`;
        listed.push(key);
        return JSON.stringify(
          (prs[key] ?? []).map((p) => ({ number: p.number, body: p.body, author: { login: p.author } }))
        );
      }
      if (args[0] === "pr" && args[1] === "edit") {
        edits.push(args);
        return "";
      }
      throw new Error(`unexpected ${cmd} ${args.join(" ")}`);
    };
    return { run, edits, listed };
  }

  it("marks the session's own PRs in every repo it pushed to, and only those", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "dannyighsu/caddie");
    cloneAt(join(ws, "matilda"), "MatildaAI/matilda");
    pushBranch(ws, "caddie-side");
    pushBranch(join(ws, "matilda"), "bogtrotter/mat-187-review-yml-header");
    claimGitHub(ws, "dannyighsu/caddie");
    claimGitHub(join(ws, "matilda"), "MatildaAI/matilda");

    const gh = fakeGh({
      "dannyighsu/caddie@caddie-side": [
        { number: 99, body: "Already marked.\n\n" + MARKER, author: "dannyighsu" },
      ],
      "MatildaAI/matilda@bogtrotter/mat-187-review-yml-header": [
        { number: 785, body: "Header fix.", author: "dannyighsu" },
        // Someone else's PR on the same branch is theirs to describe.
        { number: 790, body: "Not ours.", author: "someone-else" },
      ],
    });
    const stamped = await stampSessionPullRequests(ws, MARKER, 0, { run: gh.run });

    expect(stamped).toEqual(["MatildaAI/matilda#785"]);
    expect(gh.edits).toEqual([
      ["pr", "edit", "785", "--repo", "MatildaAI/matilda", "--body", `Header fix.\n\n${MARKER}\n`],
    ]);
    expect(gh.listed).toContain("dannyighsu/caddie@caddie-side");
  });

  it("does nothing when the turn pushed nothing", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "dannyighsu/caddie");
    claimGitHub(ws, "dannyighsu/caddie");
    const gh = fakeGh({});
    const since = Math.floor(Date.now() / 1000) + 5;
    expect(await stampSessionPullRequests(ws, MARKER, since, { run: gh.run })).toEqual([]);
    expect(gh.listed).toEqual([]);
  });

  it("never throws at the runner when GitHub fails", async () => {
    const ws = join(root, "ws");
    cloneAt(ws, "dannyighsu/caddie");
    pushBranch(ws, "fix");
    claimGitHub(ws, "dannyighsu/caddie");
    const run = async (cmd: string, args: string[], cwd?: string) => {
      if (cmd === "git") return git(cwd ?? root, ...args);
      throw new Error("gh: HTTP 502");
    };
    expect(await stampSessionPullRequests(ws, MARKER, 0, { run })).toEqual([]);
  });

  it("is a no-op without a token or an injected runner", async () => {
    const saved = { GH_TOKEN: process.env.GH_TOKEN, GITHUB_TOKEN: process.env.GITHUB_TOKEN };
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      expect(await stampSessionPullRequests(root, MARKER, 0)).toEqual([]);
    } finally {
      if (saved.GH_TOKEN) process.env.GH_TOKEN = saved.GH_TOKEN;
      if (saved.GITHUB_TOKEN) process.env.GITHUB_TOKEN = saved.GITHUB_TOKEN;
    }
  });
});
