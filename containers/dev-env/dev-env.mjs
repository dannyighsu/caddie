#!/usr/bin/env node
/**
 * dev-env — start the services a repo's tests need, inside the runner image.
 *
 *   dev-env up       start what the manifest asks for, write its env, run setup once
 *   dev-env setup    run the manifest's setup steps again (after a migration, say)
 *   dev-env status   which services are up
 *   dev-env env      print the variables every Bash command now sees (secret names, not values)
 *   dev-env stop     stop the services cleanly, so their data on disk is consistent
 *
 * A cloud coding run has no Docker: Cloudflare Containers give it no socket and
 * no privileged mode, so `docker compose up` — how a repo starts its database on
 * a laptop and in CI — is not available. The image instead carries the services
 * as plain programs (containers/Dockerfile), and this starts the ones the repo
 * under work declares in `.caddie/dev-env.json`. The repo says what it needs;
 * the image says what it has; this refuses when the two disagree rather than
 * starting something close enough. See docs/DEV-ENV.md.
 *
 * State lives outside the workspace, in /var/lib/dev-env, so nothing here shows
 * up in the checkout's `git status`. It dies with the container, like the
 * workspace does — except that the runner saves it with the checkout at the end
 * of each turn and restores both on the next cold start (MAT-194). `stop` is
 * what makes that copy consistent: Postgres shut down cleanly, not copied
 * mid-write. After a restore, `up` restarts the services and, finding the
 * setup stamp, skips setup. See "Survive a sleep" in docs/DEV-ENV.md.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Overridable so the tests can run `dev-env` without touching /var/lib. */
const STATE = process.env.DEV_ENV_STATE || "/var/lib/dev-env";
const LOGS = "/var/log/dev-env";
const ENV_FILE = join(STATE, "env.sh");
/**
 * The names — never the values — of the secrets the manifest listed, which of
 * them this run has, and which it doesn't. The runner reads it when it starts a
 * preview (harness/src/executor/preview.ts) and copies those names' values from
 * its own environment, so no value is ever written to disk here.
 */
const SECRETS_FILE = join(STATE, "secrets.json");
/** Where the committed export policy is, for the names a manifest may never list. */
const HARNESS_ROOT = process.env.HARNESS_ROOT || "/caddie/harness";
/**
 * Names the runner owns that aren't in `secrets.json`: its own bearer token,
 * the control broker's address, and `GITHUB_TOKEN` — unused by the install
 * (the token is `GH_TOKEN`) but still honoured by `gh`, so reserved. Kept in
 * step with `HARNESS_OWNED_FLOOR` in harness/src/executor/secrets.ts.
 */
const HARNESS_OWNED_FLOOR = [
  "EXECUTOR_TOKEN",
  "CADDIE_CONTROL_URL",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
];
const MANIFEST = ".caddie/dev-env.json";
const IMAGE_POSTGRES = "/etc/dev-env/postgres-image";
/** Where kept snapshots live — the Worker's R2-backed cache. Unset: no cache. */
const CACHE_URL = process.env.DEV_ENV_CACHE_URL || null;

class Refusal extends Error {}

function fail(message) {
  throw new Refusal(message);
}

// ---------------------------------------------------------------------------
// The manifest
// ---------------------------------------------------------------------------

/** The repo under work: the checkout containing the cwd, else the workspace. */
function repoRoot() {
  const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf-8" });
  if (top.status === 0) return top.stdout.trim();
  return process.env.CADDIE_WORKSPACE ?? process.cwd();
}

function only(object, allowed, where) {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) {
      fail(`${where}: unknown key "${key}" (expected one of: ${allowed.join(", ")})`);
    }
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read and check the manifest. Strict on purpose: an unknown key is a field
 * somebody expected to do something, and ignoring it is a silent skip.
 */
