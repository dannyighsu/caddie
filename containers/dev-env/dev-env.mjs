#!/usr/bin/env node
/**
 * dev-env — start the services a repo's tests need, inside the runner image.
 *
 *   dev-env up       start what the manifest asks for, write its env, run setup once
 *   dev-env setup    run the manifest's setup steps again (after a migration, say)
 *   dev-env status   which services are up
 *   dev-env env      print the variables every Bash command now sees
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
 * workspace does: after a sleep the agent re-clones and runs `up` again.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const STATE = "/var/lib/dev-env";
const LOGS = "/var/log/dev-env";
const ENV_FILE = join(STATE, "env.sh");
const MANIFEST = ".caddie/dev-env.json";
const IMAGE_POSTGRES = "/etc/dev-env/postgres-image";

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
  only(manifest, ["$comment", "services", "env", "setup"], MANIFEST);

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
  return { services, env, setup, hash };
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

function writeEnv(env) {
  mkdirSync(STATE, { recursive: true });
  const lines = [
    "# Written by `dev-env up` from the repo's .caddie/dev-env.json. Sourced by",
    "# every bash in this container through BASH_ENV.",
    ...Object.entries(env).map(([k, v]) => `export ${k}=${shellQuote(v)}`),
    "",
  ];
  writeFileSync(ENV_FILE, lines.join("\n"));
}

/** Seconds since `start`, for the timing lines `up` and `setup` print. */
function since(start) {
  return `${((performance.now() - start) / 1000).toFixed(1)}s`;
}

function runSetup(manifest) {
  const timings = [];
  for (const step of manifest.setup) {
    console.log(`\n[dev-env] setup: ${step.name}`);
    const start = performance.now();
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

async function up({ forceSetup }) {
  const root = repoRoot();
  const manifest = loadManifest(root);
  mkdirSync(STATE, { recursive: true });

  const began = performance.now();
  for (const [name, config] of Object.entries(manifest.services)) {
    const start = performance.now();
    const outcome = await SERVICES[name].up(config);
    console.log(`[dev-env] ${name}: ${outcome} in ${since(start)}`);
  }

  writeEnv(manifest.env);
  console.log(`[dev-env] env: ${Object.keys(manifest.env).length} variables in ${ENV_FILE}`);

  const stamp = join(STATE, `setup-${manifest.hash}`);
  if (forceSetup || !existsSync(stamp)) {
    runSetup(manifest);
  } else {
    console.log("[dev-env] setup: already done on this container (`dev-env setup` to run it again)");
  }
  console.log(`\n[dev-env] ready in ${since(began)}.`);
}

async function status() {
  for (const [name, service] of Object.entries(SERVICES)) {
    console.log(`${name}: ${(await service.status()) ? "up" : "down"}`);
  }
  console.log(`env: ${existsSync(ENV_FILE) ? ENV_FILE : "not written"}`);
}

const USAGE = `usage: dev-env <up | setup | status | env>

  up      start the services .caddie/dev-env.json asks for, write its env, and
          run its setup steps if they have not run on this container
  setup   run the setup steps again
  status  which services are up
  env     print the variables every Bash command now sees`;

async function main(argv) {
  const [command] = argv;
  switch (command) {
    case "up":
      return up({ forceSetup: false });
    case "setup": {
      const manifest = loadManifest(repoRoot());
      writeEnv(manifest.env);
      return runSetup(manifest);
    }
    case "status":
      return status();
    case "env":
      if (!existsSync(ENV_FILE)) fail("no dev environment yet — run `dev-env up`");
      return process.stdout.write(readFileSync(ENV_FILE, "utf-8"));
    default:
      console.log(USAGE);
      process.exitCode = command ? 2 : 0;
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(`[dev-env] ${err instanceof Refusal ? err.message : err.stack}`);
  process.exit(1);
});
