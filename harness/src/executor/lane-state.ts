/**
 * Lane state: a container lane's disk, cached across sleeps (MAT-194).
 *
 * A cloud container sleeps fifteen minutes after its last turn and its disk
 * goes with it, so the next turn used to start from nothing: re-clone, then
 * `dev-env up` from scratch — install, Postgres, seeding. This keeps the disk
 * worth keeping in R2 instead, and puts it back on a cold start:
 *
 *   - **Save**, at the end of each turn, after its result is reported: stop
 *     `dev-env`'s services cleanly (a Postgres data directory copied while the
 *     server runs is a crash image), tar the workspace and `/var/lib/dev-env`
 *     with zstd, start the services again, and upload the archive through the
 *     Worker (`lane-state.internal`, containers/worker/src/lane-state.ts),
 *     which keys it by the asking container's own lane.
 *   - **Restore**, on the first run of a cold container whose workspace has no
 *     checkout: download, unpack to a staging directory, and **use it only if
 *     its HEAD is on the session's branch and equals or descends from that
 *     branch's head on the remote**. The pushed branch is the session's real
 *     state (docs/EXECUTORS.md § Resume); the archive is a cache of it, and a
 *     cache that disagrees is discarded in favour of today's fresh clone. Then
 *     `dev-env up`, which restarts the services and — the setup stamp having
 *     survived — skips setup.
 *
 * **Never fatal, either way.** Every failure is logged and the turn carries on
 * as it would have without this: a save that fails costs the next cold start a
 * re-clone, and a restore that fails *is* the re-clone. Nothing here throws.
 *
 * What is left out of the archive: the agent's seeded home at the workspace
 * root (`SEEDED_PATHS` — the launcher writes it fresh every turn, and its
 * `.env*` is the run's secrets), caches that rebuild themselves, and
 * `dev-env`'s own scratch files.
 *
 * **Retention.** A lane's archive is deleted when its coding session closes:
 * the portal asks the Worker to discard it once the session's channel is
 * archived (portal/lib/lane-discard.ts). The Worker then refuses every later
 * save for that lane with a 410, which `upload` below meets as a failure and
 * aborts, so the closing turn's own save, which runs after its answer is
 * delivered, can't put the archive back. What never closes, such as a thread
 * session or a discard that failed, expires by the bucket's lifecycle rule
 * about three days after its last save (containers/worker/wrangler.toml).
 */

import { execFile } from "child_process";
import { createWriteStream } from "fs";
import { mkdir, mkdtemp, readdir, rename, rm, stat, open } from "fs/promises";
import { dirname, join, relative, resolve } from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { promisify } from "util";
import { SEEDED_PATHS } from "./seeded-paths.js";

const exec = promisify(execFile);

/** Where the container reaches the Worker's lane-state store. Unset: off. */
export const LANE_STATE_URL_ENV = "LANE_STATE_URL";

/** One upload part. R2 wants ≥ 5 MiB except for the last; the Worker caps at 100. */
export const DEFAULT_PART_BYTES = 64 * 1024 * 1024;

/**
 * The largest archive worth uploading. Past this the upload costs more than
 * the re-clone it saves, and it is a sign something that should have been
 * excluded wasn't.
 */
export const DEFAULT_MAX_ARCHIVE_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Caches that rebuild themselves, excluded wherever they appear. Bulky, cheap
 * to lose, and the kind of thing whose stale copy causes more confusion than
 * its absence does.
 */
export const CACHE_EXCLUDES: readonly string[] = [".cache", ".turbo", ".next/cache", ".pnpm-store"];

/** `dev-env`'s own scratch inside its state: half-made snapshots and their temp dirs. */
const DEV_ENV_SCRATCH = ["restore-*", "keep-*", "snapshot-*"];

export interface LaneStateOptions {
  /** The Worker's lane-state store, e.g. `http://lane-state.internal`. */
  url: string;
  /** The workspace (`/workspace`). */
  workspace: string;
  /** `dev-env`'s state (`/var/lib/dev-env`). */
  devEnvState?: string;
  /** The `dev-env` command. Settable so a test can stand in for it. */
  devEnv?: string;
  /** Where archives and staging directories are made. */
  scratch?: string;
  partBytes?: number;
  maxArchiveBytes?: number;
  /** The environment the child processes see; defaults to this process's. */
  env?: NodeJS.ProcessEnv;
  log?: (message: string) => void;
}

export type SaveOutcome =
  | { saved: true; bytes: number; archiveMs: number; uploadMs: number }
  | { saved: false; reason: string };

export type RestoreOutcome =
  | { restored: true; bytes: number; downloadMs: number; totalMs: number; head: string }
  | { restored: false; reason: string };