function loadManifest(root) {
  const path = join(root, MANIFEST);
  if (!existsSync(path)) {
    fail(`no ${MANIFEST} in ${root} — this repo declares no dev environment`);
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    fail(`${MANIFEST} is not valid JSON: ${err.message}`);
  }
  if (!isObject(manifest)) fail(`${MANIFEST} must be an object`);
  only(manifest, ["$comment", "services", "env", "secrets", "setup"], MANIFEST);

  const services = manifest.services ?? {};
  if (!isObject(services)) fail(`${MANIFEST}: services must be an object`);
  only(services, Object.keys(SERVICES), `${MANIFEST} services`);
  for (const [name, config] of Object.entries(services)) {
    if (!isObject(config)) fail(`${MANIFEST}: services.${name} must be an object`);
    SERVICES[name].check(config);
  }

  const env = manifest.env ?? {};
  if (!isObject(env)) fail(`${MANIFEST}: env must be an object`);
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) fail(`${MANIFEST}: env key "${key}" is not a variable name`);
    if (typeof value !== "string") fail(`${MANIFEST}: env.${key} must be a string`);
  }

  const secrets = checkSecrets(manifest.secrets ?? [], env);

  const setup = (manifest.setup ?? []).map((step, i) => {
    const where = `${MANIFEST} setup[${i}]`;
    if (typeof step === "string") step = { run: step };
    if (!isObject(step)) fail(`${where} must be a string or an object`);
    only(step, ["name", "run", "cwd", "cache"], where);
    if (typeof step.run !== "string" || !step.run) fail(`${where}.run must be a command`);
    const cwd = resolve(root, step.cwd ?? ".");
    const rel = relative(root, cwd);
    if (rel.startsWith("..") || isAbsolute(rel)) fail(`${where}.cwd must be inside the repo`);
    const cache = step.cache === undefined ? null : checkCache(step.cache, services, `${where}.cache`);
    return { name: step.name ?? step.run, run: step.run, cwd, cache };
  });

  const hash = createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16);
  return { root, services, env, secrets, setup, hash };
}

/**
 * The names of the harness's own credentials and variables, which a manifest
 * may never ask to have passed to an app: the committed `harness/secrets.json`
 * `exportable` and `harnessProvided`, plus the runner's own. Only the committed
 * file — an install's `secrets.local.json` is exactly where the secrets a repo
 * *should* name are added. Unreadable is a refusal, not an empty list: this is
 * the check standing between a repo's manifest and the install's model token.
 */
function harnessOwnedNames() {
  const path = join(HARNESS_ROOT, "secrets.json");
  let policy;
  try {
    policy = JSON.parse(readFileSync(path, "utf-8"));
  } catch (err) {
    fail(
      `${MANIFEST} lists secrets, but the harness's own names can't be read from ${path} ` +
        `(${err.message}) — so nothing can be checked against them and nothing was started.`
    );
  }
  return new Set([
    ...HARNESS_OWNED_FLOOR,
    ...Object.keys(isObject(policy?.exportable) ? policy.exportable : {}),
    ...(Array.isArray(policy?.harnessProvided) ? policy.harnessProvided : []),
  ]);
}

/**
 * `secrets`: names of values the run already has in its environment — what
 * the install exports to cloud runs (harness/secrets.local.json) — that the
 * repo wants its app to have too. Names only: the repo never holds a value.
 */
function checkSecrets(secrets, env) {
  if (!Array.isArray(secrets) || secrets.some((name) => typeof name !== "string")) {
    fail(`${MANIFEST}: secrets must be a list of variable names`);
  }
  if (secrets.length === 0) return [];
  const owned = harnessOwnedNames();
  for (const name of secrets) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) fail(`${MANIFEST}: secrets: "${name}" is not a variable name`);
    if (Object.hasOwn(env, name)) fail(`${MANIFEST}: ${name} is in both env and secrets — a value comes from one or the other`);
    if (owned.has(name)) {
      fail(
        `${MANIFEST}: secrets lists ${name}, which belongs to the harness (harness/secrets.json). ` +
          `A harness credential never reaches the repo's app, whatever the manifest says. ` +
          `Remove it; if the app needs a credential of its own, the install exports one under ` +
          `another name in harness/secrets.local.json.`
      );
    }
  }
  return [...new Set(secrets)];
}

/**
 * A step's `cache`: what the step leaves behind, and what decides whether a
 * snapshot of it is still the step's result. See "Kept snapshots" in
 * docs/DEV-ENV.md.
 */
