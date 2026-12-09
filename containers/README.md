# The ephemeral executor

A container that runs one agent run and keeps the conversation going across
turns. The orchestrator stays the default for everything (docs/EXECUTORS.md);
this is the `ephemeral` lane.

## Shape

```
portal ──createDispatcher()──► persistent: in-process launcher
                           └─► ephemeral:  createRemoteDispatcher()
                                             │ POST /run  { input, env, transcript? }
                                             │              input.branch ──┐
                                             │ GET  /run/{id} → result + transcript
                                             │              result.branch ─┘
                                             │       ?awaitControl=1 → + pending
                                             │ POST /run/{id}/control-results
                                             ▼
                                 Worker (routes by lane)
                                             ▼
                                 Durable Object container, sleepAfter 15m
                                             ▼
                                 containers/runner/server.mjs → the same launcher
```

The container runs the **same launcher** as the orchestrator: same agent
definition, skills, placement check and permission policy. Only the machine
differs.

The poll is also the **control channel**. A run's `reply` or `email_team` posts
to a loopback-only listener inside the container (`127.0.0.1:8081/control`, not
the port the Worker fronts); the orchestrator's own poll collects the call,
authorizes it against the run it holds, executes it against the local control
API and posts the answer back. The control API itself stays unreachable from the
container, which is the point — see docs/EXECUTORS.md § Brokered control.

## Build and deploy

Build and deploy from the **live checkout**, not from a fresh clone: the image
carries the install's own agent definition (`harness/agent/PERSONA.md`,
`agent.json`, the agent's skills), and those are untracked. A clone has none of
them, and CI cannot build this image for the same reason.

```bash
openssl rand -base64 32                         # the token; keep it, you need it twice
cd containers/worker && pnpm install
pnpm dlx wrangler secret put EXECUTOR_TOKEN     # must match the orchestrator's
pnpm dlx wrangler r2 bucket create caddie-dev-env-cache     # once; dev-env's snapshots
pnpm dlx wrangler r2 bucket lifecycle add caddie-dev-env-cache expire-snapshots snapshots/ --expire-days 14
pnpm dlx wrangler deploy                        # wrangler builds the image itself
```

The bucket has to exist before `wrangler deploy`, because `wrangler.toml` binds
it. It holds the seeded-database snapshots `dev-env` restores instead of
rebuilding (docs/DEV-ENV.md, "Kept snapshots"). The lifecycle rule clears out
snapshots for keys nothing asks for any more. An install that would rather not
have it can drop the `[[r2_buckets]]` block, and cloud runs then build their
databases in full every time.

`wrangler deploy` builds and pushes the image, so the Docker daemon has to be
reachable by the user running it (`docker info` must work, not just
`docker --version`). A plain `docker build --platform linux/amd64 -f
containers/Dockerfile .` is a useful smoke test of the image alone.

**A deploy interrupts the turns in flight.** The rollout sends each running
instance `SIGTERM`. The runner stops the turn, pushes its work in progress to
the session's branch as `WIP: interrupted by a runner redeploy`, and tells the
conversation that replying will resume it. So nothing is lost, but each of
those turns has to be picked up again by hand. Deploy between turns when you
can. See docs/EXECUTORS.md § Redeploys.

Then on the orchestrator, in `portal/.env.local`:

```
EXECUTOR_ENDPOINT=https://caddie-runner.<workers-subdomain>.workers.dev
EXECUTOR_TOKEN=<the same token>
CLAUDE_CODE_OAUTH_TOKEN=<from `claude setup-token`>
```

`EXECUTOR_ENDPOINT` and `EXECUTOR_TOKEN` are required, and have to be in the
**portal's** environment: placing a run and posting it is the portal's work,
done before any agent process exists. `harness/agent/.env` is read per run and
injected into the run's subprocess — the thing being dispatched — so a token
there never reaches the dispatcher. With either missing, a run that asks for
`ephemeral` fails with that reason; it never silently runs here instead.

`CLAUDE_CODE_OAUTH_TOKEN` is how a cloud run authenticates to the model on the
install's subscription rather than on API billing. It can live in either file;
the difference is whether *local* runs use it too. See docs/EXECUTORS.md §
Model credentials and docs/SETUP.md § 11.

## Smoke test

The `cloud` profile in `harness/agent/agent.json` exists for this: `executor:
"ephemeral"`, no skills, and every capability that needs the orchestrator
removed — so it is placeable on a container, which
`harness/src/executor/cloud-profile.shipped.test.ts` asserts against the real
agent definition. It keeps `web-search` and the built-in tools, which is enough
to prove a container runs the agent.

```bash
curl -s -X POST localhost:3000/api/control \
  -H 'content-type: application/json' \
  -d '{"action":"run","profile":"cloud","prompt":"Print node --version, the OS release and the current working directory, then stop."}'
```