interface Resolved {
  url: string;
  workspace: string;
  state: string;
  devEnv: string;
  scratch: string;
  partBytes: number;
  maxArchiveBytes: number;
  env: NodeJS.ProcessEnv;
  log: (message: string) => void;
}

function resolveOptions(options: LaneStateOptions): Resolved {
  return {
    url: options.url.replace(/\/+$/, ""),
    workspace: resolve(options.workspace),
    state: resolve(options.devEnvState ?? "/var/lib/dev-env"),
    devEnv: options.devEnv ?? "dev-env",
    scratch: resolve(options.scratch ?? "/var/tmp"),
    partBytes: options.partBytes ?? DEFAULT_PART_BYTES,
    maxArchiveBytes: options.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES,
    env: options.env ?? process.env,
    log: options.log ?? ((message) => console.log(`[lane-state] ${message}`)),
  };
}

/** A path as tar stores it when run from `/`. */
const member = (path: string) => relative("/", path);

const mb = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
const secs = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false
  );
}

/** The tar exclusions, in the order GNU tar needs them (anchored first). */
export function archiveExcludes(workspace: string, state: string): string[] {
  const ws = member(resolve(workspace));
  const st = member(resolve(state));
  const anchored = [
    ...SEEDED_PATHS.map((p) => (p === ".env" ? `${ws}/.env*` : `${ws}/${p}`)),
    ...DEV_ENV_SCRATCH.map((p) => `${st}/${p}`),
  ];
  return [
    "--anchored",
    ...anchored.map((p) => `--exclude=${p}`),
    "--no-anchored",
    ...CACHE_EXCLUDES.map((p) => `--exclude=${p}`),
  ];
}

// ---------------------------------------------------------------------------
// Save
// ---------------------------------------------------------------------------

/**
 * Save this lane's workspace and dev environment. Never throws.
 *
 * Only a workspace that is a git checkout is saved: that is a coding session,
 * and every other cloud run has nothing on disk worth a cold start's download.
 */