function checkCache(cache, services, where) {
  if (!isObject(cache)) fail(`${where} must be an object`);
  only(cache, ["key", "postgres", "minio"], where);
  const names = (key) => {
    const value = cache[key] ?? [];
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v)) {
      fail(`${where}.${key} must be a list of names`);
    }
    return value;
  };
  const key = names("key");
  if (key.length === 0) {
    fail(`${where}.key is required: the git pathspecs whose contents decide what the step produces`);
  }
  const postgres = names("postgres");
  const minio = names("minio");
  if (postgres.length + minio.length === 0) {
    fail(`${where} keeps nothing: name the postgres databases or minio buckets the step fills`);
  }
  if (postgres.length && !services.postgres) fail(`${where}.postgres needs services.postgres`);
  for (const db of postgres) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(db)) fail(`${where}.postgres: "${db}" is not a database name`);
  }
  for (const bucket of minio) {
    if (!(services.minio?.buckets ?? []).includes(bucket)) {
      fail(`${where}.minio: "${bucket}" is not one of services.minio.buckets`);
    }
  }
  return { key, postgres, minio };
}

// ---------------------------------------------------------------------------
// Services
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function ok(command, args, env) {
  const r = spawnSync(command, args, { encoding: "utf-8", env: { ...process.env, ...env } });
  return r.status === 0 ? r.stdout.trim() : null;
}

