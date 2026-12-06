# Executors

An **executor** is the machine a run executes on. There are two classes, and
which one a run may use is decided *before the run starts* from what its
capabilities declare they need.

| Executor | What it is | What it has | Used by |
|---|---|---|---|
| `persistent` (default) | the orchestrator machine | disk that survives between runs, a stable egress IP, the long-lived browser profile, the host's own Chrome, the install's secrets | every run that doesn't say otherwise |
| `ephemeral` | a fresh cloud container per run | a checkout, a model, headless browser at most; nothing survives the run | a profile that names it |

The executor is chosen **per run**, not per install: `AgentProfile.executor`
(or `AgentConfig.executor`) names one, and a run that names nothing gets
`DEFAULT_EXECUTOR` — `persistent`.

This supersedes "an install is one machine running one agent." An install is
still **one agent**: one `harness/agent/`, one persona, one workspace. What is
no longer true is one machine. The orchestrator machine owns the workspace and
is the only executor that exists today; an ephemeral executor runs the same
agent definition against a copy of nothing.

## Why the split is not a migration

Headed-browser work stays on `persistent` permanently. It is not waiting on a
container feature.

- **The profile is the capability.** `harness/capabilities/browser.json` runs
  `playwright-mcp --user-data-dir ${HARNESS_ROOT}/.browser-profile`. The
  logged-in sessions in that directory are the whole point. Container disk is
  ephemeral: a fresh disk from the image on every start, so the profile would
  die every run.
- **Egress IP is the harder one.** A restored session cookie arriving from a
  different ASN each run is close to the canonical bot signature. Container
  platforms give no stable egress IP by default — traffic leaves from shared
  datacenter space, and which datacenter varies. Dedicated egress IPs are a
  different product surface.
- **`chrome` has no container equivalent at all.** It drives the host's real
  Chrome through the browser extension, with the person's real logins.

Out of scope by decision, not pending: shipping browser profile state to
containers, and centralized secrets management. The orchestrator machine holds
the secrets.

## Requirements, and refusing to place a run

A capability declares what it needs from its host in its own declaration file:

```json
{
  "name": "browser",
  "requirements": ["persistent-profile", "stable-egress-ip"],
  "server": { "...": "..." }
}
```

| Requirement | Means |
|---|---|
| `persistent-profile` | a browser profile directory that survives between runs |
| `stable-egress-ip` | the same outbound IP, run after run |
| `host-browser` | the host machine's own Chrome, with real logins |

Omit the field for a capability that runs anywhere, which is nearly all of
them. The declarations and the requirement vocabulary are
`harness/src/executor/types.ts`; `harness/capabilities/*.json` is where
they're populated.

**The launcher refuses a run it cannot place.** `checkPlacement()`
(`harness/src/executor/placement.ts`) compares the run's effective capability
set against what the requested executor provides, and the launcher calls it
before any filesystem work, any resolver and any subprocess. An unplaceable run
comes back as a failed `AgentResult` whose `error` names each blocking
capability and what it needed.

Refusing is the point. The failure this prevents is the quiet one: a browser
capability mounted on a stateless container hands the agent tools that open a
browser with no session and a different IP each run. That looks like working
tools, and fails as a confusing mid-turn error — or as an account lockout.
Failing at placement, with a reason, is strictly better than degrading at first
tool use.

Two properties worth keeping:

- **`persistent` satisfies every requirement, including one the table has never
  heard of.** It is a real machine; a requirement invented later is still
  something it has. `ephemeral` provides none, so an unrecognized requirement
  fails closed in the direction that matters — the work stays on the machine
  that definitely has what it needs.
- **An unreadable declaration never refuses a run.** A missing or malformed
  capability file already leaves that capability unmounted with a warning from
  the resolver, and the run proceeds without it. Placement must not be the
  thing that kills it.

### How a capability requirement differs from a missing credential

They fail differently on purpose. A capability whose `${VAR}` is unset is
**skipped** — the run proceeds with one fewer tool, which is the right call for
optional configuration (see `harness/src/capability/mcp-resolver.ts`). An unmet
*host* requirement **refuses the whole run**, because the capability would
mount successfully and then not work.

## Contrast with runtimes and grants

Three independent axes, deliberately not folded together:

| Axis | Answers | Declared by |
|---|---|---|
| Runtime (`docs/RUNTIMES.md`) | which agent loop and model provider | profile / agent |
| Grant (`docs/PERMISSIONS.md`) | what the run may *touch* | profile / job |
| Executor (this doc) | which *machine* it runs on | profile / agent |

A compliant run and a cloud run are different questions: one is about where the
tokens go, the other about where the process runs.

## Secrets

The orchestrator holds the install's secrets. A cloud run still needs *some* —
a model key, a git token — so there is a mechanism rather than an exception:

- **`harness/secrets.json`** names which values may leave the machine, and why.
  Names only, never values. Default-deny: anything unlisted is host-only.
