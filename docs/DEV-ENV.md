# The cloud dev environment

A coding run on the `ephemeral` executor has to verify its work the way the
repo's CI does. If it can't, it finds its bugs by pushing and reading CI, one
round trip at a time. Typecheck, lint and the unit suites don't need much, but
the database-backed suites do. Those are the ones that catch a query that
renders wrong or a read issued outside its scope. Without their services they
**skip**, and a skipped suite reports the same green as a passing one (MAT-173).

A container has no Docker: Cloudflare Containers give it no socket and no
privileged mode, so `docker compose up` isn't available. Instead:

| Half | Owned by | What it is |
|---|---|---|
| The services, as programs | this repo, `containers/Dockerfile` | Postgres with ParadeDB's extensions, Redis, MinIO, poppler, qpdf, the browser's system libraries, Node 24 |
| What a repo needs from them | the repo under work, `.caddie/dev-env.json` | which services, the variables its tests read, and its setup steps |
| Starting one from the other | `containers/dev-env/dev-env.mjs`, on `PATH` as `dev-env` | reads the manifest, starts what it asks for, refuses on a mismatch |

The split keeps this repo free of any one project's pins. A repo states what it
needs where its own CI config can be kept in step with it, and the image states
what it has.

The agent runs `dev-env up` after it clones (`cloud-coding-session` tells it
to). Nothing starts on its own, because a run that clones no repo shouldn't pay
for a database.

## The manifest

`.caddie/dev-env.json` at the repo root:

```json
{
  "$comment": "why this file exists, for the repo's own readers",
  "services": {
    "postgres": {
      "image": "paradedb/paradedb:0.27.1-pg18@sha256:…",
      "user": "postgres",
      "password": "postgres",
      "database": "app_test"
    },
    "redis": {},
    "minio": { "user": "minioadmin", "password": "minioadmin", "buckets": ["app-test"] }
  },
  "env": {
    "TEST_DATABASE_URL": "postgres://postgres:postgres@localhost:5432/app_test",
    "REQUIRE_DB": "1"
  },
  "secrets": ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_REGION"],
  "setup": [
    { "name": "Install", "run": "pnpm install --frozen-lockfile" },
    { "name": "Seed", "cwd": "app", "run": "pnpm db:test fresh" }
  ]
}
```