function must(command, args, env) {
  const r = spawnSync(command, args, { encoding: "utf-8", env: { ...process.env, ...env } });
  if (r.status !== 0) {
    fail(`${command} ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r.stdout.trim();
}

/**
 * Start a long-lived process in its own session, so it outlives the Bash tool
 * call that ran `dev-env up` and the agent process behind it.
 */
function daemon(name, command, args, env) {
  mkdirSync(LOGS, { recursive: true });
  const log = openSync(join(LOGS, `${name}.log`), "a");
  const child = spawn(command, args, {
    detached: true,
    stdio: ["ignore", log, log],
    env: { ...process.env, ...env },
  });
  child.unref();
}

async function waitFor(name, healthy, seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    if (await healthy()) return;
    await sleep(500);
  }
  fail(`${name} did not come up within ${seconds}s — see ${join(LOGS, `${name}.log`)}`);
}

function stringField(config, key, where) {
  if (config[key] !== undefined && typeof config[key] !== "string") {
    fail(`${where}.${key} must be a string`);
  }
}

const SERVICES = {
  /**
   * Postgres, as the image's own entrypoint starts it — which is what runs the
   * extension bootstrap the repo's compose file and CI get.
   */
  postgres: {
    check(config) {
      const where = `${MANIFEST} services.postgres`;
      only(config, ["image", "user", "password", "database"], where);
      if (typeof config.image !== "string") {
        fail(`${where}.image is required: the image reference the repo pins, digest and all`);
      }
      for (const key of ["user", "password", "database"]) stringField(config, key, where);
    },
    async up(config) {
      const carried = existsSync(IMAGE_POSTGRES) ? readFileSync(IMAGE_POSTGRES, "utf-8").trim() : null;
      if (carried !== config.image) {
        fail(
          `this repo pins Postgres ${config.image}, but the runner image carries ` +
            `${carried ?? "none"}. Testing against a different build is how a migration ` +
            `passes here and fails in CI, so nothing was started. Rebuild the runner with ` +
            `POSTGRES_IMAGE set to the repo's pin (containers/Dockerfile).`
        );
      }
      const user = config.user ?? "postgres";
      const ready = () => ok("pg_isready", ["-h", "127.0.0.1", "-p", "5432", "-U", user]) !== null;
      if (ready()) return "already running";
      // The data directory, which the entrypoint takes from $PGDATA and nowhere
      // else. In a real Postgres container that comes from the image's own ENV,
      // but here the entrypoint runs as a bare process under the runner image,
      // whose environment is the runner's — so PGDATA is unset and the
      // entrypoint's first act is `mkdir -p ""`. Set it explicitly, next to the
      // rest of the dev environment's state.
      const pgdata = join(STATE, "postgres");
      mkdirSync(pgdata, { recursive: true });
      daemon("postgres", "docker-entrypoint.sh", ["postgres", "-c", "listen_addresses=127.0.0.1"], {
        PGDATA: pgdata,
        POSTGRES_USER: user,
        // Trust on loopback when no password is given, as a compose file does.
        ...(config.password
          ? { POSTGRES_PASSWORD: config.password }
          : { POSTGRES_HOST_AUTH_METHOD: "trust" }),
        POSTGRES_DB: config.database ?? user,
        // ParadeDB sizes shared_buffers to a quarter of the machine. The machine
        // here is also running the repo's install and test workers.
        PDB_TUNE: "false",
      });
      // initdb, the bootstrap scripts, then the real server: TCP only answers
      // for the last, which is the one worth waiting for.
      await waitFor("postgres", ready, 180);
      return "started";
    },
    status: () => ok("pg_isready", ["-h", "127.0.0.1", "-p", "5432"]) !== null,
  },

  redis: {
    check(config) {
      only(config, [], `${MANIFEST} services.redis`);
    },
    async up() {
      const ready = () => ok("redis-cli", ["-h", "127.0.0.1", "-p", "6379", "ping"]) === "PONG";
      if (ready()) return "already running";
      daemon("redis", "redis-server", [
        "--bind", "127.0.0.1",
        "--port", "6379",
        "--save", "",
        "--appendonly", "no",
        "--protected-mode", "yes",
      ]);
      await waitFor("redis", ready, 30);
      return "started";
    },
    status: () => ok("redis-cli", ["-h", "127.0.0.1", "-p", "6379", "ping"]) === "PONG",
  },

  /** S3-compatible object storage, with the buckets the repo expects made. */
  minio: {
    check(config) {
      const where = `${MANIFEST} services.minio`;
      only(config, ["user", "password", "buckets"], where);
      stringField(config, "user", where);
      stringField(config, "password", where);
      if (config.buckets !== undefined) {
        if (!Array.isArray(config.buckets) || config.buckets.some((b) => typeof b !== "string")) {
          fail(`${where}.buckets must be a list of names`);
        }
      }
    },
    async up(config) {
      const user = config.user ?? "minioadmin";
      const password = config.password ?? "minioadmin";
      const live = async () => {
        try {
          return (await fetch("http://127.0.0.1:9000/minio/health/live")).ok;
        } catch {
          return false;
        }
      };
      let outcome = "already running";
      if (!(await live())) {
        mkdirSync(join(STATE, "minio"), { recursive: true });
        daemon(
          "minio",
          "minio",
          ["server", join(STATE, "minio"), "--address", "127.0.0.1:9000", "--console-address", "127.0.0.1:9001"],
          { MINIO_ROOT_USER: user, MINIO_ROOT_PASSWORD: password }
        );
        await waitFor("minio", live, 60);
        outcome = "started";
      }
      const mc = { MC_CONFIG_DIR: join(STATE, "mc") };
      // Live is not ready: for a few seconds after its health endpoint answers,
      // MinIO refuses credentials with "Server not initialized yet".
      const alias = ["alias", "set", "local", "http://127.0.0.1:9000", user, password];
      await waitFor("minio", () => ok("mc", alias, mc) !== null, 60);
      for (const bucket of config.buckets ?? []) {
        must("mc", ["mb", "--ignore-existing", `local/${bucket}`], mc);
      }
      return outcome;
    },
    status: async () => {
      try {
        return (await fetch("http://127.0.0.1:9000/minio/health/live")).ok;
      } catch {
        return false;
      }
    },
  },
};

// ---------------------------------------------------------------------------
// Env and setup
// ---------------------------------------------------------------------------

function shellQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function writeEnv(manifest) {
  mkdirSync(STATE, { recursive: true });
  const lines = [
    "# Written by `dev-env up` from the repo's .caddie/dev-env.json. Sourced by",
    "# every bash in this container through BASH_ENV.",
    ...Object.entries(manifest.env).map(([k, v]) => `export ${k}=${shellQuote(v)}`),
    "",
  ];
  writeFileSync(ENV_FILE, lines.join("\n"));
  return writeSecrets(manifest.secrets);
}

/**
 * Settle the manifest's `secrets` against this process's environment — what
 * the run was given by the install's export policy — and record the outcome.
 *
 * Only names go to disk. The values are already where they need to be: in the
 * environment every Bash command and setup step inherits from the agent, and
 * in the runner's, which copies the passed names into a preview it starts. So
 * there is no file of values to protect, to leak through a snapshot, or to
 * outlive the run that was entitled to it.
 *
 * A listed name the run doesn't have is a warning, not a refusal: the repo is
 * shared by installs that export different things, and one without staging
 * keys still wants its tests.
 */
