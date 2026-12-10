/**
 * Lane state (./lane-state.ts) for real: real git checkouts against a bare
 * remote, real tar and zstd, and an HTTP server standing in for the Worker's
 * store (containers/worker/src/lane-state.ts has the Worker's own tests). A
 * stand-in `dev-env` records what it was asked to do.
 *
 * What matters: a saved lane comes back whole on a cold start — *only* when it
 * agrees with the pushed branch — and nothing here ever throws.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import { createServer, type Server } from "http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { archiveExcludes, restoreLaneState, saveLaneState, type LaneStateOptions } from "./lane-state.js";

let root: string;
let remote: string;
let ws: string;
let state: string;
let devEnvLog: string;
let server: Server;
let url: string;
/** What the stand-in store holds: the saved archive, and how it was sent. */
let store: { archive: Buffer | null; parts: number; fail: number | null; aborted: number };
let logs: string[];

const env = () => ({
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@t",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@t",
  GIT_CONFIG_GLOBAL: join(root, "gitconfig"),
  GIT_CONFIG_SYSTEM: "/dev/null",
  DEV_ENV_LOG: devEnvLog,
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", env: env() }).trim();
}

function options(extra: Partial<LaneStateOptions> = {}): LaneStateOptions {
  return {
    url,
    workspace: ws,
    devEnvState: state,
    devEnv: join(root, "dev-env"),
    scratch: join(root, "scratch"),
    env: env(),
    log: (m) => logs.push(m),
    ...extra,
  };
}

/** The container sleeps: its disk is gone, and the next one starts empty but for the seeded home. */
function sleepContainer() {
  rmSync(ws, { recursive: true, force: true });
  rmSync(state, { recursive: true, force: true });
  mkdirSync(join(ws, ".claude"), { recursive: true });
  writeFileSync(join(ws, ".claude", "settings.json"), "fresh from the launcher");
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "lane-state-test-"));
  writeFileSync(join(root, "gitconfig"), "");
  remote = join(root, "remote.git");
  ws = join(root, "workspace");
  state = join(root, "dev-env-state");
  devEnvLog = join(root, "dev-env.log");
  logs = [];

  // A `dev-env` that says it stopped Postgres, and records every call.
  writeFileSync(
    join(root, "dev-env"),
    `#!/bin/sh\necho "$* in $PWD" >> "$DEV_ENV_LOG"\n[ "$1" = stop ] && echo "[dev-env] stopped: postgres"\nexit 0\n`
  );
  chmodSync(join(root, "dev-env"), 0o755);

  mkdirSync(remote);
  git(root, "init", "--bare", "-q", "-b", "main", remote);
  mkdirSync(ws);
  git(ws, "init", "-q", "-b", "main");
  git(ws, "remote", "add", "origin", remote);
  mkdirSync(join(ws, ".caddie"));
  writeFileSync(join(ws, ".caddie", "dev-env.json"), "{}");
  writeFileSync(join(ws, ".gitignore"), "node_modules/\n.turbo/\n");
  writeFileSync(join(ws, "README"), "hello");
  git(ws, "add", ".");
  git(ws, "commit", "-q", "-m", "first");
  git(ws, "checkout", "-q", "-b", "the-session");
  git(ws, "push", "-q", "-u", "origin", "the-session");

  // What a session leaves on disk besides the commit: dependencies, caches,
  // the seeded home (with the run's secrets), and dev-env's state.
  mkdirSync(join(ws, "node_modules", "left-pad"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "left-pad", "index.js"), "module.exports = 1");
  mkdirSync(join(ws, "node_modules", ".cache"), { recursive: true });
  writeFileSync(join(ws, "node_modules", ".cache", "big"), "cache");
  mkdirSync(join(ws, ".turbo"));
  writeFileSync(join(ws, ".turbo", "log"), "cache");
  writeFileSync(join(ws, ".env"), "GH_TOKEN=secret-value");
  mkdirSync(join(ws, ".claude"));
  writeFileSync(join(ws, ".claude", "settings.json"), "old");
  mkdirSync(join(state, "postgres"), { recursive: true });
  writeFileSync(join(state, "postgres", "PG_VERSION"), "18");
  writeFileSync(join(state, "setup-abc123"), "stamp");
  writeFileSync(join(state, "snapshot-deadbeef.tar.zst"), "scratch");

  store = { archive: null, parts: 0, fail: null, aborted: 0 };
  const pending = new Map<string, Buffer[]>();
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const path = req.url ?? "";
    if (store.fail !== null) return res.writeHead(store.fail).end("store is down");
    if (req.method === "GET" && path === "/state") {
      if (!store.archive) return res.writeHead(404).end();
      return res.writeHead(200, { "content-length": store.archive.length }).end(store.archive);
    }
    if (req.method === "POST" && path === "/state/uploads") {
      pending.set("u1", []);
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ uploadId: "u1" }));
    }
    const part = /^\/state\/uploads\/u1\/(\d+)$/.exec(path);
    if (req.method === "PUT" && part) {
      expect(Number(req.headers["content-length"])).toBe(body.length);
      pending.get("u1")![Number(part[1]) - 1] = body;
      store.parts++;
      return res.writeHead(200).end(JSON.stringify({ partNumber: Number(part[1]), etag: `e${part[1]}` }));
    }
    if (req.method === "POST" && path === "/state/uploads/u1/complete") {
      store.archive = Buffer.concat(pending.get("u1")!);
      return res.writeHead(201).end("{}");
    }
    if (req.method === "DELETE" && path === "/state/uploads/u1") {
      store.aborted++;
      return res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise((r) => server.close(r));
  rmSync(root, { recursive: true, force: true });
});