That one is a single run on the shared `default` lane with no conversation
behind it — enough to prove a container runs the agent. For the
*conversational* path (the pin, the lane, `--resume` across turns), start a
conversation on the profile instead and keep replying to it:

```bash
# Turn one. Returns a conversationId; the conversation pins to `ephemeral`.
curl -s -X POST localhost:3000/api/agent/run \
  -H 'content-type: application/json' \
  -d '{"profile":"cloud","prompt":"Make a file /workspace/notes.txt containing the output of `uname -a`, then tell me what you wrote."}'

# Turn two, same lane, same container, same Claude session.
curl -s -X POST localhost:3000/api/agent/run \
  -H 'content-type: application/json' \
  -d '{"conversationId":"<from turn one>","prompt":"Read that file back to me and say whether you are the same instance."}'
```

Turn two proves the two things that make a cloud conversation work: the file is
still there (same lane, same instance) and the agent remembers writing it (the
transcript travelled home and back).

The dispatcher posts the run, polls it, brings the result and the transcript
home, and the response carries the run's output. A cloud run on this profile
cannot `reply` or send mail — those capabilities need the control API, which is
MAT-161 — so the control-API response and the portal's trace view are how you
read it.

### The broker

`cloud-broker` is `cloud` plus `reply` and `email-team` — the two capabilities
the control broker carries, and the only ones. The profile is placeable on a
container *because* the broker exists; before it, placement refused the same
capability set outright.

```bash
# `email_team` needs no conversation: it reaches the roster, which the portal
# resolves. So this proves the whole loop on a single control-API run.
curl -s -X POST localhost:3000/api/control \
  -H 'content-type: application/json' \
  -d '{"action":"run","profile":"cloud-broker","prompt":"Use email_team to send the team a one-line message saying the control broker works, and include the hostname you are running on. Then stop."}'
```

What that proves, in order: the tool found `CADDIE_CONTROL_URL` and posted to
the in-container broker; the long poll collected the call; the orchestrator
authorized it and executed it against its own control API; and the answer
travelled back, so the tool reported a real result rather than timing out. The
portal log shows `[RemoteExecutor] Brokering "email_team" for run …`.

`reply` needs a conversation, since the destination is supplied by the
orchestrator from the conversation's own record — so exercise it by starting a
conversation on the profile (`/api/agent/run`) rather than from a one-off
control run, which is refused with exactly that reason.

Worth checking on the first run:

- The portal log names the executor (`[Dispatch] Profile "cloud" -> ephemeral
  executor`) and lists what the secret policy withheld.
- The transcript appears under the orchestrator's `~/.claude/projects`, which is
  what makes a cloud run visible to `introspect` and to the portal.
- Cold start, wall time and cost for one run. Memory and disk bill on
  *provisioned* size while an instance is awake, and an agent run is long and
  mostly idle waiting on the model, so this is the number that decides whether
  the lane is worth having.

## Constraints that shaped this

- **amd64 only**, and the image must live in Cloudflare's managed registry.
- **The scheduling policy is immutable.** `[[containers]]` defaults to the
  deprecated `default` policy; moving to `durable_object` later means a
  replacement application on a new Durable Object namespace, carrying over
  neither instances nor DO storage. Nothing here persists in either, so the
  move costs a redeploy today and more than that once something does.
- **Disk is ephemeral.** A sleeping instance loses its disk; the next start is a
  fresh one from the image. The conversation therefore travels as a transcript
  (`harness/src/executor/transcript.ts`), and a coding run's real state belongs
  on a pushed branch — whose *name* travels too, out on `input.branch` and home
  on `result.branch`, so recovering it doesn't depend on the agent recalling it
  (docs/EXECUTORS.md § Resume). Snapshots (public beta) capture the filesystem but not
  memory or processes, and nothing here depends on them.
- **No documented stable egress IP**, which is why headed-browser work stays on
  the orchestrator permanently rather than waiting on a container feature.
- **No secrets in the image.** `.dockerignore` keeps every `.env` out; the
  dispatcher injects a per-run environment built from `harness/secrets.json`.

## The dev environment

The image is built on ParadeDB's Postgres image, not Node's. It also carries
Redis, MinIO and the libraries a headless browser needs, so a coding run can
start the services a repo's tests need without Docker: `dev-env up`, driven by
the repo's `.caddie/dev-env.json`. See [docs/DEV-ENV.md](../docs/DEV-ENV.md),
which includes what to change here when a repo moves its Postgres pin.

## What a cloud run can't do yet

The egress capabilities (`reply`, `email_team`, `egress`, `email`, `purge`,
`introspect`) declare `control-api`, and the control API is reachable from the
orchestrator only. Placement refuses them on `ephemeral`, so an inbound run
can't be a cloud run today — a cloud run is a scheduled or triggered one whose
result comes home through the dispatcher. Giving the control API per-run
authentication and a public address is the next step, not a shim.