function writeSecrets(listed) {
  const passed = listed.filter((name) => typeof process.env[name] === "string" && process.env[name] !== "");
  const unavailable = listed.filter((name) => !passed.includes(name));
  writeFileSync(SECRETS_FILE, `${JSON.stringify({ listed, passed, unavailable }, null, 2)}\n`);
  return { passed, unavailable };
}

function reportSecrets({ passed, unavailable }) {
  if (passed.length) log(`secrets: passing ${passed.join(", ")} to setup and previews (values not shown)`);
  for (const name of unavailable) {
    log(
      `warning: secret ${name} is unavailable — the manifest lists it but this run wasn't given it. ` +
        `The install exports it by naming it in harness/secrets.local.json; until then whatever needs it won't work.`
    );
  }
}

/** Seconds since `start`, for the timing lines `up` and `setup` print. */
function since(start) {
  return `${((performance.now() - start) / 1000).toFixed(1)}s`;
}

// ---------------------------------------------------------------------------
// Kept snapshots
// ---------------------------------------------------------------------------
//
// A step with a `cache` section leaves state behind — a seeded database, the
// objects it wrote — that is a function of the repo's code and the service
// builds. So a container that has built it once can keep it, and every later
// container whose key matches restores it in seconds instead of rebuilding.
// The design and the key are the ones matilda's CI uses for the same database
// (its verify.yml, "Restore the test database"); the difference is where the
// snapshot lives, which here is R2 behind the Worker because a container's
// disk does not outlive it. See "Kept snapshots" in docs/DEV-ENV.md.

function log(message) {
  console.log(`[dev-env] ${message}`);
}

/**
 * The key a step's snapshot is kept under, or why it has none.
 *
 * What produced the state: the step's own command, the service builds it ran
 * against (the Postgres image pin, MinIO's build, and the pg_dump that writes
 * the dump), and the committed contents of the paths the manifest names — the
 * same `git ls-files -s` CI hashes, so a key changes exactly when a blob it
 * covers does.
 *
 * A tree with uncommitted changes under those paths gets no key at all. The
 * index names the committed blobs, but the step runs against the working tree,
 * so keeping that state under that key would hand the next container a
 * database built from somebody's half-written migration.
 */
function snapshotKey(manifest, step) {
  const pathspecs = step.cache.key;
  const git = (args) => spawnSync("git", args, { cwd: manifest.root, encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 });

  const dirty = git(["status", "--porcelain", "--untracked-files=all", "--", ...pathspecs]);
  if (dirty.status !== 0) return { reason: `git status failed: ${dirty.stderr.trim()}` };
  if (dirty.stdout.trim()) return { reason: "the keyed paths have uncommitted changes" };

  const files = git(["ls-files", "-s", "--", ...pathspecs]);
  if (files.status !== 0) return { reason: `git ls-files failed: ${files.stderr.trim()}` };
  if (!files.stdout.trim()) {
    fail(`${MANIFEST}: the cache key of "${step.name}" matches no tracked file — check its pathspecs`);
  }

  const builds = [];
  if (step.cache.postgres.length) {
    builds.push(`postgres ${manifest.services.postgres.image}`);
    builds.push(ok("pg_dump", ["--version"]) ?? "pg_dump unknown");
  }
  if (step.cache.minio.length) builds.push((ok("minio", ["--version"]) ?? "minio unknown").split("\n")[0]);

  const input = [
    "dev-env snapshot 1",
    `run ${step.run}`,
    `cwd ${relative(manifest.root, step.cwd) || "."}`,
    `postgres ${step.cache.postgres.join(" ")}`,
    `minio ${step.cache.minio.join(" ")}`,
    ...builds,
    files.stdout,
  ].join("\n");
  return { key: createHash("sha256").update(input).digest("hex").slice(0, 32) };
}

/** Run a command; refuse with its output if it fails. */
function run(command, args, { env, cwd } = {}) {
  const r = spawnSync(command, args, {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
  });
  if (r.status !== 0) {
    const out = (r.stderr || r.stdout || "").trim().split("\n").slice(-5).join("\n");
    fail(`${command} ${args.join(" ")} exited ${r.status ?? r.signal}: ${out}`);
  }
  return r.stdout;
}