const devEnvCalls = () => (existsSync(devEnvLog) ? readFileSync(devEnvLog, "utf-8").trim().split("\n") : []);

describe("saving a lane", () => {
  it("stops the services, archives, starts them again, and uploads in parts", async () => {
    const outcome = await saveLaneState(options({ partBytes: 256 }));
    expect(outcome.saved, JSON.stringify(outcome)).toBe(true);
    expect(store.archive).not.toBeNull();
    expect(store.parts).toBeGreaterThan(1);
    expect(devEnvCalls()).toEqual([`stop in ${ws}`, `up in ${ws}`]);
    // Size and timings, which is what tells anyone whether this is worth it.
    expect(logs.join("\n")).toMatch(/saved [\d.]+ MB .* archived in [\d.]+s, uploaded in [\d.]+s/);
  });

  it("leaves out the seeded home, its secrets, caches and dev-env's scratch", async () => {
    await saveLaneState(options());
    const archive = join(root, "saved.tar.zst");
    writeFileSync(archive, store.archive!);
    const names = execFileSync("tar", ["-I", "zstd", "-tf", archive], { encoding: "utf-8" });
    expect(names).toContain("node_modules/left-pad/index.js");
    expect(names).toContain("postgres/PG_VERSION");
    expect(names).toContain("setup-abc123");
    expect(names).not.toContain(".env");
    expect(names).not.toContain(".claude");
    expect(names).not.toContain(".cache");
    expect(names).not.toContain(".turbo");
    expect(names).not.toContain("snapshot-deadbeef");
  });

  it("doesn't start services it didn't stop", async () => {
    writeFileSync(join(root, "dev-env"), `#!/bin/sh\necho "$*" >> "$DEV_ENV_LOG"\necho "[dev-env] stopped: nothing was running"\n`);
    await saveLaneState(options());
    expect(devEnvCalls()).toEqual(["stop"]);
  });

  it("doesn't save a copy the services may still be writing, and brings them back", async () => {
    writeFileSync(
      join(root, "dev-env"),
      `#!/bin/sh\necho "$*" >> "$DEV_ENV_LOG"\n[ "$1" = stop ] && { echo "postgres did not stop" >&2; exit 1; }\nexit 0\n`
    );
    const outcome = await saveLaneState(options());
    expect(outcome.saved).toBe(false);
    expect(outcome.saved ? "" : outcome.reason).toMatch(/couldn't be stopped cleanly/);
    expect(store.archive).toBeNull();
    expect(devEnvCalls()).toEqual(["stop", "up"]);
  });

  it("skips a workspace that isn't a checkout", async () => {
    rmSync(join(ws, ".git"), { recursive: true });
    expect(await saveLaneState(options())).toEqual({ saved: false, reason: "the workspace is not a checkout" });
    expect(devEnvCalls()).toEqual([]);
  });

  it("fails quietly when the store does — the services still come back", async () => {
    store.fail = 503;
    const outcome = await saveLaneState(options());
    expect(outcome.saved).toBe(false);
    expect(logs.join("\n")).toMatch(/save failed .* 503/);
    expect(devEnvCalls()).toEqual([`stop in ${ws}`, `up in ${ws}`]);
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
  });

  it("abandons an upload that fails partway, leaving the previous archive", async () => {
    let puts = 0;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "PUT" && ++puts === 2) return new Response("boom", { status: 500 });
      return original(input, init);
    }) as typeof fetch;
    try {
      const outcome = await saveLaneState(options({ partBytes: 256 }));
      expect(outcome.saved).toBe(false);
    } finally {
      globalThis.fetch = original;
    }
    expect(store.aborted).toBe(1);
    expect(store.archive).toBeNull();
  });

  it("refuses an archive over the cap rather than uploading it", async () => {
    const outcome = await saveLaneState(options({ maxArchiveBytes: 10 }));
    expect(outcome.saved).toBe(false);
    expect(store.parts).toBe(0);
  });
});

