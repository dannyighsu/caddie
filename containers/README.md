# The ephemeral executor

A container that runs one agent run and keeps the conversation going across
turns. The orchestrator stays the default for everything (docs/EXECUTORS.md);
this is the `ephemeral` lane.

## Shape

```
portal ──createDispatcher()──► persistent: in-process launcher
                           └─► ephemeral:  createRemoteDispatcher()
                                             │ POST /run  { input, env, transcript? }
                                             │ GET  /run/{id} → result + transcript
                                             ▼
                                 Worker (routes by lane)
                                             ▼
                                 Durable Object container, sleepAfter 30m
                                             ▼
                                 containers/runner/server.mjs → the same launcher
```

The container runs the **same launcher** as the orchestrator: same agent
definition, skills, placement check and permission policy. Only the machine
differs.

## Build and deploy

```bash
docker build --platform linux/amd64 -f containers/Dockerfile -t caddie-runner .
cd containers/worker && pnpm install
pnpm dlx wrangler secret put EXECUTOR_TOKEN     # must match the orchestrator's
pnpm dlx wrangler deploy
```

Then on the orchestrator, in `portal/.env.local`:

```
EXECUTOR_ENDPOINT=https://caddie-runner.<account>.workers.dev
EXECUTOR_TOKEN=<the same token>
```

Both are required. With either missing, a run that asks for `ephemeral` fails
with that reason — it never silently runs here instead.

## Constraints that shaped this

- **amd64 only**, and the image must live in Cloudflare's managed registry.
- **Disk is ephemeral.** A sleeping instance loses its disk; the next start is a
  fresh one from the image. The conversation therefore travels as a transcript
  (`harness/src/executor/transcript.ts`), and a coding run's real state belongs
  on a pushed branch. Snapshots (public beta) capture the filesystem but not
  memory or processes, and nothing here depends on them.
- **No documented stable egress IP**, which is why headed-browser work stays on
  the orchestrator permanently rather than waiting on a container feature.
- **No secrets in the image.** `.dockerignore` keeps every `.env` out; the
  dispatcher injects a per-run environment built from `harness/secrets.json`.

## What a cloud run can't do yet

The egress capabilities (`reply`, `email_team`, `egress`, `email`, `purge`,
`introspect`) declare `control-api`, and the control API is reachable from the
orchestrator only. Placement refuses them on `ephemeral`, so an inbound run
can't be a cloud run today — a cloud run is a scheduled or triggered one whose
result comes home through the dispatcher. Giving the control API per-run
authentication and a public address is the next step, not a shim.