| Field | Means |
|---|---|
| `services.postgres` | Started by the base image's own entrypoint, so the extension bootstrap is the one compose and CI get. `image` is **required** and must equal the image the runner was built from, digest and all. `password` omitted means trust auth on loopback. The data directory is `/var/lib/dev-env/postgres` — the entrypoint reads it from `$PGDATA`, which `dev-env` sets, because the runner image's environment is the runner's and not the Postgres image's. ParadeDB's memory auto-tuning is off, because the same machine runs the install and the test workers. Port 5432. |
| `services.redis` | No persistence. Port 6379. |
| `services.minio` | S3-compatible. The listed buckets are created. Port 9000. |
| `env` | Written to `/var/lib/dev-env/env.sh`. `BASH_ENV` and `/etc/profile.d` source it into every shell, so the agent's Bash tool calls see it without being told to. |
| `secrets` | Optional. Names — never values — of secrets the install exports to cloud runs that the repo's app needs too. Passed to setup steps and to a preview; see [Secrets](#secrets). |
| `setup` | Run in order from the repo root, or from `cwd` inside it, with `env` applied. They run once per container: `up` skips them when they have already run for this manifest, and `dev-env setup` runs them again. |
| `setup[].cache` | Optional. Lets a kept snapshot stand in for the step: see [Kept snapshots](#kept-snapshots). |

The parser is strict on purpose. An unknown key, an unknown service or a `cwd`
outside the repo is refused, because each of those is something somebody
expected to work.

`up` and `setup` print how long each service and step took, ending in a
summary, so where a cold start spends its time is in the output rather than a
guess:

```
[dev-env] setup timings:
[dev-env]      27.4s  Install
[dev-env]      21.3s  Build the library apps
[dev-env]       5.9s  Install the headless browser
[dev-env]     171.4s  Build the test database
[dev-env] ready in 230.5s.
```

**Set the repo's "require" variables in `env`.** A suite gated on a service
should fail when the service is missing, not skip. That makes a broken dev
environment loud instead of a quietly smaller test run.

## Secrets

`env` holds literal strings, because the manifest is committed and anything in
it is public to whoever reads the repo. An app that has to talk to a real
service — a model, for a chat-behaviour change — needs a credential, and that
lives with the install, not the repo. `secrets` is how the repo names one:

```json
{ "secrets": ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_REGION"] }
```

The value comes from the run's own environment, which is what the install's
export policy gave it ([EXECUTORS.md § Secrets](EXECUTORS.md#secrets)). Both
halves have to agree: the install exports the name, and the repo lists it.

| The name is… | What happens |
|---|---|
| listed, and the run has it | Setup steps see it, and so does a preview `expose_preview` starts. `up` prints the name, never the value. |
| listed, but the run wasn't given it | `up` warns that it is unavailable and carries on. The repo is shared by installs that export different things, and one without staging keys still wants its tests. |
| not listed | A preview doesn't get it, exported or not. (The agent's own shell, and so the setup steps it runs, already has every secret the run was given — that is the run's environment, not the app's.) |
| one of the harness's own | `up` refuses the manifest and starts nothing. These are the committed `harness/secrets.json` names (`exportable` and `harnessProvided`) plus the runner's own (`EXECUTOR_TOKEN`, `CADDIE_CONTROL_URL`, `GITHUB_TOKEN`) — so `CLAUDE_CODE_OAUTH_TOKEN` and `GH_TOKEN` never reach an app that serves an unreviewed branch to browsers, whatever a manifest says. The runner refuses a preview on the same grounds, as a second lock. An install's `secrets.local.json` names are *not* harness-owned: that is where a repo's secrets come from. |
| also a key in `env` | Refused: a value comes from one or the other. |

**No value is written to disk.** `up` records the names, in
`/var/lib/dev-env/secrets.json` (`listed`, `passed`, `unavailable`), and
nothing else. The values are already where they are needed: in the
environment the agent's Bash commands and setup steps inherit, and in the
runner's, from which it copies the listed names into a preview's process when
it starts one. So there is no file of values for `BASH_ENV` to source, for a
kept snapshot to sweep up, or for `dev-env env` to print — it shows the names
and says the values aren't shown. A snapshot key never includes one either: the
key is built from the step's command, the service builds and committed files
(below), and a secret is none of those.

This was chosen over writing the values into `env.sh`, or into a root-only
file beside it: in this image everything runs as root, so a mode bit protects
nothing, and a file of values is one more copy to outlive the run.

## Kept snapshots

A container's disk dies with it, so every cold container would rebuild its test
database from migrations and seeds. For matilda that is about three minutes of
a four-minute `up`. But that database is a function of the repo's code and the
service builds, so once one container has built it the others can restore it.
This is the design matilda's CI already uses on its self-hosted runner (its
`verify.yml`, "Restore the test database"), with the snapshot kept in R2
instead of on a runner's disk.

A setup step opts in with `cache`:

```json
{
  "name": "Build the test database",
  "cwd": "app",
  "run": "pnpm db:test fresh",
  "cache": {
    "key": ["app", "packages", "pnpm-lock.yaml", ":(exclude,glob)**/*.test.ts"],
    "postgres": ["app_test"],
    "minio": ["app-test"]
  }
}
```

| Field | Means |
|---|---|
| `key` | **Required.** Git pathspecs for everything whose contents decide what the step produces: migrations, seeds, the code the seed runs, the lockfile. Exclusions are pathspec magic, as in the example. |
| `postgres` | Databases the step fills. Dumped with `pg_dump -Fc -Z1` and restored with `pg_restore --clean --if-exists --create`. |
| `minio` | Buckets the step fills, from `services.minio.buckets`. Mirrored out and back with `mc mirror`. The bucket is emptied before a restore. |

**The key** is a hash of the step's command and `cwd`, the service builds the
state came from (the Postgres image pin, `pg_dump --version`, `minio
--version`), and `git ls-files -s` of the `key` pathspecs, which is the
committed blob of every file they cover. It changes when any of those does.
That is CI's key, with the step command added and the image's own builds in
place of `docker inspect`. matilda's `docs/CI.md`, "State outlives a job",
explains what such a key has to cover.

**When a step has a `cache`:**

1. **Hit:** the snapshot is downloaded and restored, and the step does not
   run.
2. **Miss:** the step runs, and its state is dumped and uploaded straight
   away, before any test writes to it.
3. **Cache unreachable, or a restore that fails:** the step runs as if it had
   no `cache`, and nothing is uploaded. A cache problem costs time, never the
   run. A failed restore leaves the database half-restored, so a cached step
   must build from any starting state. `fresh` can; `migrate` can't.
4. **Uncommitted changes under the `key` paths:** no key, no cache. The key
   names committed blobs and the step runs against the working tree, so
   keeping that state would give the next container a database built from
   someone's unfinished migration. Commit first, or accept the full build.

`dev-env up --no-cache` and `dev-env setup --no-cache` skip snapshots
altogether. Use them when you suspect a snapshot itself.

Restores run serially, unlike CI's `-j 4`. ParadeDB's index builds write
`paradedb._typmod_cache`, and in a parallel restore that write can land
before the table's own rows are copied in. The copy then fails on a
duplicate key, roughly one restore in six when this was measured. Serial
costs about three seconds.

### Where snapshots live

In the R2 bucket `caddie-dev-env-cache`, behind the runner Worker. The
container holds no credential for it. `containers/Dockerfile` sets
`DEV_ENV_CACHE_URL=http://dev-env-cache.internal`. That name doesn't resolve
anywhere: the Worker intercepts plain-HTTP requests to it (`outboundByHost`
in `containers/worker/src/index.ts`) and answers them from its
`DEV_ENV_CACHE` binding.

| Request | Answer |
|---|---|
| `GET /snapshots/<key>` | the snapshot (a zstd tar: `postgres/<db>.dump`, `minio/<bucket>/…`), or 404 |
| `HEAD /snapshots/<key>` | 200 or 404 |
| `PUT /snapshots/<key>` | 201 kept; 409 if the key already has a snapshot; 413 over 1 GiB |

Writes are write-once. The key names what produced the state, so a second
snapshot for the same key would be the same state. Every container of an
install shares the bucket, which carries the same trust as the install's
workspace. What it holds is test state built from repo code, never a secret.

Setting it up is once per install, before deploying the Worker
(`containers/README.md`):

```bash
pnpm dlx wrangler r2 bucket create caddie-dev-env-cache
pnpm dlx wrangler r2 bucket lifecycle add caddie-dev-env-cache expire-snapshots snapshots/ --expire-days 14
```

Each change under a repo's keyed paths writes a new snapshot, and the
lifecycle rule clears out the old ones. An install without the binding gets a
503 from the cache, which `dev-env` reports as "cache unavailable" before
building as it always has.

## When the Postgres pin moves

The image carries one Postgres build, named in `containers/Dockerfile` as
`POSTGRES_IMAGE`. `dev-env` compares the image the manifest names with the one
the runner was built from and **starts nothing** if they differ. Testing a
migration against different extension versions is how it passes here and fails
in CI.

So bumping the pin in a repo is two changes: the repo's compose, CI and
manifest, then `POSTGRES_IMAGE` here followed by a redeploy (`containers/README.md`).
Until the redeploy, cloud runs on that repo report the mismatch rather than
testing against the old build.

## What it can't do

- **Anything that needs a container engine.** A suite that starts containers
  of its own (matilda's sandbox isolation suite, for one) can't run here, and the
  agent is told to name it as unverified.
- **Act as an unprivileged user.** The runner, and so every test, runs as
  root, which ignores file mode bits. A test that expects a permission error
  (matilda's "workspace the disk refuses" case in `chat-turn.test.ts`) fails
  here and passes in CI.
- **Run the app against real secrets — only the secrets the install exports and
  the repo names.** The image carries none; a run's environment comes from the
  install's export policy, and an app sees only what the manifest's `secrets`
  lists of that ([Secrets](#secrets)). The dev environment is for tests, local
  services and previews, not a staging deploy.
- **Survive a sleep, on its own.** Services, data and the setup stamp live on
  the container's disk and die with it, like the checkout. What brings them
  back is the runner (MAT-194). At the end of each turn it runs `dev-env stop`,
  saves `/var/lib/dev-env` and the workspace to R2, and runs `up` again. On the
  next cold start it restores both before the turn, and its `up` restarts the
  services and finds the setup stamp, so setup is skipped. The restore is used
  only when the saved checkout matches the pushed branch
  ([EXECUTORS.md § Resume](EXECUTORS.md#resume)). When there is no saved state,
  or it doesn't match, the agent re-clones and runs `up` from scratch, which is
  why setup still has to be repeatable. A step with a `cache` restores its kept
  snapshot then; every other step runs again. Saved state expires about three
  days after a lane's last turn, and processes never survive: a preview has to
  be exposed again.

On the `persistent` executor none of this applies. The orchestrator has Docker,
and a repo's own `make db` works there.
