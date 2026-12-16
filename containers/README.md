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

The poll is also the **control channel**. A run's `reply`, `email_team`,
`close_session`, `post_update` or `request_orchestrator_check` posts
to a loopback-only listener inside the container (`127.0.0.1:8081/control`, not
the port the Worker fronts); the orchestrator's own poll collects the call,
authorizes it against the run it holds, executes it against the local control
API and posts the answer back. The control API itself stays unreachable from the
container, which is the point — see docs/EXECUTORS.md § Brokered control.

`post_update` is how a coding session speaks in its own Slack Code channel
*during* a turn — rarely: blocked, something unexpected, a decision taken, a PR
opened, or once when the code is written and a long test run or check is about
to start; at most five a turn. The container is told only that it is a session
(`CADDIE_SESSION_CHANNEL=brokered`); the broker supplies the channel from the
run's record, and the turn's final text is still relayed as its answer. See
docs/SLACK-CODE.md § Mid-turn updates.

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
pnpm dlx wrangler r2 bucket create caddie-lane-state        # once; each lane's saved disk
pnpm dlx wrangler r2 bucket lifecycle add caddie-lane-state expire-lane-state lanes/ --expire-days 3
pnpm dlx wrangler r2 bucket create caddie-pr-shots          # once; PR screenshots
pnpm dlx wrangler r2 bucket domain add caddie-pr-shots --domain pr-shots.<zone> --zone-id <zone id>
pnpm dlx wrangler secret put PR_SHOTS_PUBLIC_URL            # https://pr-shots.<zone>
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

**A coding session can ask for these steps instead of a person.** A session
whose change needs a bucket created, a domain attached, a secret set or the
runner redeployed calls `request_orchestrator_check` with `kind: "ops-task"`:
what to do, why, the exact commands and the resources by name. A team member
approves it in the session's channel, and the orchestrator does what was
approved — from the live checkout, as above, without switching its branch —
and reports what it left in place and what it refused, as the session's next
turn (docs/EXECUTORS.md § Orchestrator checks). Secrets are set from the
install's own store; the session never sees a value.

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
  memory or processes, and nothing here depends on them. What the runner *does*
  keep is a cache: after each turn it saves the workspace and
  `/var/lib/dev-env` to the Worker's `LANE_STATE` R2 bucket, and restores them
  on a cold start, but only when the saved checkout is the pushed branch or
  ahead of it. Every failure falls back to the re-clone (MAT-194,
  `harness/src/executor/lane-state.ts`). A closed session's archive is
  deleted when it closes. The bucket and its three-day expiry backstop are a
  one-time step per install; see "Lane state" below.
- **No documented stable egress IP**, which is why headed-browser work stays on
  the orchestrator permanently rather than waiting on a container feature.
- **No secrets in the image.** `.dockerignore` keeps every `.env` out; the
  dispatcher injects a per-run environment built from `harness/secrets.json`.

## Lane state

Each lane's disk is saved between container sleeps, so a session's next cold
start skips the re-clone and the dev environment's setup (MAT-194;
docs/EXECUTORS.md § Resume has the rules). The second bucket in the deploy
steps above holds it, one object per lane under `lanes/`. Each turn replaces
that object. When the lane's coding session closes and its channel is
archived, the portal deletes it through the Worker (`DELETE /lane/saved-state`,
bearer `EXECUTOR_TOKEN`). The Worker leaves a small `lanes/<id>.closed` marker
that refuses the lane's last end-of-turn save. The lifecycle rule is the
backstop: it deletes whatever is left (thread sessions that never close, a
failed discard, the markers) three days after the last write. Like the snapshot cache, the bucket must exist before `wrangler deploy`.
An install that would rather not have it can drop that `[[r2_buckets]]` block,
and every cold start then re-clones as before.

No credential is involved. The container reaches the bucket only through the
Worker, at `lane-state.internal` (`LANE_STATE_URL` in the Dockerfile), and the
Worker keys the archive by the container that is asking. In the logs
(`wrangler tail`), `[lane-state]` lines give each save's archive size and its
archive and upload times, and each restore's download time. That is the data
for deciding whether the full workspace is worth its upload, or whether a
smaller save (`/var/lib/dev-env` plus `node_modules`) would do.

## PR screenshots