describe("restoring a lane", () => {
  it("puts the checkout and dev-env's state back when HEAD is the pushed head", async () => {
    await saveLaneState(options());
    sleepContainer();
    rmSync(devEnvLog);

    const outcome = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(outcome.restored, JSON.stringify(outcome)).toBe(true);
    expect(git(ws, "rev-parse", "--abbrev-ref", "HEAD")).toBe("the-session");
    expect(readFileSync(join(ws, "node_modules", "left-pad", "index.js"), "utf-8")).toBe("module.exports = 1");
    expect(readFileSync(join(state, "setup-abc123"), "utf-8")).toBe("stamp");
    expect(readFileSync(join(state, "postgres", "PG_VERSION"), "utf-8")).toBe("18");
    // The launcher's fresh seeded home is untouched, and the old secrets never came back.
    expect(readFileSync(join(ws, ".claude", "settings.json"), "utf-8")).toBe("fresh from the launcher");
    expect(existsSync(join(ws, ".env"))).toBe(false);
    expect(git(ws, "status", "--porcelain", "--untracked-files=no")).toBe("");
    // `up` restarts the services; the surviving stamp is what makes it skip setup.
    expect(devEnvCalls()).toEqual([`up in ${ws}`]);
    expect(logs.join("\n")).toMatch(/restored [\d.]+ MB at the-session@\w{7} — downloaded in [\d.]+s/);
    expect(readdirSync(join(root, "scratch"))).toEqual([]);
  });

  it("uses a checkout that is ahead of the remote", async () => {
    writeFileSync(join(ws, "unpushed.txt"), "a commit the push never made");
    git(ws, "add", "unpushed.txt");
    git(ws, "commit", "-q", "-m", "ahead");
    await saveLaneState(options());
    sleepContainer();

    const outcome = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(outcome.restored).toBe(true);
    expect(readFileSync(join(ws, "unpushed.txt"), "utf-8")).toBe("a commit the push never made");
  });

  it("discards a checkout the remote has moved past, leaving the fresh-clone path", async () => {
    await saveLaneState(options());
    // Someone pushes to the branch after the save.
    const other = join(root, "other");
    git(root, "clone", "-q", "-b", "the-session", remote, other);
    writeFileSync(join(other, "review-fix.txt"), "pushed from elsewhere");
    git(other, "add", ".");
    git(other, "commit", "-q", "-m", "review fix");
    git(other, "push", "-q");
    sleepContainer();
    rmSync(devEnvLog);

    const outcome = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(outcome.restored).toBe(false);
    expect(outcome.restored ? "" : outcome.reason).toMatch(/not the-session on the remote .* discarded/);
    expect(readdirSync(ws)).toEqual([".claude"]);
    expect(existsSync(state)).toBe(false);
    expect(devEnvCalls()).toEqual([]);
  });

  it("discards a checkout that is on another branch", async () => {
    await saveLaneState(options());
    sleepContainer();
    const outcome = await restoreLaneState({ ...options(), branch: "some-other-session" });
    expect(outcome.restored ? "" : outcome.reason).toMatch(/on the-session, not some-other-session/);
    expect(readdirSync(ws)).toEqual([".claude"]);
  });

  it("discards a checkout whose branch is gone from the remote", async () => {
    await saveLaneState(options());
    git(root, "--git-dir", remote, "branch", "-D", "the-session");
    sleepContainer();
    const outcome = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(outcome.restored ? "" : outcome.reason).toMatch(/couldn't fetch the-session/);
    expect(readdirSync(ws)).toEqual([".claude"]);
  });

  it("brings back tracked files that sit under a seeded name", async () => {
    mkdirSync(join(ws, "config"));
    writeFileSync(join(ws, "config", "app.json"), "{}");
    git(ws, "add", "-f", "config/app.json");
    git(ws, "commit", "-q", "-m", "a repo with its own config/");
    git(ws, "push", "-q");
    await saveLaneState(options());
    sleepContainer();

    expect((await restoreLaneState({ ...options(), branch: "the-session" })).restored).toBe(true);
    expect(readFileSync(join(ws, "config", "app.json"), "utf-8")).toBe("{}");
    expect(git(ws, "status", "--porcelain", "--untracked-files=no")).toBe("");
  });

  it("does nothing to a workspace that already has a checkout", async () => {
    await saveLaneState(options());
    const outcome = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(outcome).toEqual({ restored: false, reason: "the workspace already has a checkout" });
  });

  it("is a plain no when nothing was saved, and a logged no when the store is down", async () => {
    sleepContainer();
    expect(await restoreLaneState({ ...options(), branch: "the-session" })).toEqual({
      restored: false,
      reason: "nothing saved for this lane",
    });
    store.fail = 503;
    const down = await restoreLaneState({ ...options(), branch: "the-session" });
    expect(down.restored ? "" : down.reason).toMatch(/503/);
    const unreachable = await restoreLaneState({ ...options({ url: "http://127.0.0.1:1" }), branch: "the-session" });
    expect(unreachable.restored).toBe(false);
    expect(readdirSync(ws)).toEqual([".claude"]);
  });
});

describe("archiveExcludes", () => {
  it("anchors the seeded home to the workspace root and leaves caches unanchored", () => {
    const args = archiveExcludes("/workspace", "/var/lib/dev-env");
    expect(args[0]).toBe("--anchored");
    expect(args).toContain("--exclude=workspace/.env*");
    expect(args).toContain("--exclude=workspace/config");
    expect(args).toContain("--exclude=var/lib/dev-env/snapshot-*");
    expect(args.indexOf("--no-anchored")).toBeLessThan(args.indexOf("--exclude=.turbo"));
  });
});