function postgresConnection(manifest) {
  const config = manifest.services.postgres;
  return {
    args: ["-h", "127.0.0.1", "-p", "5432", "-U", config.user ?? "postgres", "--no-password"],
    env: config.password ? { PGPASSWORD: config.password } : {},
  };
}

const MC = { MC_CONFIG_DIR: join(STATE, "mc") };

/**
 * Fetch the snapshot for `key` into `file`. "hit", "miss", or — the cache being
 * unreachable, unconfigured or failing — `unavailable` with why. Unavailable is
 * never fatal: the step runs as it would have without a cache.
 */
function fetchSnapshot(key, file) {
  const r = spawnSync(
    "curl",
    ["-sS", "--max-time", "600", "-o", file, "-w", "%{http_code}", `${CACHE_URL}/snapshots/${key}`],
    { encoding: "utf-8" }
  );
  const code = r.stdout.trim();
  if (r.status === 0 && code === "200") return { outcome: "hit" };
  rmSync(file, { force: true });
  if (r.status === 0 && code === "404") return { outcome: "miss" };
  const why = r.status === 0 ? `HTTP ${code}` : (r.stderr || `curl exited ${r.status}`).trim();
  return { outcome: "unavailable", why };
}

/** Put what a snapshot holds back where the step would have left it. */
function restoreSnapshot(manifest, step, file) {
  const dir = mkdtempSync(join(STATE, "restore-"));
  try {
    run("tar", ["-I", "zstd", "-xf", file, "-C", dir]);
    const pg = postgresConnection(manifest);
    for (const db of step.cache.postgres) {
      // Serial, not `-j`: ParadeDB's index builds write `paradedb._typmod_cache`,
      // and under a parallel restore they can do it before that table's own
      // rows are copied in, which fails the copy on a duplicate key. Serial
      // restores every table before any index is built. It costs a few seconds.
      // `--create` drops and remakes the database from template0, as the dump
      // records, so the image's init script's own objects in it don't collide.
      run(
        "pg_restore",
        [...pg.args, "-d", "postgres", "--clean", "--if-exists", "--create", "--exit-on-error", join(dir, "postgres", `${db}.dump`)],
        { env: pg.env }
      );
    }
    for (const bucket of step.cache.minio) {
      run("mc", ["rm", "--recursive", "--force", `local/${bucket}`], { env: MC });
      run("mc", ["mirror", "--quiet", join(dir, "minio", bucket), `local/${bucket}`], { env: MC });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Snapshot what the step left and keep it under `key`. Taken straight after the
 * step, before any test has written to the database. Best-effort: a snapshot
 * that can't be kept costs the next container a rebuild, not this one its run.
 */
function keepSnapshot(manifest, step, key) {
  const dir = mkdtempSync(join(STATE, "keep-"));
  const file = `${dir}.tar.zst`;
  try {
    const pg = postgresConnection(manifest);
    mkdirSync(join(dir, "postgres"));
    for (const db of step.cache.postgres) {
      run("pg_dump", [...pg.args, "-Fc", "-Z1", "-d", db, "-f", join(dir, "postgres", `${db}.dump`)], { env: pg.env });
    }
    for (const bucket of step.cache.minio) {
      const into = join(dir, "minio", bucket);
      mkdirSync(into, { recursive: true });
      run("mc", ["mirror", "--quiet", `local/${bucket}`, into], { env: MC });
    }
    run("tar", ["-I", "zstd -T0", "-cf", file, "-C", dir, "."]);
    const size = statSync(file).size;
    const r = spawnSync(
      "curl",
      ["-sS", "--max-time", "600", "-o", "/dev/null", "-w", "%{http_code}", "-T", file, `${CACHE_URL}/snapshots/${key}`],
      { encoding: "utf-8" }
    );
    const code = r.stdout.trim();
    if (r.status === 0 && (code === "201" || code === "409")) {
      return `${(size / 1024 / 1024).toFixed(1)} MB${code === "409" ? ", already kept by another container" : ""}`;
    }
    fail(r.status === 0 ? `the cache answered HTTP ${code}` : (r.stderr || `curl exited ${r.status}`).trim());
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(file, { force: true });
  }
}

/**
 * Try to stand in for `step` with its kept snapshot. Returns whether it did,
 * and — when it didn't but could keep one afterwards — the key to keep it under.
 */
function restoreInstead(manifest, step) {
  if (!CACHE_URL) {
    log(`snapshot: none — DEV_ENV_CACHE_URL is unset, so there is no cache to restore from`);
    return { restored: false };
  }
  const { key, reason } = snapshotKey(manifest, step);
  if (!key) {
    log(`snapshot: not used — ${reason}`);
    return { restored: false };
  }
  const start = performance.now();
  const file = join(STATE, `snapshot-${key}.tar.zst`);
  const fetched = fetchSnapshot(key, file);
  if (fetched.outcome === "unavailable") {
    log(`snapshot: cache unavailable (${fetched.why}) — running the step, keeping nothing`);
    return { restored: false };
  }
  if (fetched.outcome === "miss") {
    log(`snapshot: no snapshot for ${key} yet — running the step, then keeping one`);
    return { restored: false, keep: key };
  }
  try {
    restoreSnapshot(manifest, step, file);
    log(`snapshot: restored ${key} in ${since(start)} instead of running the step`);
    return { restored: true };
  } catch (err) {
    // A half-restored database is what the step starts from now, so the step
    // has to be one that builds from anything — `fresh`, not `migrate`.
    log(`snapshot: restoring ${key} failed (${err.message}) — running the step instead`);
    return { restored: false };
  } finally {
    rmSync(file, { force: true });
  }
}

function runSetup(manifest, { cache = true } = {}) {
  const timings = [];
  for (const step of manifest.setup) {
    console.log(`\n[dev-env] setup: ${step.name}`);
    const start = performance.now();
    const plan = step.cache && cache ? restoreInstead(manifest, step) : { restored: false };
    if (step.cache && !cache) log("snapshot: skipped (--no-cache)");
    if (plan.restored) {
      timings.push([`${step.name} (restored)`, since(start)]);
      continue;
    }
    const r = spawnSync("bash", ["-c", step.run], {
      cwd: step.cwd,
      stdio: "inherit",
      env: { ...process.env, ...manifest.env },
    });
    timings.push([step.name, since(start)]);
    console.log(`[dev-env] setup: ${step.name} — ${r.status === 0 ? "done" : "failed"} in ${since(start)}`);
    if (r.status !== 0) {
      fail(`setup step "${step.name}" exited ${r.status ?? r.signal} — fix it and run \`dev-env setup\``);
    }
    if (plan.keep) {
      const keepStart = performance.now();
      try {
        log(`snapshot: kept ${plan.keep} (${keepSnapshot(manifest, step, plan.keep)}) in ${since(keepStart)}`);
      } catch (err) {
        log(`snapshot: couldn't keep ${plan.keep} — ${err.message}`);
      }
      timings.push([`${step.name} (keeping its snapshot)`, since(keepStart)]);
    }
  }
  writeFileSync(join(STATE, `setup-${manifest.hash}`), new Date().toISOString());
  if (timings.length) {
    console.log("\n[dev-env] setup timings:");
    for (const [name, took] of timings) console.log(`[dev-env]   ${took.padStart(8)}  ${name}`);
  }
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function up({ forceSetup, cache }) {
  const root = repoRoot();
  const manifest = loadManifest(root);
  mkdirSync(STATE, { recursive: true });

  const began = performance.now();
  for (const [name, config] of Object.entries(manifest.services)) {
    const start = performance.now();
    const outcome = await SERVICES[name].up(config);
    console.log(`[dev-env] ${name}: ${outcome} in ${since(start)}`);
  }

  const secrets = writeEnv(manifest);
  console.log(`[dev-env] env: ${Object.keys(manifest.env).length} variables in ${ENV_FILE}`);
  reportSecrets(secrets);

  const stamp = join(STATE, `setup-${manifest.hash}`);
  if (forceSetup || !existsSync(stamp)) {
    runSetup(manifest, { cache });
  } else {
    console.log("[dev-env] setup: already done on this container (`dev-env setup` to run it again)");
  }
  console.log(`\n[dev-env] ready in ${since(began)}.`);
}

/**
 * Stop every service that is running, cleanly, and say which. What the runner
 * calls before it saves this state (harness/src/executor/lane-state.ts): a
 * Postgres data directory copied while the server runs is a crash image at
 * best, and a clean shutdown also removes `postmaster.pid`, which a restored
 * copy would otherwise trip over. Needs no manifest — it stops what is up.
 */
async function stop() {
  const stopped = [];
  const pidFile = join(STATE, "postgres", "postmaster.pid");
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, "utf-8").split("\n")[0]);
    if (Number.isSafeInteger(pid) && pid > 0 && alive(pid)) {
      // SIGINT is Postgres's "fast" shutdown: roll back open transactions,
      // checkpoint, exit. The pid file goes when it is done.
      process.kill(pid, "SIGINT");
      await waitFor("postgres", () => !existsSync(pidFile) && !alive(pid), 60);
      stopped.push("postgres");
    }
  }
  if (await SERVICES.redis.status()) {
    ok("redis-cli", ["-h", "127.0.0.1", "-p", "6379", "shutdown", "nosave"]);
    await waitFor("redis", async () => !(await SERVICES.redis.status()), 30);
    stopped.push("redis");
  }
  if (await SERVICES.minio.status()) {
    ok("pkill", ["-TERM", "-f", "^minio server"]);
    await waitFor("minio", async () => !(await SERVICES.minio.status()), 30);
    stopped.push("minio");
  }
  console.log(`[dev-env] stopped: ${stopped.join(", ") || "nothing was running"}`);
}

/**
 * Whether `pid` is still a running process. A zombie is not: `daemon` detaches
 * the services, so once `up` exits they are orphans of PID 1 — the runner, in
 * the image, which never reaps them — and a stopped server lingers as a zombie
 * that `kill(pid, 0)` still answers for.
 */
function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) !== "Z";
  } catch {
    return true;
  }
}