A session that changes something visible puts screenshots in its pull request,
and `gh` cannot upload images. They used to be committed to the task branch
with a note to drop them before merge, which got missed, and the PNGs landed in
the repos they showed. Now the session uploads them to the third bucket in the
deploy steps above and embeds the URL it gets back
(`harness/skills/core/cloud-coding-session/SKILL.md`, "Getting it onto the pull
request").

The container uploads with a plain `PUT http://pr-shots.internal/<name>.png`
(a fixed host the skill names directly: the session's environment is
filtered, so an image `ENV` would not reach it). The Worker checks that the file really is
an image of the type its name says, picks a random 128-bit prefix for the key,
and answers with `{url}` on the bucket's public domain. Reads never touch the
Worker; Cloudflare serves the bucket's custom domain directly.

**Images there are public by URL.** GitHub fetches markdown images anonymously
through its camo proxy, so a picture that renders inline in a private repo's
pull request is one anybody holding its link can open. The random prefix keeps
links from being guessed and the public domain does not list the bucket, but
a screenshot of a private app is only as private as its URL. Without the
binding or `PR_SHOTS_PUBLIC_URL`, uploads answer 503 and sessions fall back to
describing the change and linking the preview.

Nothing expires by default, because an expired image breaks a pull request
someone may still read. To prune, delete by age with a lifecycle rule
(`wrangler r2 bucket lifecycle add caddie-pr-shots …`) and accept that older
PRs lose their pictures.

## The dev environment

The image is built on ParadeDB's Postgres image, not Node's. It also carries
Redis, MinIO and the libraries a headless browser needs, so a coding run can
start the services a repo's tests need without Docker: `dev-env up`, driven by
the repo's `.caddie/dev-env.json`. See [docs/DEV-ENV.md](../docs/DEV-ENV.md),
which includes what to change here when a repo moves its Postgres pin.

## Preview URLs

A coding session can put the app it is running in its container at a private
URL, so a reviewer clicks through the branch instead of checking it out
(MAT-179). The session calls `expose_preview` with a port and a start command;
the URL is

```
https://<preview id><PREVIEW_HOST_SUFFIX>/
https://<preview id>-preview.example.com/      # PREVIEW_HOST_SUFFIX = -preview.example.com
```

with a 26-character random id (128 bits) and nothing else variable in the
hostname — no lane, no session name.

### The hostname shape

A preview is a **first-level** name on the zone: one label, the id followed by
a fixed label suffix, `-preview`. `PREVIEW_HOST_SUFFIX` is everything after the
id, leading dash included: `-preview.<zone>`. Both halves of that are
deliberate:

- **First-level, so Universal SSL covers it.** The free Universal certificate
  covers `<zone>` and `*.<zone>` and nothing deeper. A second-level shape like
  `<id>.preview.<zone>` needs an Advanced Certificate (Advanced Certificate
  Manager or Total TLS), which this setup avoids.
- **A fixed label suffix, so the route and Access match only previews.** A bare
  `<id>.<zone>` would mean a Worker route of `*.<zone>/*` and an Access
  application on `*.<zone>`, which also catch `www`, `staging` and every other
  proxied host on the zone — each would get a login wall and then the "no such
  preview" page. Cloudflare routes and Access applications accept a partial
  wildcard, so `*-preview.<zone>/*` and `*-preview.<zone>` match previews and
  nothing else.

The Worker parses the same way (`previewIdFromHost` in `src/preview.ts`): a
host is a preview only if it is one label ending in the label suffix, directly
under the zone. Every other host on the zone (`staging.<zone>`, `www.<zone>`,
the apex, `a.b.<zone>`) is not, and falls through to the executor route. An id
is lowercase base32 — no `-`, no `.` — so `<id><suffix>` parses back one way
only. A `PREVIEW_HOST_SUFFIX` that isn't `-<label>.<zone>` (for instance the old
`preview.example.com`) turns previews off rather than building a wrong URL.

### How a request gets there

```
browser ──► Cloudflare Access (wildcard app) ──► Worker, preview hostname
              login + policy                       │ verify Cf-Access-Jwt-Assertion (fail closed)
                                                   │ PreviewRegistry DO: id -> lane + port
                                                   ▼
                                     lane's CaddieRunner DO
                                       container not running? -> "asleep" page, 503
                                       preview withdrawn?      -> "not running", 502
                                       else ctx.container.getTcpPort(port).fetch()
                                                   ▼
                                     the app, started and owned by the runner
```