export async function saveLaneState(options: LaneStateOptions): Promise<SaveOutcome> {
  const o = resolveOptions(options);
  if (!(await exists(join(o.workspace, ".git")))) {
    return { saved: false, reason: "the workspace is not a checkout" };
  }
  const began = Date.now();
  let file: string | undefined;
  let restart = false;
  try {
    // Consistency first: nothing may be writing the data directories while tar
    // reads them. `dev-env stop` says what it stopped, which is what decides
    // whether to start it again afterwards.
    if (await exists(o.state)) {
      const stopped = await devEnv(o, ["stop"], o.workspace);
      // A stop that failed may have stopped some of them: `up` is idempotent,
      // so bring everything back either way — and don't save a copy that
      // something may still be writing.
      restart = stopped === null || !/stopped: nothing was running/.test(stopped);
      if (stopped === null) throw new Error("the dev environment's services couldn't be stopped cleanly");
    }

    await mkdir(o.scratch, { recursive: true });
    file = join(await mkdtemp(join(o.scratch, "lane-save-")), "lane.tar.zst");
    const paths = [member(o.workspace), ...((await exists(o.state)) ? [member(o.state)] : [])];
    await tar(o, [
      "-I",
      "zstd -T0 -3",
      "-cf",
      file,
      ...archiveExcludes(o.workspace, o.state),
      "-C",
      "/",
      ...paths,
    ]);
    const archived = Date.now();
    const archiveMs = archived - began;

    // The archive is taken; the services can come back while it uploads.
    if (restart) {
      await startServices(o);
      restart = false;
    }

    const bytes = (await stat(file)).size;
    if (bytes > o.maxArchiveBytes) {
      const reason = `the archive is ${mb(bytes)}, over the ${mb(o.maxArchiveBytes)} cap — not uploaded`;
      o.log(`save skipped: ${reason}`);
      return { saved: false, reason };
    }
    await upload(o, file, bytes);
    const uploadMs = Date.now() - archived;
    o.log(
      `saved ${mb(bytes)} (${paths.map((p) => `/${p}`).join(", ")}) — ` +
        `archived in ${secs(archiveMs)}, uploaded in ${secs(uploadMs)}, ${secs(Date.now() - began)} in all`
    );
    return { saved: true, bytes, archiveMs, uploadMs };
  } catch (err) {
    const reason = (err as Error).message;
    o.log(`save failed after ${secs(Date.now() - began)}, so the next cold start re-clones: ${reason}`);
    return { saved: false, reason };
  } finally {
    if (restart) await startServices(o);
    if (file) await rm(dirname(file), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Run tar. Exit 1 is "a file changed as it was read": the archive is still whole. */
async function tar(o: Resolved, args: string[]): Promise<void> {
  try {
    await exec("tar", args, { env: o.env, maxBuffer: 16 * 1024 * 1024 });
  } catch (err) {
    const e = err as { code?: number; stderr?: string; message: string };
    if (e.code === 1) {
      o.log(`tar warned, archive kept: ${(e.stderr ?? "").trim().split("\n").slice(-2).join(" ")}`);
      return;
    }
    throw new Error(`tar failed: ${(e.stderr || e.message).trim().split("\n").slice(-3).join(" ")}`);
  }
}

/** `dev-env <args>`, its output on success, null (logged) on failure. */
async function devEnv(o: Resolved, args: string[], cwd: string): Promise<string | null> {
  try {
    const { stdout } = await exec(o.devEnv, args, { cwd, env: o.env, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  } catch (err) {
    const e = err as { stderr?: string; stdout?: string; message: string };
    o.log(`dev-env ${args.join(" ")} failed: ${(e.stderr || e.stdout || e.message).trim().split("\n").slice(-3).join(" ")}`);
    return null;
  }
}

/** `dev-env up` in the checkout, when it declares a dev environment. Never throws. */
async function startServices(o: Resolved): Promise<boolean> {
  if (!(await exists(join(o.workspace, ".caddie", "dev-env.json")))) return false;
  const began = Date.now();
  const out = await devEnv(o, ["up"], o.workspace);
  if (out !== null) o.log(`dev-env up in ${secs(Date.now() - began)}`);
  return out !== null;
}

async function request(o: Resolved, method: string, path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${o.url}${path}`, { method, ...init });
  if (!res.ok) {
    const text = (await res.text().catch(() => "")).trim();
    throw new Error(`${method} ${path} answered ${res.status}${text ? `: ${text}` : ""}`);
  }
  return res;
}

/** Multipart, so no one request carries the whole archive. Aborted if it fails. */
async function upload(o: Resolved, file: string, bytes: number): Promise<void> {
  const { uploadId } = (await (await request(o, "POST", "/state/uploads")).json()) as { uploadId: string };
  const base = `/state/uploads/${encodeURIComponent(uploadId)}`;
  const handle = await open(file, "r");
  try {
    const parts: { partNumber: number; etag: string }[] = [];
    for (let offset = 0, n = 1; offset < bytes; offset += o.partBytes, n++) {
      const length = Math.min(o.partBytes, bytes - offset);
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, offset);
      const res = await request(o, "PUT", `${base}/${n}`, {
        body: chunk,
        headers: { "content-length": String(length), "content-type": "application/octet-stream" },
      });
      parts.push((await res.json()) as { partNumber: number; etag: string });
    }
    await request(o, "POST", `${base}/complete`, {
      body: JSON.stringify({ parts }),
      headers: { "content-type": "application/json" },
    });
  } catch (err) {
    await fetch(`${o.url}${base}`, { method: "DELETE" }).catch(() => undefined);
    throw err;
  } finally {
    await handle.close();
  }
}

// ---------------------------------------------------------------------------
// Restore
// ---------------------------------------------------------------------------

/**
 * Put this lane's saved state back, if there is one and it agrees with the
 * pushed branch. Never throws; on any refusal or failure the workspace is left
 * as it was found, which is the fresh-clone path.
 *
 * The caller decides *when*: a cold container (this process has not restored
 * before), a workspace with no checkout in it, and a session that has a branch
 * to check the archive against.
 */
export async function restoreLaneState(
  options: LaneStateOptions & { branch: string }
): Promise<RestoreOutcome> {
  const o = resolveOptions(options);
  const began = Date.now();
  let staging: string | undefined;
  try {
    if (await exists(join(o.workspace, ".git"))) {
      return refuse(o, "the workspace already has a checkout");
    }
    await mkdir(o.scratch, { recursive: true });
    staging = await mkdtemp(join(o.scratch, "lane-restore-"));
    const file = join(staging, "lane.tar.zst");

    const res = await fetch(`${o.url}/state`);
    if (res.status === 404) return refuse(o, "nothing saved for this lane");
    if (!res.ok || !res.body) {
      const text = (await res.text().catch(() => "")).trim();
      throw new Error(`GET /state answered ${res.status}${text ? `: ${text}` : ""}`);
    }
    await pipeline(Readable.fromWeb(res.body as never), createWriteStream(file));
    const bytes = (await stat(file)).size;
    const downloadMs = Date.now() - began;

    const unpacked = join(staging, "root");
    await mkdir(unpacked);
    await tar(o, ["-I", "zstd", "-xf", file, "-C", unpacked]);
    await rm(file, { force: true });

    const checkout = join(unpacked, member(o.workspace));
    const verdict = await usable(o, checkout, options.branch);
    if (!verdict.ok) return refuse(o, `${verdict.reason} — discarded; the turn starts from a fresh clone`);

    await moveInto(checkout, o.workspace);
    const state = join(unpacked, member(o.state));
    if (await exists(state)) {
      await rm(o.state, { recursive: true, force: true });
      await mkdir(dirname(o.state), { recursive: true });
      await move(state, o.state);
    }
    await restoreExcludedTracked(o);

    const restoredMs = Date.now() - began;
    o.log(
      `restored ${mb(bytes)} at ${options.branch}@${verdict.head.slice(0, 7)} — downloaded in ` +
        `${secs(downloadMs)}, in place in ${secs(restoredMs)}`
    );
    await startServices(o);
    const totalMs = Date.now() - began;
    return { restored: true, bytes, downloadMs, totalMs, head: verdict.head };
  } catch (err) {
    return refuse(o, `failed after ${secs(Date.now() - began)}: ${(err as Error).message}`);
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

function refuse(o: Resolved, reason: string): RestoreOutcome {
  o.log(`not restored: ${reason}`);
  return { restored: false, reason };
}

/**
 * The rule that keeps the branch the source of truth: the restored checkout is
 * on the session's branch, and its HEAD is the remote head or a descendant of
 * it. A HEAD *behind* the remote means somebody pushed since the save — a
 * review fix from another machine, say — and resuming from it would hide that.
 */
async function usable(
  o: Resolved,
  checkout: string,
  branch: string
): Promise<{ ok: true; head: string } | { ok: false; reason: string }> {
  const git = async (...args: string[]) =>
    (await exec("git", ["-C", checkout, ...args], { env: o.env, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();

  if (!(await exists(join(checkout, ".git")))) return { ok: false, reason: "the archive holds no checkout" };
  const on = await git("symbolic-ref", "--quiet", "--short", "HEAD").catch(() => "(detached)");
  if (on !== branch) return { ok: false, reason: `the saved checkout is on ${on}, not ${branch}` };
  try {
    await git("fetch", "--quiet", "origin", `+refs/heads/${branch}:refs/remotes/origin/${branch}`);
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    return { ok: false, reason: `couldn't fetch ${branch} to check it: ${(e.stderr || e.message).trim()}` };
  }
  const head = await git("rev-parse", "HEAD");
  const remote = await git("rev-parse", `refs/remotes/origin/${branch}`);
  if (head === remote) return { ok: true, head };
  const descends = await git("merge-base", "--is-ancestor", remote, head).then(
    () => true,
    () => false
  );
  if (descends) return { ok: true, head };
  return {
    ok: false,
    reason: `the saved checkout (${head.slice(0, 7)}) is not ${branch} on the remote (${remote.slice(0, 7)}) or ahead of it`,
  };
}

/** Rename, or copy and remove when the two are on different filesystems. */
async function move(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    await exec("cp", ["-a", from, to]);
    await rm(from, { recursive: true, force: true });
  }
}

/**
 * Move the checkout's top-level entries into the workspace. The workspace
 * already holds the seeded home, which the archive left out, so the two only
 * meet on a name the checkout itself owns — and there the checkout's wins.
 * If a move fails partway, what was moved is taken back out again, so a
 * failed restore never leaves half a checkout.
 */
async function moveInto(checkout: string, workspace: string): Promise<void> {
  const moved: string[] = [];
  try {
    for (const name of await readdir(checkout)) {
      const to = join(workspace, name);
      await rm(to, { recursive: true, force: true });
      await move(join(checkout, name), to);
      moved.push(to);
    }
  } catch (err) {
    for (const path of moved) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Tracked files the archive left out because they sit under a seeded name (a
 * repo with a `config/` or `.claude/` of its own), checked out again from HEAD
 * so the restored tree matches the commit rather than showing them deleted.
 */
async function restoreExcludedTracked(o: Resolved): Promise<void> {
  const { stdout } = await exec("git", ["-C", o.workspace, "ls-files", "--deleted", "-z"], {
    env: o.env,
    maxBuffer: 64 * 1024 * 1024,
  });
  const deleted = stdout.split("\0").filter(Boolean);
  for (let i = 0; i < deleted.length; i += 500) {
    await exec("git", ["-C", o.workspace, "checkout", "HEAD", "--", ...deleted.slice(i, i + 500)], { env: o.env });
  }
}

/**
 * What the runner holds: save and restore, already bound to this container's
 * paths and store. See `RunnerConfig.laneState`.
 */
export interface LaneStateHooks {
  save(): Promise<SaveOutcome>;
  restore(branch: string): Promise<RestoreOutcome>;
}

export function laneStateHooks(options: LaneStateOptions): LaneStateHooks {
  return {
    save: () => saveLaneState(options),
    restore: (branch) => restoreLaneState({ ...options, branch }),
  };
}