- **`provisionRunEnv()`** (`harness/src/executor/secrets.ts`) builds a run's
  environment from it. A `persistent` run gets the install's secrets as before;
  an `ephemeral` run gets the policy's intersection plus per-run values the
  dispatcher mints (a short-lived scoped git token), and the dispatcher logs
  exactly what it withheld.
- **Placement enforces it.** A capability's `${VAR}` references are read from
  its own declaration, so one that needs a host-only value is refused on
  `ephemeral` — Notion, Google, Linear and the artifacts token are all blocked
  by that derivation rather than by a hand-maintained list, and a capability
  that gains a credential is covered the day it gains it.
- **The runner materializes it** inside the container as the agent's `.env`
  plus `process.env`, so the launcher injects it and lists the names (never the
  values) in the run context exactly as it does locally.

Porting another secret to cloud runs is one line in the policy file with a
stated reason. That is the deliberate act; what was out of scope was porting
them all.

### Model credentials

The one credential every cloud run needs, and the one a container cannot
inherit. A run on the orchestrator authenticates as the machine's own Claude
login — the keychain on macOS, `~/.claude/.credentials.json` on Linux. A
container has neither, and nothing in the image carries them.

So the subscription travels as a token instead: `claude setup-token` mints a
one-year, subscription-scoped OAuth token, the install puts it in
`portal/.env.local` as `CLAUDE_CODE_OAUTH_TOKEN`, and the remote dispatcher
provisions it per run. Cloud runs bill the subscription, not the API.

Three properties of that worth knowing, because each one has a sharp edge:

- **It outranks the stored login.** Claude Code's precedence puts the env var
  above keychain credentials, so a local run that inherited it would silently
  stop using the machine's own session. The runtime's env allowlist therefore
  refuses this name from the host environment
  (`harness/src/runtime/claude-code.ts` § `AGENT_ENV_DENY`); an install that
  genuinely has no interactive login puts the token in the agent's `.env`,
  which reaches a run as `additionalEnv` and is not filtered.
- **An API key outranks *it*.** `ANTHROPIC_API_KEY` wins over the subscription
  token, and in `-p` mode is used whenever present — a cloud run handed both
  bills the API and reports nothing unusual. `harness/secrets.json` declares
  that as a conflict and withholds the key, with the reason logged.
- **It expires and does not refresh.** One year, no rotation, and no CLI to
  revoke it; revocation is a manual step in the Claude.ai settings. It is a
  credential for the whole account held by a container that runs repository
  code, which is the strongest argument for the brokered control channel
  (MAT-161) eventually handing out a short-lived credential per run instead of
  a long-lived one in the container's environment.

## Getting results home

A cloud run's result and its transcript come back in the dispatcher's own poll
response (`GET /run/{runId}`), and the transcript is written into the
orchestrator's `~/.claude/projects`. That is what keeps `introspect`, the
portal's transcript view and the next turn of the conversation working for a run
that executed elsewhere. Conversations are **sticky**: `conversations.executor`
records where the first run was placed and later turns are pinned to it.

## Resume

`claude --resume <sessionId>` reads a JSONL file under
`~/.claude/projects/<slugged-cwd>/`. Inside the 30-minute inactivity window the
same container instance answers and the file is simply there. After a sleep the
disk is gone, so the transcript travels: exported at the end of each run,
carried home, and written back (with each entry's `cwd` rewritten to the target
workspace) before the next run resumes. The same Claude conversation continues;
what does not survive is a frozen process, which is why a coding run pushes WIP
to its branch. Container snapshots are deliberately not load-bearing.

### Live sessions are persistent-only

A live session ([SESSIONS.md](SESSIONS.md)) is an agent process held open
between turns, so only `persistent` can offer one. `createDispatcher` resolves
the executor for a `launchSession()` the same way it does for a `launch()`, and
**throws** when the run places on `ephemeral` rather than quietly opening a
local session for work meant for the cloud — the same no-fallback rule that
governs `launch`. `portal/lib/live-sessions.ts` already treats a throw as
"no steering available" and falls back to one-shot runs, which is the correct
behaviour for an ephemeral conversation rather than a missing feature: its
continuity comes from the exported transcript and `--resume` above, not from a
process that stays alive.

## Lanes

`acquireActiveRun` serializes runs per profile because persistent runs share one
workspace. An ephemeral run has its own container and its own throwaway
workspace, so it takes a lane of its own and runs in parallel
(`runLockKey` in `portal/lib/scheduler.ts`).

## What an ephemeral executor still needs

The mechanism is implemented — image, runner, dispatcher, secret provisioning,
transcript transfer, lanes (`containers/`, `harness/src/executor/`). What is
still open:

- **An eval through the remote path**, in `evals/` and `harness-test.yml`, or
  the seam rots.
- **`docs/SETUP.md` is macOS/Homebrew-only throughout**, which is fine for the
  orchestrator; the container image carries its own Debian equivalents.
- **Egress from a cloud run.** The control API is loopback/tailnet-only, so
  `reply` and friends declare `control-api` and are refused on `ephemeral`. A
  cloud run is a scheduled or triggered one today, not an inbound one.
- **Nothing has run on Cloudflare yet.** The worker and image are unexercised
  against a real deploy.