- **Auth.** A preview hostname skips the `EXECUTOR_TOKEN` bearer check — a
  reviewer's browser has no executor token — and requires a Cloudflare Access
  token instead. The Worker verifies `Cf-Access-Jwt-Assertion` itself: RS256,
  signed by one of the team's keys (`https://<team>/cdn-cgi/access/certs`),
  issued by the team, for the preview application's AUD, in date. So an Access
  application that is missing, misconfigured or set to Bypass fails closed:
  403 without a valid token, 503 if the Worker has no Access configuration. The
  Access token and `CF_Authorization` cookie are stripped before the request
  reaches the app — the app is an unreviewed branch.
- **No cold starts.** The library's `fetch`/`containerFetch` (what `switchPort`
  feeds) starts a container that isn't running. Preview requests never go
  through it: the lane's Durable Object answers them with `previewFetch`
  (`src/preview.ts`), which checks `ctx.container.running` and goes to the
  running instance's port directly. It has no path that starts one. The
  registry lookup is plain Durable Object storage on an object that owns no
  container.
- **WebSockets** (a dev server's HMR) pass through: the container's 101 and its
  socket are what the Worker returns.
- **Registration.** The runner registers a port by posting to
  `http://preview.internal/previews`, which outbound interception hands to the
  Worker (the same trick as `dev-env-cache.internal`). The Worker knows which
  lane is asking from the interception itself, so a container can only expose
  its own ports. 8080 (the runner) and 8081 (the control broker) are refused.

### Lifecycle

- **The runner owns the process.** `expose_preview` posts to the runner's
  loopback listener (`127.0.0.1:8081/preview`), and the app runs as the
  runner's child in its own process group — not the turn's — so it keeps
  serving after the turn ends. Calling it again on the same port restarts the
  app; `stop_preview` stops it. Logs are in `/tmp/caddie-previews/`.
- **It dies with the container.** When the lane sleeps on its `sleepAfter`,
  the process goes with it and the URL answers "This preview is asleep — ask
  the session to bring it back up".
- **Preview traffic keeps the container awake, within a cap.** A preview
  request to a running lane renews `sleepAfter` only while the session's own
  last activity (the orchestrator's run traffic) is less than
  `PREVIEW_KEEP_AWAKE_MINUTES` ago — 60 by default, `0` to turn it off. So a
  reviewer clicking through a preview keeps it up for up to an hour after the
  session's last turn, and the lane then sleeps 15 minutes after the cap. An
  uncapped renewal would let an open tab keep a finished session's container,
  and one of `max_instances` lanes, awake indefinitely. WebSocket upgrades
  never count: a dev server's HMR socket reconnects with nobody looking. The
  rule is `previewKeepsAwake` in `worker/src/preview.ts`. It renews a running
  container's timer and never starts one; a reviewer who wants a sleeping
  preview back asks the session, which is a turn.
- **The URL is stable** for the lane and port: one id per (lane, port), kept
  in the lane's Durable Object storage, so a link in a PR description works
  again once the session re-exposes it. When an instance stops, its previews
  are marked withdrawn, so a fresh instance of the lane never serves whatever
  happens to be on that port until the session exposes it again.
- **What the app sees:** the runner's environment minus credentials (the
  executor token, the model credential, `GH_TOKEN`, every secret provisioned to
  the run, and anything named like a token, key, secret or password), plus the
  dev environment's variables through `BASH_ENV`, `PORT`, `HOST=0.0.0.0`, and
  `PREVIEW_URL` (for `APP_URL`). The one way back in for a run secret is the
  repo's `.caddie/dev-env.json` `secrets` list, and a harness-owned name is
  refused even there ([docs/DEV-ENV.md](../docs/DEV-ENV.md#secrets)). The
  app has to listen on 0.0.0.0: the Worker reaches it on the container's
  interface, not loopback.

### One-time setup (by hand, per install)

The Worker code is inert until these exist. Every step is in the Cloudflare
dashboard or `wrangler`, on the account that owns the Worker:

1. **Pick the zone.** A zone on this account; previews are
   `<id>-preview.<zone>` and `PREVIEW_HOST_SUFFIX = -preview.<zone>`. The
   zone's Universal SSL certificate (`*.<zone>`) covers them — no Advanced
   Certificate, no Total TLS.
2. **DNS.** A proxied (orange-cloud) wildcard record for the **whole zone**:
   `AAAA * → 100::` (i.e. `*.<zone>`). The address is never used; the Worker
   route answers. It has to be the full wildcard because DNS has no partial
   wildcards: a record named `*-preview` is a literal name, not a pattern.
   Explicit records take precedence over the wildcard, so the apex, `www` and
   every other host that has its own record are unaffected.
   **Side effect:** any made-up name on the zone (`typo.<zone>`) now resolves
   to Cloudflare instead of NXDOMAIN; with no route or origin behind it, it
   answers Cloudflare's 522. Only `*-preview.<zone>` reaches the Worker.
3. **Access application.** Zero Trust → Access → Applications → Add →
   Self-hosted. Domain: `*-preview.<zone>` (a partial wildcard: Access accepts
   it and matches only names ending in `-preview`). Never `*.<zone>`, which
   would put a login wall in front of every host on the zone. Policy: Allow,
   include the team's emails or email domain (never Bypass or Everyone). Copy
   the application's **Audience (AUD) tag** from its overview, and note the
   team domain (`<team>.cloudflareaccess.com`, shown in Zero Trust settings).
4. **Worker secrets**, from `containers/worker`:
   ```bash
   pnpm dlx wrangler secret put PREVIEW_HOST_SUFFIX   # -preview.<zone>, leading dash included
   pnpm dlx wrangler secret put ACCESS_TEAM_DOMAIN    # <team>.cloudflareaccess.com
   pnpm dlx wrangler secret put ACCESS_AUD            # the AUD tag from step 3
   ```
   Secrets rather than `[vars]` so a `wrangler deploy` from the shared
   `wrangler.toml` never blanks them.
5. **The route.** Uncomment the `routes` entry at the bottom of
   `wrangler.toml` (`*-preview.<zone>/*` on `<zone>`) with your zone, and
   deploy. The deploy also applies
   migration `v2`, which creates the `PreviewRegistry` Durable Object class.

Until step 4 is done, `expose_preview` answers that previews aren't configured
on this Worker, and nothing is served.

An install that set up the earlier second-level shape (`<id>.preview.<zone>`)
cuts over once: set `PREVIEW_HOST_SUFFIX` to `-preview.<zone>`, replace the
`*.preview` DNS record with the zone-wide `*` record, move the Access
application to `*-preview.<zone>`, change the route, and drop any Advanced
Certificate bought for it. Links issued under the old shape stop working; the
session re-exposes its preview to get the new one.

### Verifying previews end to end

Unit tests cover the auth and no-cold-start logic. What they can't show is the
platform: Access in front of a wildcard route, outbound interception reaching
`preview.internal`, a WebSocket through `getTcpPort()`, and a lane really
sleeping under preview traffic. `scripts/verify-preview.mjs` checks all of
that against a **staging Worker deployed under its own name**. A separate
Worker has its own Durable Object namespaces and its own container
application, so production lanes are never touched and deploying it
interrupts no live turn.

Do this from the live checkout's machine, which has Docker, `wrangler` login and
the untracked agent definition the image carries:

```bash
# 1. A worktree of the branch, with the untracked agent files the image needs
git fetch origin <branch>
git worktree add ../caddie-preview-test origin/<branch>
cp harness/agent/PERSONA.md ../caddie-preview-test/harness/agent/
cp -r harness/agent/.claude ../caddie-preview-test/harness/agent/ 2>/dev/null || true
cd ../caddie-preview-test/containers/worker && pnpm install --ignore-workspace

# 2. A staging config next to the real one (the image path is relative to it).
#    The script names the Worker and its container application
#    caddie-runner-preview-test, sets the preview route (*-preview-test.<zone>/*,
#    which production's *-preview.<zone>/* doesn't overlap), keeps workers.dev on
#    (the verifier uses it, and wrangler disables it for a config with routes),
#    and DROPS the R2 binding: that bucket is production's, and nothing in the
#    check may write to it. The output is git-ignored.
node scripts/staging-config.mjs -preview-test.<zone> <zone>

# 3. Deploy it, then its secrets
pnpm dlx wrangler deploy -c wrangler.staging.toml
pnpm dlx wrangler secret put EXECUTOR_TOKEN      -c wrangler.staging.toml   # a fresh one
pnpm dlx wrangler secret put PREVIEW_HOST_SUFFIX -c wrangler.staging.toml   # -preview-test.<zone>
pnpm dlx wrangler secret put ACCESS_TEAM_DOMAIN  -c wrangler.staging.toml
pnpm dlx wrangler secret put ACCESS_AUD          -c wrangler.staging.toml
pnpm dlx wrangler secret put PREVIEW_KEEP_AWAKE_MINUTES -c wrangler.staging.toml   # 5, so step 6 sees both sides of the cap
```

Staging previews are `<id>-preview-test.<zone>`: first-level like
production's, so the same Universal certificate and the same zone-wide `*` DNS
record serve both, and neither the production route nor the production Access
application (both `*-preview.<zone>`) matches them.

Deploying needs only the Workers and Containers permissions the production
deploy already uses. The DNS and Access steps below need a zone on the account
and Zero Trust access. To have the orchestrator do them instead of a person,
its Cloudflare token needs: Zone DNS Edit and Workers Routes Edit on that zone,
plus Access Apps and Policies Edit and Access Service Tokens Edit on the
account.

In the dashboard, do the one-time steps above for staging: the zone-wide
proxied `*` DNS record if the zone doesn't have it yet, and an Access
application on `*-preview-test.<zone>`. Then add a **service token** (Zero Trust
→ Access → Service credentials → Service Tokens) and a second policy on that
Access application: action **Service Auth**, include that token. The script
gets through Access with it.

```bash
WORKER_URL=https://caddie-runner-preview-test.<sub>.workers.dev \
EXECUTOR_TOKEN=<the staging token> CLAUDE_CODE_OAUTH_TOKEN=<…> \
PREVIEW_HOST_SUFFIX=-preview-test.<zone> \
ACCESS_CLIENT_ID=<…> ACCESS_CLIENT_SECRET=<…> \
PREVIEW_KEEP_AWAKE_MINUTES=5 \
node scripts/verify-preview.mjs
```

The script runs one short agent run on the `cloud-preview` profile (`cloud`
plus `preview`, with nothing that waits on an orchestrator) that calls
`expose_preview` on a fixture app (`scripts/preview-fixture.mjs`). Then it
checks, printing PASS/FAIL for each:
- Access is in front, and the Worker verifies the token Access issues.
- A made-up non-preview host on the zone gets neither the Access login nor a
  preview page (with the `*` record it is Cloudflare's 522), so the route and
  the Access application match only `*-preview-test.<zone>`.
- The URL serves the app after the run has ended.
- Access credentials are stripped, and no runner secrets are in the app's
  environment.
- A WebSocket upgrade passes through.
- Hitting the URL once a minute keeps the lane up past its 15-minute
  `sleepAfter`, and stops keeping it up once `PREVIEW_KEEP_AWAKE_MINUTES` has
  run out since the session's last activity. With the staging value of 5 the
  whole run takes 25–30 minutes.
- Once the lane sleeps, the URL shows the asleep page, and five more requests
  leave the lane asleep. `GET /lane/state` reads this from the Durable Object
  without starting anything.

`--skip-sleep` stops before the wait.

To see the Worker **fail closed** without Access, temporarily remove the Access
application's policies (or the application itself) and run `node
scripts/verify-preview.mjs --access-only`. Step 1 should then report the
Worker's own 403, and step 2 fails the same way, which is expected in that
mode. Put the policies back afterwards.

Tear down: `pnpm dlx wrangler delete -c wrangler.staging.toml` (check the
`caddie-runner-preview-test` container application went with it; `wrangler
containers delete` if not), then remove the
Access application, service token and the worktree — and the `*` DNS record
only if production previews don't use it.

## What a cloud run can't do yet

The egress capabilities (`reply`, `email_team`, `egress`, `email`, `purge`,
`introspect`) declare `control-api`, and the control API is reachable from the
orchestrator only. Placement refuses them on `ephemeral`, so an inbound run
can't be a cloud run today — a cloud run is a scheduled or triggered one whose
result comes home through the dispatcher. Giving the control API per-run
authentication and a public address is the next step, not a shim.
