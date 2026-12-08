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
| `setup` | Run in order from the repo root, or from `cwd` inside it, with `env` applied. They run once per container: `up` skips them when they have already run for this manifest, and `dev-env setup` runs them again. |

The parser is strict on purpose. An unknown key, an unknown service or a `cwd`
outside the repo is refused, because each of those is something somebody
expected to work.

**Set the repo's "require" variables in `env`.** A suite gated on a service
should fail when the service is missing, not skip. That makes a broken dev
environment loud instead of a quietly smaller test run.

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
- **Run the app against real secrets.** The image carries none, and a run's
  environment comes from `harness/secrets.json`. The dev environment is for
  tests and local services, not a staging deploy.
- **Survive a sleep.** Services, data and the setup stamp live on the
  container's disk and die with it, like the checkout. The agent re-clones and
  runs `up` again, which is why setup has to be repeatable.

On the `persistent` executor none of this applies. The orchestrator has Docker,
and a repo's own `make db` works there.