async function status() {
  for (const [name, service] of Object.entries(SERVICES)) {
    console.log(`${name}: ${(await service.status()) ? "up" : "down"}`);
  }
  console.log(`env: ${existsSync(ENV_FILE) ? ENV_FILE : "not written"}`);
  const secrets = readSecretsRecord();
  if (secrets) {
    console.log(`secrets passed: ${secrets.passed.join(", ") || "none"}`);
    if (secrets.unavailable.length) console.log(`secrets unavailable: ${secrets.unavailable.join(", ")}`);
  }
}

function readSecretsRecord() {
  try {
    return JSON.parse(readFileSync(SECRETS_FILE, "utf-8"));
  } catch {
    return null;
  }
}

const USAGE = `usage: dev-env <up | setup | status | env | stop> [--no-cache]

  up      start the services .caddie/dev-env.json asks for, write its env, and
          run its setup steps if they have not run on this container
  setup   run the setup steps again
  status  which services are up
  env     print the variables every Bash command now sees
  stop    stop the running services cleanly (\`up\` starts them again)

  --no-cache   (up, setup) run every step, even one a kept snapshot could
               stand in for — for when a snapshot itself is suspect`;

async function main(argv) {
  const [command, ...flags] = argv;
  for (const flag of flags) {
    if (flag !== "--no-cache" || !["up", "setup"].includes(command)) fail(`unknown argument "${flag}"\n\n${USAGE}`);
  }
  const cache = !flags.includes("--no-cache");
  switch (command) {
    case "up":
      return up({ forceSetup: false, cache });
    case "setup": {
      const manifest = loadManifest(repoRoot());
      reportSecrets(writeEnv(manifest));
      return runSetup(manifest, { cache });
    }
    case "status":
      return status();
    case "stop":
      return stop();
    case "env":
      if (!existsSync(ENV_FILE)) fail("no dev environment yet — run `dev-env up`");
      process.stdout.write(readFileSync(ENV_FILE, "utf-8"));
      {
        const secrets = readSecretsRecord();
        if (secrets?.passed.length) {
          console.log(`# From the run's environment, values not shown: ${secrets.passed.join(" ")}`);
        }
      }
      return;
    default:
      console.log(USAGE);
      process.exitCode = command ? 2 : 0;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`[dev-env] ${err instanceof Refusal ? err.message : err.stack}`);
  process.exit(1);
});
