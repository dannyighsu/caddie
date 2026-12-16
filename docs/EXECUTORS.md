# Executors

An **executor** is the machine a run executes on. There are two classes, and
which one a run may use is decided *before the run starts* from what its
capabilities declare they need.

| Executor | What it is | What it has | Used by |
|---|---|---|---|
| `persistent` (default) | the orchestrator machine | disk that survives between runs, a stable egress IP, the long-lived browser profile, the host's own Chrome, the install's secrets | every run that doesn't say otherwise |
| `ephemeral` | a fresh cloud container per run | a checkout, a model, headless browser at most; nothing survives the run. Two routes home: the brokered control actions, and whatever MCP servers its profile declares it may proxy | a profile that names it |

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
| `headed-display` | a display to drive a *headed* browser on — `browser-clean`, the clean profile an orchestrator check uses (below) |
| `host-browser` | the host machine's own Chrome, with real logins |
| `control-api` | direct access to the loopback control API — `run`, `schedule`, `purge`, `introspect` |
| `brokered-control` | *a route* to the control API, direct or brokered (below) |
| `brokered-mcp` | a route to the orchestrator's *own* MCP servers, forwarded over the run's poll (below) |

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
  something it has. `ephemeral` provides only what something has been built to
  provide for it — today that is `brokered-control` and `brokered-mcp`, and
  nothing else — so an unrecognized requirement fails closed in the direction
  that matters: the work stays on the machine that definitely has what it
  needs.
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
- **`harness/secrets.local.json`**, beside it and untracked, is where *this*
  install adds its own. Same shape, same default-deny, same requirement that
  every name state why. See below.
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

### An install's own secrets

`secrets.json` is committed and shared, so it can only name the secrets every
install has: model credentials and a git token. An install with its own
integration — a vendor CLI whose token a coding run needs — has a secret no
other install has heard of, and the committed file is the wrong place to say so.
Editing it anyway means carrying a local diff on a repo that upgrades by `git
pull`, re-resolving that diff on every upgrade, and losing the export the one
time somebody resolves it the other way.

So the policy is two files. `harness/secrets.local.json` sits beside the
committed one, untracked, and holds this install's additions:

```json
{
  "exportable": {
    "VENDOR_CLI_TOKEN": "Vendor CLI session for a coding run against an app whose source only that CLI can fetch."
  }
}
```

The rules are the committed file's rules, because an overlay is a shorter list
and not a weaker one:

- **Names and reasons only.** The values live in `harness/agent/.env` as they
  always have, and are routed by the vault as `AGENT__VENDOR_CLI_TOKEN`. Putting
  a name here without putting the value there exports nothing; putting the value
  there without the name here is the default-deny case, and the dispatcher logs
  it as host-only.
- **Every name states why.** An entry with an empty reason is dropped with a
  warning rather than honoured. One line in a file is a low enough bar that the
  line may as well say what a cloud run needs the secret for.
- **It may add to `exportable` and `conflicts`,** and may restate a committed
  name's reason. It may **not** add to `harnessProvided` — that is also an
  export path, but a bare list of names with nothing attached, and everything an
  install exports should go through the door that makes it say why.
- **An absent overlay is the normal case.** One that exists and can't be parsed
  is deny-all, with the reason logged, exactly like a broken `secrets.json`.
  Falling back to the committed policy there is the worst available outcome: the
  install's own secret quietly stops travelling, every cloud run still works,
  and nothing anybody reads says why.
- **No restart.** The policy is read per cloud run, like the agent's `.env`, so
  adding a token and its name takes effect on the next run.

The vault carries it (`SECRETS_LOCAL_JSON` in `portal/lib/vault.ts`), so `make
vault-pull` sets an install's export policy up on a new machine along with the
secrets it governs. A machine that has the secrets but not this file exports
none of them — and does it silently, which is the failure worth routing around.

#### Handing an exported secret to the app under work

Exporting a secret puts it in the run's environment — the agent's shell — and
no further. A repo's app, started as a preview, gets none of the run's secrets
unless the repo's `.caddie/dev-env.json` lists the name under `secrets`. So an
app reaching a real service takes both halves: the install exports the name,
here, and the repo names it, there. Neither alone does anything, and a repo
that lists a name an install doesn't export gets a warning, not a failure.

For staging Bedrock keys that a chat-behaviour preview needs, the install adds
to `harness/secrets.local.json`:

```json
{
  "exportable": {
    "BEDROCK_ACCESS_KEY_ID": "Staging Bedrock keys, so a coding session's preview can exercise the app's model calls.",
    "BEDROCK_SECRET_ACCESS_KEY": "Staging Bedrock keys, so a coding session's preview can exercise the app's model calls.",
    "BEDROCK_REGION": "Region for the staging Bedrock keys."
  }
}
```

with the values in `harness/agent/.env` (`AGENT__BEDROCK_…` in the vault), and
the repo's manifest says:

```json
{ "secrets": ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_REGION"] }
```

The names in the committed `secrets.json` — the model credential and
`GH_TOKEN` among them — are the harness's own, and a manifest that lists one is
refused. The rest is [DEV-ENV.md § Secrets](DEV-ENV.md#secrets).

What this does **not** add is a way for an install to *remove* a committed
export. There is no need yet: the two names in `secrets.json` are the ones
every cloud run requires, and an install that withholds its model credential
has no cloud runs at all.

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

**A cloud run without one is refused before dispatch.** The dispatcher checks
the provisioned environment for a model credential and fails the run with the
reason — the install has none, or the export policy withheld the one it has.
Without that check the failure happens inside the container, where it reads as
`Not logged in · Please run /login` after a cold start: a message about an
interactive login, for a run whose actual problem is an environment value on
the orchestrator.

## Getting results home

A cloud run's result and its transcript come back in the dispatcher's own poll
response (`GET /run/{runId}`), and the transcript is written into the
orchestrator's `~/.claude/projects`. That is what keeps `introspect`, the
portal's transcript view and the next turn of the conversation working for a run
that executed elsewhere. Conversations are **sticky**: `conversations.executor`
records where the first run was placed and later turns are pinned to it.

A run that *never finishes* has no poll response to come back on, and that used
to mean nothing of it came home at all. It does now: the poll takes a periodic
snapshot of the transcript so a turn whose container disappears mid-run still
leaves a record and a partial answer — § Lost runs.

## Attachments: the files a message brought with it

A message's uploads are downloaded by the channel that received them — Slack,
email and Telegram all write into the orchestrator's
`runs/<month>/<day>/artifacts/<scope>/` — and the prompt names each one by its
absolute path there. On the persistent executor that path *is* the file. In a
container it is a path on another machine's disk, so the run that was handed a
screenshot opens nothing and reports that it couldn't see it. Which is the worst
shape a failure can take: the person watched the upload succeed.

So this turn's attachments travel with the run, for the same reason the
transcript does. `AgentInput.attachments` states the files the prompt refers to;
the dispatcher reads their bytes into the run request, the runner writes them
into its own workspace and **rewrites the paths in the prompt** to point there
(`harness/src/executor/attachments.ts`). Nothing above the dispatcher knows
which executor the run landed on, and the agent is never told a path it cannot
read.

Five details carry the weight:

- **Only the files this turn's prompt names.** The filter is the prompt's own
  (`[attachment:<name>]` markers in the rendered window — `promptAttachments` in
  `portal/lib/inbound-prompt.ts`), so a thread with thirty images does not
  re-ship thirty files on every turn. Both halves read it from one function, so
  "named in the prompt" and "sent to the container" cannot drift.
- **Placement mirrors the orchestrator's layout**, under `runs/`. That is
  already a seeded path (`harness/src/executor/seeded-paths.ts`), so a coding
  session's `git status` stays clean and a stray screenshot can't be committed
  into somebody else's repository. A file from outside the workspace goes to
  `runs/attachments/`, and a placement that would escape the workspace root is
  refused by the runner rather than trusted.
- **A file that can't travel says so.** Over the per-file ceiling (10 MB), over
  the per-turn total (25 MB), or unreadable, and it is named in the prompt as
  absent *with the reason*, instead of being left as a path that will fail to
  open. "I couldn't see that file, it was too large" is an answer; an ENOENT
  mid-turn is a mystery.
- **A mid-turn message carries them too.** A steer is a message like any
  other, and a person who attaches a screenshot while the agent is working has
  attached a screenshot. So `POST /run/{runId}/steer` takes the same cargo as
  `POST /run`, and the runner materializes and repoints the injected text
  before the engine sees it. Carrying them only on the cold-run path left the
  one case the feature is most often used for — "look at this" — still naming a
  path on another machine.
- **Nothing goes the other way.** An artifact a cloud run produces is still the
  run's own problem — the branch, or `artifacts-publish`. This is inbound only.

## Resume

`claude --resume <sessionId>` reads a JSONL file under
`~/.claude/projects/<slugged-cwd>/`. Inside the 15-minute inactivity window the
same container instance answers and the file is simply there. After a sleep the
disk is gone, so the transcript travels: exported at the end of each run,
carried home, and written back (with each entry's `cwd` rewritten to the target
workspace) before the next run resumes — and, for a turn that never reaches its
end, from a snapshot taken while it ran (§ Lost runs). The same Claude
conversation continues;
what does not survive is a frozen process, which is why a coding run pushes WIP
to its branch. Container snapshots are deliberately not load-bearing.

### The lane's disk is cached, never trusted over the branch

The disk comes back too, when it safely can (MAT-194). After each turn's result
is reported, the runner saves the lane's workspace and `dev-env`'s state
(`/var/lib/dev-env`: Postgres data, `env.sh`, the setup stamp) to R2 as one
zstd tarball. It stops the services cleanly first and starts them again once
the archive is taken. On the first run of a cold container it restores that
archive before the turn starts, then runs `dev-env up`, which restarts the
services and skips setup because the stamp survived. The code is
`harness/src/executor/lane-state.ts` and `containers/worker/src/lane-state.ts`.

That restored checkout is a cache of the branch, and the rule below decides
whether it is used. **A restored checkout is used only if it is on the
session's branch (`input.branch`) and its HEAD equals that branch's head on the
remote or descends from it.** Otherwise it is discarded, `/var/lib/dev-env`
with it, and the turn starts from today's fresh clone. A HEAD *behind* the
remote means something was pushed since the save, such as a review fix from
another machine, and resuming from the saved disk would hide it. A first turn
has no branch to check against, so nothing is restored on it.

- **What is saved:** the workspace and `/var/lib/dev-env`. Left out are the
  agent's seeded home (`SEEDED_PATHS`, which includes the run's `.env*`
  secrets), caches that rebuild themselves (`.cache`, `.turbo`, `.next/cache`,
  `.pnpm-store`), and `dev-env`'s own snapshot scratch. Tracked files under a
  seeded name are checked out again from HEAD after a restore.
- **Where it is saved:** the Worker's `LANE_STATE` bucket, reached through
  `lane-state.internal`. The archive is keyed by the asking container's own
  Durable Object id, so a container can only read or replace its own lane's
  state. The upload is multipart, and the previous archive stays in place until
  a new one completes.
- **How long it is kept:** until the session closes. Once a closed session's
  channel is archived (the session's own `close_session`, flushed after its
  closing answer is delivered, or the orchestrator's `close_session` override),
  the portal asks the Worker to discard the lane's archive
  (`DELETE /lane/saved-state`, bearer `EXECUTOR_TOKEN`; `portal/lib/lane-discard.ts`).
  The Worker leaves a closed marker beside it, so the closing turn's own
  end-of-turn save, which runs after its answer is delivered, is refused with a
  410 rather than putting the archive back. Nothing is discarded while a turn
  is queued or held for the lane, and the override also skips a session with a
  turn running. The Stop button and an idle shutdown are not closes and keep
  the state. Everything else, including sessions opened as threads
  (`codeChannel: false`, which never close), a discard that failed, and the
  markers themselves, falls to the bucket's lifecycle rule, about three days
  after the last write under `lanes/` (containers/worker/wrangler.toml).
- **When:** the save runs after the result is reported, so the answer never
  waits on an upload. The next run on the instance waits for the save to
  finish before it starts. An interrupted turn (a redeploy) is not saved.
- **Never fatal.** A save that fails is logged, and the next cold start
  re-clones. A restore that fails, or is refused, *is* the re-clone. The log
  lines (`[lane-state] saved … MB … archived in …, uploaded in …` and
  `restored … MB … downloaded in …`) are how to measure whether it pays.

### A turn does not end until its work is on the remote

Transcript continuity *without* filesystem continuity is worse than no
continuity, because the agent remembers editing a tree that no longer exists and
acts on the memory. So the branch is the session's real state, and it is
enforced rather than merely instructed. The `cloud-coding-session` skill tells
the agent to push before its final message; `harness/src/executor/worktree.ts`
is what happens when it doesn't.

After **every** turn in a container — including one whose run threw, which is
the case most likely to leave an unpushed tree — the runner commits anything
uncommitted, pushes anything unpushed, and appends a line to the turn's answer
saying it had to. A healthy turn is silent: the agent pushed, said so, and a
second voice confirming it is noise.

What it will not do:

- **Refuse the turn.** That was the open question on the issue, and the answer
  is no. A turn is one process, already finished by the time this runs; refusing
  would discard a completed answer *and* still lose the code. Only a push
  prevents the loss being defended against.
- **Push to the default branch.** Work left dirty on `main` is a session that
  skipped `git checkout -b`. It goes to `wip/<lane>` instead — named for the
  lane, so a second rescue in the same session fast-forwards the branch the
  first one made. Nothing lands where people pull from, and nothing is lost.
- **Rewrite anything.** No amend, no force, no rebase. A rejected push is
  reported, not retried harder.

The runner also runs `gh auth setup-git` before the turn, because `GH_TOKEN` in
the environment authenticates `gh` but not `git`, and a push with no credential
helper fails on a prompt nobody can answer.

#### The workspace is trusted, so the repo's own settings are read

Claude Code gates a *project's* `.claude/settings.json` behind a trust dialog.
Until the directory has been trusted the CLI reads the file, discards its
`permissions.allow` entries and its `hooks`, and says so on stderr:

```
Ignoring 2 permissions.allow entries from .claude/settings.json: this workspace
has not been trusted. Run Claude Code interactively here once and accept the
trust dialog, or set projects["/workspace"].hasTrustDialogAccepted: true in
/root/.claude.json.
```

Both halves of that instruction are impossible here. Nobody is at a terminal,
so the dialog can never be answered; and the record it would write lives in
`~/.claude.json`, which dies with the instance. So the gate was not something a
container could pass — it was something a container failed forever, silently, on
every turn. A session on a repo that pre-approves its own verification commands
(`MatildaAI/matilda` allows `pnpm matilda app save:*` and `app verify:*`) had
those allows dropped and met a permission refusal on each one instead.

The runner therefore records the trust itself, before the turn, merging into
whatever is already in `~/.claude.json` — see
`harness/src/executor/workspace-trust.ts`. Never fatal: a run whose project
settings are ignored is degraded, not impossible.

**Why that is not a loosening.** The dialog exists to stop a repo you merely
*opened* from running code you never agreed to run. A coding container is the
opposite: running the repo's own tooling is the job, and the agent already
executes `pnpm install`, the repo's build and its test suite — arbitrary code
from that repo, by design. A `hooks` entry in the same repo's settings is
strictly weaker than that, so honouring it adds no capability the run did not
already have. And it decides nothing about the harness's own policy: the run is
still launched with `--permission-prompts none`, `--strict-mcp-config` and the
command ruleset and capability allow-list the launcher computed via
`--settings`. Trust decides only whether the *project file* is read at all.

It is deliberately the runner's behaviour, not the launcher's. On the
orchestrator a person accepted the dialog once, for a workspace that persists.
An agent trusting directories on its own durable machine would be granting
itself something; a container trusting the throwaway directory it was built to
work in is answering a question nobody is there to answer.

#### The repo's settings.json displaces the harness's

The workspace root is both the agent's seeded home and the session's checkout,
and `.claude/settings.json` is a path they both want. The launcher symlinks the
harness's file (hooks: trace reporting, the turn-limit warning, the git and cron
blocks) into the workspace; a repo that ships its own `.claude/settings.json`
replaces that symlink with a real file at checkout.

The repo's file wins. Overwriting it would be an edit to someone else's codebase
that shows up in the session's diff, and `symlink()` over it throws `EEXIST` —
which used to take the whole launch down on the first turn after the clone. So
the launcher leaves a real file where it finds it and logs that the harness's
hooks are not active in that workspace, rather than leaving it to be inferred
from their absence. Merging the harness's hooks into the `--settings` payload
would remove the collision entirely; that is not done yet.

#### The agent does its own push, and the rescue is the exception

Two defects made that impossible until MAT-164, and both came from the workspace
root being *two things at once* — the session's checkout and the agent's seeded
home.

**`harness/scripts/block-git.py` refused the session's own push.** The hook's
job is to stop the live caddie checkout being pushed, because the files that
govern a run — `permissions.json`, `SYSTEM.md`, the hooks themselves — are read
live, so a change there is already in force rather than a proposal anybody
reviews. It used to enforce that by pattern: a push was allowed only if the
command string named a path under `mounts/`. A cloud session clones at the
workspace root, names no such path, and was denied every time — so every cloud
turn fell through to the rescue above, carrying a runner-authored WIP message
instead of the agent's own.

It now **identifies the repo** instead of matching the path. It resolves the
work tree the push would act on (`git -C`, a `cd` in the same command, else the
payload's cwd) and denies only when that tree is the checkout the harness is
running from — known by `HARNESS_ROOT` living inside it, with caddie's identity
(an `origin` naming the repo, or a `harness/` + `portal/` pair) as the signal of
last resort when `HARNESS_ROOT` is unknown. Everything else is allowed: a
mounted repo, an unrelated repo, and a session's clone at its workspace root
*including a clone of caddie itself*, which is how a cloud session gets a pull
request onto this repo. A push whose repo cannot be resolved is denied — fail
closed, because the live install is the case that matters.

**And the rescue would have committed the agent's home.** `secureWorkTree` ran a
bare `git add -A` at the workspace root, which in a container sweeps up
`config/`, `.claude/`, `mounts/`, `runs/`, `conversations/` and the rest, and
pushes the install's standing instructions and message history into someone
else's repository. The seeded paths are now listed once, in
`harness/src/executor/seeded-paths.ts`, and applied in two places:

| Where | How |
|---|---|
| `secureWorkTree`'s staging | `git add -u`, then `git add` of the untracked files that aren't seeded, then `git reset` of every seeded path that ended up in the index |
| the clone | the same paths written into `.git/info/exclude` — by the agent on the turn that clones (`cloud-coding-session`), by the runner before every turn after it |

The two differ on paths git *already* tracks, and deliberately. `info/exclude`
is gitignore semantics, which never apply to a tracked path, so a repo with a
`config/` or a `.claude/` of its own still shows its changes in the agent's own
`git status` — a session that means to edit those should see that it did, and
stage and commit them itself. The staging drops them either way, because the
launcher writes into those paths before every turn: a *tracked* change under one
of them is the harness's doing far more often than the turn's, and committing it
is how a tracked `.claude/skills` symlink was deleted out of MatildaAI/matilda
and merged to its main. The cost is that an uncommitted edit to the repo's own
`.claude/` is not rescued; the alternative was corrupting the repo on every turn.

And it is `info/exclude` rather than a `.gitignore`: a `.gitignore` would be a
change to someone else's codebase, visible in the diff and in the PR.

#### A repo that tracks `.claude/skills` keeps it

The same collision as `settings.json` above, one path over, and a destructive
one: `mountSkills` assembles a real directory of per-skill symlinks at
`<workspace>/.claude/skills`, unlinking whatever is already there. MatildaAI/matilda
tracks that path as a symlink to `../.agents/skills`, so every turn deleted a
tracked file — and with the staging above only filtering *new* files, the rescue
committed the deletion and pushed it (matilda#771's restore was undone twelve
minutes later; #774 merged the deletion).

So the launcher asks git first (`repoOwnedPaths` in `seeded-paths.ts`) and never
writes over a path the checkout owns — tracked, or an untracked symlink that
resolves back inside the work tree, which would land the per-skill links in the
repo's own directory. Three paths are checked: `.claude/skills`,
`.claude/skills-src` and `.claude/settings.json`.

When the repo owns the skills path the mount **moves to Claude Code's user
scope**, `$HOME/.claude/skills`, which it auto-loads alongside the project's own.
Skipping the mount would be simpler and is wrong: a coding session without
`cloud-coding-session` has no branch discipline, which is the thing keeping a
container's work alive. In a container `$HOME` is the image's root home and the
workspace is `/workspace`, so they never collide; the sweep of unwanted entries
is narrowed there to links this launcher made, since that directory may hold
skills that are somebody's own. `skills-src` and `settings.json` are simply
skipped and the loss logged — there is nothing to relocate.

### And the next turn is told which branch that was

A pushed branch is only recoverable if the turn that has to recover it knows the
name. The transcript holds it — the agent typed it there once — but reading it
back is the agent remembering, which is the thing that fails after a sleep. So
the name lives on the conversation instead, beside the executor pin and the
lane: `conversations.branch` in the portal's store.

It is a **round trip**, not a setting:

| Direction | Carried by | Written from |
|---|---|---|
| Out, every turn | `AgentInput.branch` → `POST /run` → the run context's `Session branch:` line | the conversation record |
| Home, every turn | `AgentResult.branch` → `GET /run/{id}` | the work tree, read by `secureWorkTree` |

Two consequences worth stating. The branch comes home **observed rather than
reported**: it is whatever `git rev-parse` says at the end of the turn, so a
turn that created the branch, switched to another one, or had its work rescued
onto `wip/<lane>` corrects the record by acting, and the orchestrator never
guesses. And unlike the executor pin, the branch is **not** write-once — where a
conversation runs must never move, but where its code sits is a fact a later
turn is entitled to change. A run that reports no branch leaves the record
alone, because a failed dispatch or a turn that only read code is not evidence
that the session has no branch; the rule is `portal/lib/session-branch.ts`.

### A container has no durable memory

The config journal (`harness/src/agent/config-journal.ts`) protects the
orchestrator's `config/` from being clobbered out of band. A container has
nothing to protect: `/workspace` is seeded from the image and discarded. The
launcher is told so by `LauncherConfig.ephemeralWorkspace`, which the runner
sets, and the journal is then off entirely — no snapshots, no drift check.

That is a correctness requirement, not a saving. The image carries
`harness/agent/` whole, so without it a container compared the seed config it
had just bootstrapped against the *install's* accumulated snapshot history and
reported every real standing instruction as deleted out of band. The first cloud
run did exactly that. `.dockerignore` now also keeps `config-history/` out of
the image, since the install's memory has no business travelling to a container
either way.

### The orchestrator holds no session for a cloud run; the container holds its own

`createDispatcher` resolves the executor for a `launchSession()` the same way it
does for a `launch()`, and **throws** `NO_EPHEMERAL_SESSION` when the run places
on `ephemeral` rather than quietly opening a local session for work meant for
the cloud — the same no-fallback rule that governs `launch`.
`portal/lib/live-sessions.ts` treats the throw as "no local session" and takes
the one-shot dispatch path.

That one-shot path is where an ephemeral conversation's `--resume` is decided,
and `portal/lib/session-resume.ts` is the decision. It is one answer with two
consequences — the session id the run launches with, **and** which prompt it
carries — because they cannot be chosen separately: a resumed run sent the
rendered thread replays the conversation at an engine that already lived
through it, and a cold run sent only the new message is an agent answering a
reply to something it has never seen. So the turn is resumed only when all
three hold, and otherwise runs cold with the thread rendered in:

- the conversation has a `session_id` from a previous run;
- `conversations.session_key` equals this message's key — the same
  `sessionKeyOf` string a live session is gated on ([SESSIONS.md](SESSIONS.md)
  § Who may use an existing session), so a session a team member started is
  never continued for a guest;
- and this machine actually has the transcript (`hasTranscript`, the same
  question `exportSession` answers moments later).

A refusal is logged with its reason and the turn still runs. The session id and
its key are written together after the run, from the executor the run landed on
rather than the one it was launched with — a first turn has nothing pinned yet,
so storing the launch key would refuse every second turn.

The dispatcher's throw is about *where a process can be held*, and it stands: the
orchestrator cannot hold open an engine that has to run on another machine.
What it does not mean, and used to say, is that nothing is held open between a
cloud conversation's turns. The container holds its own session, for as long as
its instance lives (MAT-180, `harness/src/executor/runner.ts`). So an ephemeral
conversation has two layers of continuity rather than one, and they are layered
rather than alternative:

- **Within one instance** — the engine process itself. A turn arriving in the
  15-minute awake window continues the conversation in the process that already
  holds it: no restart, no system prompt re-sent, and no transcript written out
  and read back in to tell a process what it never forgot.
- **Across instances** — the exported transcript and `--resume` above. A
  container that slept has no process and no clone, and this is the whole of
  what survives. It is the floor; the held process is an optimization on top of
  it that never replaces it, which is why every run still exports its
  transcript on the way home.

The reuse gate is the point of care, because each way of getting it wrong is
worse than not reusing at all. The held process is reused only when the run
arrives with a `sessionId`, it is *that* session's id, and the tier/profile/lane
key matches:

- **`sessionId` is what says the turn is a continuation.** The orchestrator
  sends only the new message *because* it decided to resume, and sends the
  thread rendered as text when it didn't — so a cold turn must get a cold
  process, or the thread is replayed at the engine that lived through it. One
  decision, taken on the orchestrator, honoured in the container.
- **The transcript is restored only when the session is *not* reused.** The
  live engine is still appending to that same file; writing the orchestrator's
  copy over it would roll the conversation back to the previous turn's export.
  Check and restore are one step, in that order, so they cannot disagree.
- **The key is `heldSessionKey`** — trust tier, profile, lane — the container's
  counterpart of `SessionKey` ([SESSIONS.md](SESSIONS.md)), and a boundary for
  the same reason: the capabilities, secrets, permission policy and system
  prompt were chosen when that process started and cannot be changed now. A
  differently-keyed turn gets a fresh process. (Whether a session *id* may cross
  a tier at all is decided earlier and more strictly, on the orchestrator.)

Two bounds. The idle one is `heldSessionIdleMs`, 15 minutes — deliberately the
container's own `sleepAfter` rather than the orchestrator's five-minute
`SESSION_IDLE_MS`. That figure bounds a subprocess on a long-lived machine,
where an idle conversation holding the install's secrets is worth ending early;
here the process dies with the instance regardless, so an earlier shutdown buys
nothing and costs the next turn a cold start. Each number bounds its own host
and only one applies to a given session. The other bound is the environment:
the held process keeps the env its first turn was provisioned with, so a secret
rotated mid-conversation reaches the next *instance*, not the next turn — the
same property a persistent live session has.

Holding the process open adds no second run. `start()` still refuses while a run
is in flight, a steer still has to find a turn actually in flight (the tracked
run's session is cleared the moment the turn ends, so an idle held process is
not steerable), and a message arriving between turns is the lane's next run. One
run at a time, one clone, one transcript — untouched. And a turn still does not
end until its work is pushed: the process surviving is not a reason to leave WIP
on container disk, because the disk still isn't load-bearing.

**Within** a turn there is certainly a process: the container holds `claude` for
the run's whole duration, and since MAT-177 it holds it as a streaming session
(`launchSession` inside `harness/src/executor/runner.ts`) rather than a one-shot
`claude -p` with stdin closed. That is the difference that makes a mid-turn
message possible at all, and it is the same `ClaudeCodeStreamSession` the
persistent executor steers — so a steered cloud turn reaches exactly as far as
an unsteered one: same placement check, same capabilities, same command policy,
same prompt composition. A runtime that cannot stream falls back to the one-shot
`launch` and the turn simply isn't steerable, which the runner says out loud so
the orchestrator holds the message instead of pretending.

## Lanes

`acquireActiveRun` serializes runs per profile because persistent runs share one
workspace. An ephemeral run has its own container and its own throwaway
workspace, so it takes a lane of its own and runs in parallel
(`runLockKey` in `portal/lib/scheduler.ts`).

A **lane is one container instance**, and therefore one filesystem. The Worker
routes on the `X-Caddie-Lane` header (`containers/worker/src/index.ts`), the
dispatcher sets it from `AgentInput.lane`, and the portal sets *that* from the
conversation id. So:

- **Two turns of one conversation reach the same instance.** Inside the
  15-minute window its clone, its branch and its `node_modules` are still
  there — that is what makes a conversational coding session feel like one.
- **There is a ceiling on lanes, and it is a real one.** `max_instances` in
  `containers/worker/wrangler.toml` bounds how many instances may run at once;
  past it the Worker refuses to start one and the run fails outright rather
  than queueing. Because an instance stays awake for `sleepAfter` after its
  last turn, the ceiling counts conversations that were *recently* active, not
  just concurrent ones — which is how 5 was exhausted in ordinary use. It is
  now 20, and `sleepAfter` is 15 minutes: those two numbers together decide how
  many cloud conversations can be in flight, and neither is a cost commitment,
  since an instance bills only while awake.
- **Two conversations never share a workspace.** Different lanes, different
  containers.
- **A run with no conversation** — scheduled, triggered, one-off — goes to the
  shared `default` lane, which is right for work that brings its own state and
  leaves none behind.
- **A lane runs one run at a time.** The runner refuses a second concurrent run
  with `409` (`start()` returns null). This is not a limitation to lift: two
  runs in one clone corrupt each other, and parallelism belongs to the lane, not
  to the container. The Worker can't enforce it — it routes, and cannot see what
  an instance is doing — so the runner has to.
- **One run at a time is not one message at a time.** The 409 names the run
  holding the lane, and the dispatcher adds the message to *that turn* — `POST
  /run/{runId}/steer`, which injects it into the run's agent process — rather
  than failing the message. No second run is started and no second clone is
  touched: there is one run, one workspace and one transcript in that container,
  and the message is another message in the turn that already owns them. This is
  the same thing the persistent executor does with a live session (MAT-155),
  reached over HTTP because the orchestrator is on another machine.

  The invariant above is why this had to be steering rather than queueing a
  second run, and MAT-177 is why it had to be *something*: until it existed, the
  409 ended as a failed run that delivered nothing. The person got silence, and
  this document claimed they had been told their earlier turn was still running.
  They had not; nothing was implemented behind that sentence.
- **A message that cannot reach the turn is held, never dropped.** If the turn
  is finishing, the injection is refused, or the container is running an image
  older than the steer endpoint, the dispatcher's result says `laneBusy` and the
  orchestrator holds the message and runs it as that conversation's next turn
  (`portal/lib/pending-turns.ts`). Whichever of the three paths a message takes
  — steered, held, or an ordinary run — the conversation is told which.
- **Two messages in the same second are ordered, not raced.** The portal takes a
  synchronous place in a per-lane queue (`portal/lib/lane-gate.ts`) and the
  dispatcher releases it as soon as the run is dispatched (`onDispatched`), not
  when the turn ends — so the next message still gets through to be steered.
  `open_session` claims that place the moment the session's channel exists, so a
  session's opening brief cannot lose the lane to a message said in the channel
  it is opening. That is not hypothetical: on 2026-12-08 it did, and the session
  ran its first turn without its own instructions.

Every request for one run must carry the same lane. A poll on the wrong lane
reaches an instance that never had the run and reads as "the container slept
mid-run".

### Cold starts, and why a 503 is not the ceiling

A lane that nobody has warmed does not start instantly, and for a while the
harness treated the delay as a refusal. The two failures look almost identical
and mean opposite things:

| What came back | What it means | What happens |
|---|---|---|
| `503 (There is no Container instance available at this time…)` | Cloudflare has no warm instance *yet*. Clears on its own. | Retried, up to about four minutes |
| `500 (Failed to start container: Maximum number of running container instances exceeded)` | `max_instances` is genuinely reached. | Fails immediately |

The 503's own body guesses at the second explanation — "likely because you have
reached your max concurrent instance count" — and on 2026-12-09 it was wrong
every time: the app allows 20 instances and 7 lanes were active. **The status
code is what distinguishes them**, so `isContainerWarmupRefusal`
(`harness/src/executor/remote.ts`) matches on it and not on the body's theory.

Why there is a gap at all: `scheduling_policy` is `default`, which keeps about
*one* pre-warmed spare. A Durable Object claiming that spare triggers a
replacement placement straight away, but the replacement is not usable until it
has pulled the image — and that pull is nearly all of the wait. From the
placement events (`GET
/accounts/{id}/containers/applications/{app}/deployments`) on 2026-12-09 UTC:

```
SchedulerPlaced 06:15:25  →  ImagePulled 06:17:36  →  VMStarted 06:17:40   (pull 2m11s)
SchedulerPlaced 06:20:16  →  ImagePulled 06:22:39  →  VMStarted 06:22:42   (pull 2m23s)
```

Pulls ranged from 1m46s to 2m27s; the VM itself boots in about three seconds.
Four dispatch failures that evening (06:15:41, 06:20:10, 06:20:11, 06:20:33)
all fell inside one of those gaps, and each one delivered nothing to the
conversation. A 30–60 second retry window would have recovered none of them,
which is why the budget is four minutes
(`CONTAINER_WARMUP_BUDGET_MS`): exponential backoff from 5s, capped at 20s per
step, with the number of attempts fixed by the schedule rather than by a clock.

Three things that are part of the behaviour and not incidental:

- **A retry cannot double-start a run.** The 503 comes from
  `getContainer(...).fetch()` in `containers/worker/src/index.ts`, which fails
  before the request reaches `containers/runner/server.mjs` at all — no run id,
  no workspace claim, nothing started. Every refusal that *might* have been
  accepted-then-reported fails through the ordinary path instead, immediately.
- **The wait is not silence.** Once it is clear the wait will pass ~15 seconds,
  the dispatcher posts one line into the conversation ("Warming up a
  container…") through the same broker a run's own `reply` goes through, with
  the destination supplied from the orchestrator's record. Once per dispatch,
  not once per attempt, and not at all for a run with no conversation. This is a
  second line after `CLOUD_TURN_ACK` (§ Telling the person a turn is working),
  which the portal posts before launching and which cannot know a cold start is
  coming.
- **Running out of the window still fails.** It fails through the existing
  refusal path, with the original 503 and how long it was retried for — so it
  reads as what it was, and nobody spends the four minutes again by hand.

**The real fix is a smaller image**, because the pull is the wait. What has been
done is in `containers/Dockerfile`: the harness is compiled in a build stage so
its TypeScript and test tooling never ship, the runtime install is `--prod`, and
npm's cache no longer travels (it was 203 MB of it). What has deliberately *not*
been done, because each needs a decision rather than a cleanup: Chromium (381
MB, and runs use it for screenshots), the Claude Code binary (409 MB, which is
the agent), `build-essential` (a repo's `pnpm install` can compile a native
module), and the ParadeDB base, whose Postgres a repo's manifest pins by digest.
Raising `CONTAINER_WARMUP_BUDGET_MS` is not an alternative to any of that.

### Lost runs: a container that disappears mid-turn

A cold start is a container that is not there *yet*. The other half of the same
problem is a container that was there and then was not.

An instance can go away at any point in a run — a `wrangler deploy` replacing
it, or Cloudflare reclaiming or relocating one. `scheduling_policy` is
`default` and nothing pins an instance, so this is expected platform behaviour
rather than a fault. What was our bug is how completely a turn used to be lost
when it happened. Seen live on 2026-12-08: a run was dispatched, the instance
holding it went away, the next poll got a 404, and the person who asked the
question got **no reply at all** — no answer, no transcript, no run record, and
afterwards no way to tell even how long the turn had run for.

Three things compounded into that, and each is addressed separately
(MAT-181):

| Cause | What now happens |
|---|---|
| The runner's run table is in memory, so a replacement instance genuinely never had the run — the 404 at `containers/runner/server.mjs` is honest | Unchanged, and deliberately so. Persisting runs inside a container whose disk dies with it buys nothing; the orchestrator is what keeps state |
| The orchestrator gave up on that 404 immediately | The turn is **dispatched once more**, and fails as before only if the retry is lost too |
| Transcripts were exported only at `done`, so a run killed at minute three left nothing | The poll keeps a **periodic snapshot** of the transcript, which is saved — and partly delivered — when a run is lost |

**Why retrying is safe, and why exactly once.** The turn's input never left the
orchestrator, so re-dispatching costs a cold start and nothing else. A run lost
twice, though, is no longer evidence of a replaced instance but of something
that will keep losing runs, and a loop against that burns model spend and a
person's time together. `MAX_LOST_RUN_REDISPATCHES` is 1.

This is a different failure from the warm-up 503 above and the two must not be
confused: the 503 happens *before* the run exists, so nothing can have been
started; a lost run was accepted and did real work before its instance went
away. Hence:

- **The retry is warned about its predecessor.** `LOST_RUN_PROMPT_PREFIX` goes
  ahead of the turn's own prompt, telling it an earlier attempt was lost and to
  read the task branch's log, check for an open pull request, and check the
  ticket before redoing anything. A lost attempt may have committed, pushed,
  opened a PR or posted a reply, none of which the retry can see. It is the
  same reasoning as "push before every turn ends" (§ A turn does not end until
  its work is on the remote), from the other end.
- **The conversation is told once**, through the broker, exactly as the warm-up
  notice is: the alternative is more silence on top of however long the lost
  attempt already ran. Nothing is posted for a run with no conversation.
- **The lane is claimed once.** `onDispatched` fires once per `launch`, not once
  per attempt — a re-dispatch is the same turn claiming the same lane, and a
  second firing would tell the lane gate a second message had arrived (MAT-177
  in reverse).

#### The partial record

`GET /run/{runId}?partial=1` asks a *running* container for the transcript as it
stands. The engine has been writing the conversation to the container's disk all
along, so this is the same file `exportSession` carries home at the end of a run,
read mid-run — no new plumbing, just a copy taken earlier.

Only on request, and only every `PARTIAL_TRANSCRIPT_INTERVAL_MS` (one minute).
A transcript is the whole conversation and the poll runs every five seconds, so
snapshotting on every poll would move the same megabytes twelve times a minute
to improve the recency of a record that is read only when a run dies. A minute
is the most work a lost run can take with it — and work the retry redoes anyway.
What the snapshot is actually for is the two things the retry cannot recover:

- **The partial answer.** The most recent assistant text in the snapshot
  (`lastAssistantText`) is delivered as the turn's `rawText`, framed as partial,
  when the turn finally fails. Something clearly labelled is better than the
  silence the ticket is about. A subagent's words and the agent's thinking don't
  count; neither was addressed to anyone.
- **The trail.** The snapshot is written into `~/.claude/projects` under the
  session's own id, exactly as a finished run's transcript is, so `introspect`,
  the portal's transcript view and the next turn's `--resume` all find it. A
  retry that succeeds writes its own longer transcript of the same conversation
  over it, which is correct: that one has the same history plus a turn that
  finished.

The same treatment applies to the other abnormal end — polls that neither
finish nor 404 until the run ceiling. That one is **not** re-dispatched: the
ceiling sits past the runtime's own, so reaching it means the executor stopped
answering rather than that the turn is slow, and a second attempt would burn it
again.

#### Why the container stopped

`GET /lane/stop-reason` answers it, and the Worker answers it *itself* rather
than proxying it into a container — the container is the thing that is gone when
anyone asks, and `getContainer(...).fetch()` would start a replacement just to
be asked why its predecessor died.

`CaddieRunner.onStop` logs the platform's reason and now also writes it to the
lane's Durable Object storage, which outlives the instance. Before that the
reason existed only in `wrangler tail`, so the cause of a lost run was
recoverable only by whoever happened to be tailing at that moment — on
2026-12-08, nobody. The orchestrator reads it on a loss and puts it in its own
log beside the 404. Best-effort throughout: a lane whose container has never
stopped, or a Worker from before this route, answers with nothing, and nothing
about handling a lost run depends on it.

### Redeploys: a container told to stop mid-turn

A lost run is an instance that vanished without a word. A **redeploy** is
different, because the platform does give a word: Cloudflare stops an instance
by sending `SIGTERM` to the container's main process and only sends `SIGKILL`
if it is still running **fifteen minutes** later ("The process has up to 15
minutes to exit after `SIGTERM`" — Cloudflare Containers, *Rollouts*). For
other planned stops the architecture page says only that "the time available
for cleanup depends on what triggered the stop", so nothing relies on the full
window.

Until this was handled, the runner (`node` as PID 1, with no handler, so the
kernel ignored the signal for it) carried on while the `claude` child caught it
and exited 143. The run came home as `claude session exited with code 143: no
output`: a generic agent failure, empty text, an "Inbound run failed" alert
rather than a message in the conversation, and the turn's uncommitted work gone
with the disk. Seen on 2026-12-09, 29 minutes into a coding session, during the
rollout that made `caddie-runner` version 10.

Now `SIGTERM` (and `SIGINT`) runs `installGracefulShutdown`
(`harness/src/executor/shutdown.ts`), installed by `containers/runner/server.mjs`:

1. **New runs are refused** with `503 runner is shutting down`. The dispatcher
   treats that exactly like the warm-up 503 (`isContainerWarmupRefusal`) and
   retries with backoff until the replacement instance is up. Nothing was
   started, so the retry is safe.
2. **`Runner.interrupt()` stops the engine** — `close({ interrupt: true })`,
   which signals it at once instead of letting it finish the turn — and the run
   finishes the way every run does, through `secureWorkTree`, but with a WIP
   commit titled `WIP: interrupted by a runner redeploy`. The same rules hold:
   staged from the repo's own files only, a fast-forward push to the session
   branch, never `--force`, never the default branch (work there goes to
   `wip/<lane>`).
3. **The run reports a named failure.** `AgentResult.interruption` says
   `reason: "runner-redeploy"`, whether the work was pushed (`wipPushed`),
   to which branch and commit, or why it couldn't be. `error` starts with
   `Run interrupted by a runner redeploy`, and the run ledger files it under
   the `interrupted` failure class instead of `agent`. `rawText` is what the
   person reads: it was a redeploy, not a crash; whether the work was saved and
   where; and that replying resumes the turn. On the ephemeral executor that
   text is delivered as the turn's reply, so the conversation hears it rather
   than a failure alert going to the default channel.
4. **The process stays up until that result is collected**, up to three
   minutes, then exits 0. The deadline on the whole sequence is twelve minutes,
   three short of the platform's `SIGKILL`.

An engine can see the signal a few milliseconds before the runner's handler
runs, so a turn whose engine died *of SIGTERM* waits briefly
(`SIGNAL_RACE_MS`) for the shutdown to be announced before it is called an
ordinary crash.

**The next message resumes it; there is no automatic retry.** The conversation
keeps the session id, the transcript and the branch, so a reply continues
exactly where the turn stopped. An automatic retry would be a second full turn
nobody asked for, launched into a platform that is busy replacing instances,
re-running a prompt that the person, now told what happened, may want to
change. A redeploy is a deliberate act, not a flake. Leaving the next step to
the person also keeps "one run per lane" simple: the interrupted run ends, the
lane frees, and nothing starts until a message arrives.

If the platform kills the instance before the result is collected, the run is
a lost run (above) after all and is re-dispatched once. The retry is pointed at
the branch this already pushed.

**What isn't covered.** A run executing one-shot, with no held session, has no
engine process the runner can stop. It is waited for, and is reported as
interrupted if the platform's signal ended it. `SIGKILL` and a hard host failure
remain lost runs.

## The coding sub-agent

The `coding` profile is what an ephemeral run normally is: `executor:
"ephemeral"`, every capability that needs the orchestrator removed,
`web-search` plus built-in tools, the `user` grant, and — the part that makes it
a different *agent* rather than a trimmed one — `systemPrompt: "CODING.md"`.

A profile's `systemPrompt` replaces `PERSONA.md` + `SYSTEM.md` with one file,
and suppresses the persona-shaped run context (shared preferences, the team
directory, per-member standing instructions). A container run working on a
repository is a sub-agent: it has no mail, no calendar and no roster, so being
told it is an executive assistant costs context and misdirects it. Mechanism
still travels — trust tier, run paths, job files, secret names.

The one skill it mounts, `cloud-coding-session`, is the procedure that makes the
session survive the disk: establish ground truth at the start of a turn, clone
at the workspace root (so the repo's own `CLAUDE.md` loads), push the branch
before the turn ends, and say so when a sleep forced a re-clone.

### Previews

A coding session can expose the app it is running at a private URL with the
`preview` capability (`expose_preview`, `list_previews`, `stop_preview`),
mounted on the `coding` profile. The runner — not the turn — owns the app's
process, the executor Worker serves it at `https://<id><PREVIEW_HOST_SUFFIX>/`
— a first-level name like `https://<id>-preview.example.com/`, with
`PREVIEW_HOST_SUFFIX = -preview.example.com` — behind Cloudflare Access, and a
request for a lane that isn't running gets an "asleep" page rather than a cold
start. First-level so the zone's Universal SSL certificate (`*.<zone>`) covers
it; the fixed `-preview` label suffix so the Worker route
(`*-preview.<zone>/*`) and the Access application (`*-preview.<zone>`) match
previews and no other host on the zone. DNS has no partial wildcards, so the
zone carries a proxied `*.<zone>` record, which makes any made-up name on the
zone resolve to Cloudflare and answer 522; hosts with their own records are
unaffected. Previews live only while the container
is awake. Preview traffic counts as activity toward `sleepAfter` only for
`PREVIEW_KEEP_AWAKE_MINUTES` (default 60) after the session's own last
activity, so a reviewer can use one for up to an hour after the last turn and
an abandoned tab can't hold a lane forever. The route, the Access setup and the lifecycle are in
[containers/README.md](../containers/README.md), "Preview URLs" (MAT-179). The
app gets none of the run's secrets except those the repo's dev-env manifest
lists under `secrets`, and never a harness-owned one
([DEV-ENV.md § Secrets](DEV-ENV.md#secrets)).

## Relay: how a cloud run answers a person

A cloud run cannot call `reply()` — the egress capabilities declare
`control-api` and placement refuses them (above). That does **not** mean an
inbound conversation can't be placed on `ephemeral`; it means the *orchestrator*
delivers the answer:

| | persistent | ephemeral |
|---|---|---|
| Delivery mode | `tool` — the agent calls `reply()` mid-run | `auto` — the run's final text *is* the reply |
| Who posts to the channel | the control API, during the run | the portal, when the run returns |
| Mid-turn steering | yes, live session | yes, over `POST /run/{runId}/steer` into the container's own session |
| Between turns | the process stays open | the process stays open too, while the instance is awake; each message is still its own run, resumed by session id from the exported transcript when it isn't |

`portal/lib/messaging.ts` forces `auto` for a conversation pinned to
`ephemeral`. That also makes the prompt correct, because `assembleInboundPrompt`
tells the agent which of the two regimes it is in — so a cloud run is told its
final text is the response rather than being handed a `reply` tool it hasn't
got.

The relay is still how a cloud *conversation* is answered. What the broker adds
(next section) is the ability for a run to speak **before it finishes** — an
interim "still going, found something odd" — and to reach the team at all.

## Brokered control: how a container reaches an API it cannot reach

`/api/control` — the endpoint behind `reply`, `email_team`, `egress`, `purge`
and `introspect` — is **unauthenticated**. Its entire security model is "you are
on this machine or on the tailnet", and its actions include `run`, `schedule`
and `purge`. So the obvious move, putting it on the internet behind a bearer
token, is the one thing this does not do: a leaked credential there is not
"someone can send a reply", it is arbitrary agent execution and content
deletion.

**The direction is inverted instead. The container never dials home.** The
orchestrator already holds the connection — it posts a run and polls it — so the
control channel rides inside that poll:

```
 container                                   orchestrator
 ─────────                                   ────────────
 agent calls `reply` (MCP tool)
   └─► POST 127.0.0.1:8081/control   ──┐
         { action, ...payload }        │  queued in the runner
                                       │
                                       │  GET /run/{id}?awaitControl=1  ◄── long poll
                                       │    → { status, pending: [...] }
                                       │
                                       │  authorized and executed against the
                                       │  LOCAL control API, per run
                                       │
                                       └─ POST /run/{id}/control-results
   ◄── the tool's call returns
```

The code is `harness/src/executor/control-broker.ts` (both halves — the queue
and the authorization), the queue's wiring in `harness/src/executor/runner.ts`,
the loopback listener in `containers/runner/server.mjs`, and the poll loop in
`harness/src/executor/remote.ts`.

### What may be brokered, and why so little

| Action | Brokered | Why |
|---|---|---|
| `reply` | yes | answers the conversation the run is handling; the destination is supplied by the orchestrator, not the caller |
| `react` | yes | marks that same conversation's newest message; strictly less than `reply`, same injected target |
| `email_team` | yes | reaches the team roster, which the portal resolves |
| `close_session` | yes | closes the coding session the run **is** — *which* session is supplied by the orchestrator from the run's own record, so a run can end itself and nobody else (MAT-182) |
| `post_update` | yes | posts a short mid-turn update top-level in the Slack Code channel of the session the run **is**; the channel is supplied from the run's own record, exactly as for `close_session`, and the portal refuses a channel with no turn running. The turn's final text is still its answer (docs/SLACK-CODE.md § Mid-turn updates) |
| `request_orchestrator_check` | yes | asks for one of a closed set of checks a container can't run (`headed-browser`, `deploy-verify`), or an approved `ops-task` it can't do (credentialled or local-state work that persists); the result is delivered to the session the run **is**, supplied from the run's own record. Validated against `harness/orchestrator-checks.json` here *and* at the control API; see § Orchestrator checks |
| `purge` | no | content deletion |
| `run`, `schedule`, `trigger` | no | arbitrary agent execution |
| `introspect` | no | one run reading another run's transcript, and no use case yet |

`BROKERED_ACTIONS` is the list. What the ones on it have in common is that the
agent cannot name what they act on — the conversation, the roster, the session
(and, for a check, the session its result is delivered to) — which is what makes them safe to expose to a container that may be running a
repository nobody has read.

Capabilities say which side they are on in their own declaration:
`reply.json`, `email-team.json`, `close-session.json`, `session-update.json` and
`orchestrator-check.json` require `brokered-control` and are therefore placeable on `ephemeral`; `egress`,
`email`, `purge` and `introspect` keep requiring `control-api` and stay refused
there. Moving a capability across means widening the allowlist to match, and
`control-broker.shipped.test.ts` fails if the two drift apart.

Note which side `close_session` landed on, because the other one looks
plausible. The orchestrator's `close_session` lives on `egress` and takes a
channel; proxying that (§ Proxied MCP servers, below) would have handed a
container a tool that archives any channel it can name, and `egress` is refused
at placement for exactly that reason. The brokered route is the one that fits
the shape of the thing: the *only* input from inside the container is the
closing report, and the session it closes is `BrokerScope.sessionChannel`,
derived on this machine from the run's own conversation.

### Three properties an authenticated public API would not have

1. **The control API stays loopback-only.** No new internet-reachable surface.
2. **Authorization is server-side and per-run.** The orchestrator knows the
   run's identity, conversation and trust tier, so it refuses anything outside
   that scope. With a public API the token *is* the authorization: anything the
   token can present, the token can do.
3. **The reply target never leaves the machine.** A local run gets
   `CADDIE_REPLY_TARGET`; a cloud run gets the placeholder `{"brokered":true}`,
   and the broker supplies the real destination when it executes the call —
   overwriting whatever came back from the container. A cloud run that cloned a
   hostile repository cannot be talked into answering someone new. The session
   a run may close is withheld the same way: `AgentInput.sessionChannel` is
   stripped before the run is dispatched and lives only in the broker's scope.
   The container is told only that it *is* a session
   (`CADDIE_SESSION_CHANNEL=brokered`), which is what `post_update` needs to
   list itself; a local run gets the real channel in that variable from the
   launcher.

### Costs, honestly

- **Latency.** A 5-second poll tick is too slow for a `reply`, so
  `?awaitControl=1` holds the request open for up to 25 seconds and answers the
  moment a call is queued or the run ends.
- **It is RPC, not fire-and-forget.** `email_team` returns which members it
  reached, so every call carries a `callId` and the answer travels back into
  the container. A call the run ends without an answer to is failed rather than
  left hanging. `request_orchestrator_check` is fire-and-forget *on top of* the
  RPC: the call's answer is only the acknowledgement and an id, and the result
  arrives later as a turn (§ Orchestrator checks).
- **The broker is not a loopback for everything.** It is a short allowlist of
  actions, and widening it is a decision about what a container may make this
  machine do.
- **It does not by itself make inbound cloud runs work.** That also needs
  session continuity to survive a container sleeping (MAT-155). Inbound runs
  stay on the orchestrator until both are real.

### Trying it

`cloud-broker` is the profile for it: the `cloud` smoke profile plus `reply`
and `email-team`, and nothing else. It is placeable *because* the broker exists
— the same profile would have been refused at placement before. See
`containers/README.md` § Smoke test.

## Orchestrator checks: what a container may ask this machine to do

A container can't drive a real **headed browser**, and can't **deploy
infrastructure** to verify it — no Docker daemon, no cloud credentials. MAT-179
ran into the second: the session wrote `verify-preview.mjs` and a five-step
runbook for a human, then stopped. Those are the same two things AGENTS.md
names as the only work that genuinely needs the orchestrator, so a session can
now ask the orchestrator to do them for it.

Checks leave nothing behind. PR #113 hit what they don't cover: it needed an R2
bucket created, a custom domain attached, a Worker secret set and the real
`caddie-runner` deployed — work that needs the install's credentials and is
*meant* to persist — and the session could only tell a person to do it by hand.
That is an **`ops-task`**: the same mechanism, carrying a free-form task, always
approved by a person who sees all of it, and done by a run told to stay within
what that person plausibly approved.

```
 container                         orchestrator (broker → control API → portal)
 ─────────                         ────────────
 request_orchestrator_check ──►  validated (orchestrator-check.ts), session
   { kind, repo, branch,          supplied from BrokerScope.sessionChannel,
     check, passCriteria,         recorded in orchestrator_checks
     failCriteria, command?,
     resources?, loggedInProfile?,
     why?, pr? }                  (why: required for ops-task)
   ◄── { id, status }  ── the container's call ends here; nothing waits

                                  needs approval? ──► approve/deny form in the
                                                      session's code channel
                                  approved / needs none ──► a persistent run of
                                      the install's agent, `orchestrator-check`
                                      (or, for ops-task, `orchestrator-ops`)
                                      profile and the `orchestrator-check`
                                      skill; its final text is the result
                                  denied ──► the denial is the result
                                  result ──► handleInboundMessage on the session's
                                      own conversation = its next turn
```

**Fire-and-forget.** The brokered call answers with an id as soon as the request
is recorded. Everything after is on the orchestrator's clock; the session is
told not to wait, and finishes its turn.

**The orchestrator supplies the destination.** Exactly as for `close_session`:
the tool sends no channel, `ALLOWED_FIELDS` would drop one, and the broker sets
`slackChannel` from `BrokerScope.sessionChannel`. A run that isn't a
code-channel session is refused, because the result would have nowhere to land.

**Delivered the way a message in the channel is.** The result is a
`handleInboundMessage` on the session's conversation, the same delivery a PR
review or a CI failure takes (`portal/lib/github-handler.ts`). So it steers a
turn in flight, runs as the next turn on an idle lane, resumes the transcript
on a container that slept, and is held and run next when the lane can't take it
(MAT-177). **It is never dropped:** every state is a row in `orchestrator_checks`,
and the scheduler's tick sweeps it — a finished result not yet delivered is
delivered, and a check left `running` by a process that no longer exists is
finished as interrupted (teardown unknown) and *that* is delivered. At-least-once
across a restart: a duplicate turn is the cost, a dropped one is the bug.

**A closed set of kinds.** `CHECK_KINDS` in
`harness/src/executor/orchestrator-check.ts` is `headed-browser`,
`deploy-verify` and `ops-task`; anything else is refused with the list. Only
`ops-task` may leave anything running, and it is always approved. A new kind is
a code change, not a config edit. Every request must carry the branch, what to
check (for an ops-task, what to do), and explicit pass and fail criteria; text
fields are capped, and the branch must be a plain name.

### The guardrails

| | `headed-browser` | `deploy-verify` | `ops-task` |
|---|---|---|---|
| Repos | any | the `deploy-verify` allowlist in `harness/orchestrator-checks.json` (reviewable config, case-insensitive) | the `ops-task` allowlist there, separate from deploy-verify's, **and** the repo the session was opened on (`conversations.repo`, read by the portal from the channel the broker supplied — `repo` itself is container-written text). Not its other `session_refs`: a `marker` ref is learned from any PR carrying the session's marker, which the container can open. A `pr` URL must be on that same repo. The form shows the opened-on repo from the record |
| What it may create | nothing | only the resources it lists in `resources`, each matching a preview/test pattern (`*-preview-test`; `*` is `[a-z0-9-]+`) and never containing a production word (`prod`, `production`, `live`, `main`, `master`) | what the approver plausibly approved — the resources it names, production included. Not checkable by shape, so the approval and the run's judgment are the guardrail |
| Must also carry | — | `resources` | `why`; optionally `pr`, `resources`, `command` (the exact commands) |
| Human approval | only for `loggedInProfile`, or a `command` (branch code on this machine) | always | always, with every field of the request on the form, never truncated |
| Browser | `browser-clean` — a headed Playwright with an in-memory profile — unless `loggedInProfile` was asked for and approved | none | none |
| Teardown | — | part of the check; the result must say `Teardown: done`, and if it doesn't the session *and* the channel are warned with the resource names | none — it persists on purpose. The result lists what it `Left in place` and what it `Refused` |

The check runs on one of two **profiles**, `orchestrator-check` and
`orchestrator-check-logged-in`: persistent, and stripped to a browser and the
shell — no mail, no `egress`, no `reply`, no `purge`, no Linear. An ops-task
runs on a third, `orchestrator-ops`, stripped to the shell alone: the shell is
where the machine's credentials are (`wrangler`, `gh`), which is the point, and
nothing else is mounted. The run is driven by text a container wrote, so what
it can reach is narrowed by the profile rather than by asking it nicely; the
prompt also fences the request as data. `control-broker.shipped.test.ts`
asserts the check profiles mount exactly one browser and nothing else, and the
ops profile nothing at all.

**The ops-task judgment.** The approval covers what a reasonable person reading
the form approved, not the widest reading of the text. The skill's `ops-task`
section has the run plan each step against the request, do only steps that are
named or plainly implied, tied to the repo (and PR), touch only named resources
and serve the stated `why`; and never reveal a secret's value, delete what
wasn't named, act on another repo, contact anyone, change the install itself,
or widen access. What it refuses it does not do, and says so in the result. An
interrupted ops-task is reported with its state unknown, since it may have been
partly done. `browser-clean` declares the `headed-display`
requirement, so no profile can mount it on a container.

**Approval** is a Block Kit form posted into the session's own code channel —
the place the person following the session is already watching. Only a click
that resolves to a team member counts (a guest's click is answered and leaves
the form open), only on the message the check posted, and only the first:
Postgres settles the decision atomically. The approver's identity is the
identity the check runs as.

### Changing it

| What | Where |
|---|---|
| The repos deploy-verify and ops-task may run for, the resource-name patterns | `harness/orchestrator-checks.json` |
| The kinds, the fields, the validation | `harness/src/executor/orchestrator-check.ts` (shared by the broker and the portal) |
| Approval, the run, delivery, the sweep | `portal/lib/orchestrator-checks.ts` |
| What the check or ops-task run does | `harness/skills/core/orchestrator-check/SKILL.md` and the three profiles in `agent.json` |
| What sessions are told | `harness/agent/CODING.md` § Checks and tasks only the orchestrator can run |

`control-broker.shipped.test.ts` fails if the tool's kinds and fields drift from
the code, if the config names a kind the code doesn't have, or if a check
or ops profile gains a capability.

## Proxied MCP servers: how a container uses a credential it never gets

The broker above carries two *actions*. This carries two *capabilities' worth of
tools*, and it is how a coding session updates its own ticket while it works
rather than afterwards, through the orchestrator, from what it reported.

A cloud run could previously act on the world in exactly two ways: a credential
the export policy let travel (`GH_TOKEN`, so `git` and `gh` work directly), and
the two brokered actions. Everything else — Linear, Notion, the calendar, Gmail
— is stripped from the cloud profiles by `removeCapabilities`, and
`checkPlacement` refuses the run outright if one is added back, because the
capability's token is host-only. Fine for a short job; wrong for a long one. A
session knows things mid-turn — it hit a blocker, it changed approach, it opened
the PR — that nobody sees until the turn ends, up to the 30-minute ceiling.

**The credentials still don't travel. The servers do.** The container mounts one
stub MCP server (`harness/tools/mcp-proxy-mcp.mjs`, the `mcp-proxy` capability).
It implements nothing: `tools/list` and `tools/call` ride the same poll the
broker rides, and the orchestrator executes each one against its *own* mounted
servers, with the install's own credentials, and sends the result back.

```
 container                                   orchestrator
 ─────────                                   ────────────
 agent calls mcp__mcp-proxy__linear__create_issue
   └─► POST 127.0.0.1:8081/control   ──┐
         { action: "mcp_call_tool",    │  queued in the runner
           tool, arguments }           │
                                       │  GET /run/{id}?awaitControl=1  ◄── long poll
                                       │
                                       │  resolved against harness/capabilities/
                                       │  HERE, spawned HERE, executed HERE
                                       │
                                       └─ POST /run/{id}/control-results
   ◄── the tool's call returns, verbatim
```

So a cloud run gets the real Linear tools, backed by a token that never leaves
the machine — and with no new code per tool. The code is
`harness/src/executor/mcp-proxy.ts` (both halves, for the same reason the broker
keeps both in one file: the grant and the thing it gates must not drift into
different files).

Exporting the Linear token instead was considered and rejected: Linear's OAuth
scopes are coarse — read/write per resource type, no per-issue scoping — so
there is no narrow token to mint. Adding bespoke `linear_*` verbs to
`/api/control` was the earlier plan, and was dropped for this.

### The declaration, and the default

A generic proxy is precisely the blanket widening the broker deliberately
refused: it would put `purge`, `schedule`, Gmail and the calendar within reach
of a container running freshly cloned repository code. So **which servers are
proxied is a per-profile declaration, and it defaults to none.**

```json
"coding": {
  "systemPrompt": "CODING.md",
  "executor": "ephemeral",
  "proxyCapabilities": ["linear"]
}
```

The mechanism is generic; the grant is not. It sits in `agent.json` beside the
profile's other choices, where it is reviewable in a diff — and because the unit
of decision is the *capability*, it is a stronger statement than an allowlist of
verbs in a file nobody reads: it is the same vocabulary the profiles already
speak.

**One profile ships with one: `coding` proxies `linear`, and nothing else does**
(MAT-176). That is what lets a coding session move its own ticket to In Progress
when it starts executing and to In Review once the PR is up — the behaviour this
feature was built for — and `CODING.md` carries the guidance. Gmail, the calendar
and Notion are deliberately not on that list.

Default deny is still the load-bearing property everywhere else, and it holds in
four independent places rather than one:

| Where | What it does |
|---|---|
| `resolveProxyCapabilities()` | answers `[]` for a profile that says nothing, and for a run with no profile. Profile-level only — there is deliberately no agent-level `proxyCapabilities` for a profile to inherit and forget |
| the launcher | mounts the `mcp-proxy` capability *only* when that list is non-empty, so a run that proxies nothing is handed no proxy tool at all |
| `checkPlacement()` | refuses a declaration it cannot honour, with a reason |
| `executeProxyCall()` | refuses every call when the orchestrator granted this run nothing, whatever the container asks for |

`permissions.json` is the fifth gate for the usual reason: `mcp-proxy` is
granted on `team` trust and denied to a guest, like any other capability.

`mcp-proxy.shipped.test.ts` asserts all of this against the real `agent.json`,
the real capability declarations, the real `permissions.json` and the real stub
script — so a declaration added to the wrong profile, or a refactor that mounts
the stub unconditionally, fails a test rather than shipping.

### What may never be proxied, declaration or not

| Capability | Proxyable | Why |
|---|---|---|
| `linear`, `notion`, `google-calendar`, `google-gmail` | yes, if declared | third-party MCP servers whose credential is host-only; this is what the feature is for |
| `reply`, `email-team` | **no** | they post to the control API, which has its own channel and its own deliberately short allowlist (`BROKERED_ACTIONS`) |
| `egress`, `purge`, `introspect` | **no** | the same, and these are content deletion, arbitrary agent execution, and reading other runs' transcripts |
| `chrome`, `browser` | **no** | flag-only or host-bound: nothing to forward |
| `mcp-proxy` | **no** | the proxy cannot proxy itself |

The control-API refusals are the important row. Those capabilities already have
a brokered route with a two-action allowlist; a second, wider route to the same
API would make that allowlist decorative. So they are refused at placement even
when a profile names them on purpose.

### A declaration that can't be honoured refuses the run

Placement refuses, by name and with a reason, a `proxyCapabilities` entry that
is any of: a capability with no declaration file (a typo), one with no MCP
server, one on the list above, one the profile also mounts directly, or any
declaration at all on a `persistent` run — which already has the servers and
would be talking to itself.

This is the same argument as the rest of placement, applied to a grant rather
than a requirement. **Silent absence is its own bug.** A capability that failed
to mount is otherwise indistinguishable from one that was never configured, and
the person who added the declaration has no way to tell which happened.

### Costs, honestly

- **`tools/list` has to answer at container start**, because the tool surface is
  part of the prompt. The stub fires the request at startup rather than lazily,
  so the round trip is paid while the agent process is still coming up. It
  isn't free: Linear alone is roughly 75 tools of prompt, and a profile that
  declares it pays for that on every turn.
- **Every call is a round trip over the poll.** Small — `?awaitControl=1` means
  a queued call is collected in milliseconds rather than on the next 5-second
  tick — but not nothing, and it is per call rather than per turn.
- **It inherits whatever it proxies.** `linear` is a hosted server dialed over
  HTTP (MAT-171), so a cloud run can lose Linear exactly the way the
  orchestrator can. That failure is made *visible* rather than papered over: a
  server that won't start within 30 seconds, or a capability whose credential
  is unset here, becomes a single tool in the list named
  `<capability>__unavailable` whose description is the error. The agent sees
  that Linear is missing and why, instead of quietly having no Linear tools.
  Calling it re-reports the failure, and a failed connect is retried on the next
  `tools/list` rather than cached for the life of the run.
- **One stub fronts every proxied server**, so tool names carry the capability:
  `mcp__mcp-proxy__linear__create_issue`, not `mcp__linear__create_issue`. One
  server means one round trip at startup instead of one per capability; the cost
  is that a proxied tool's fully qualified name differs from the same tool's
  name on the orchestrator.
- **The servers run here.** A proxied capability is a real subprocess on the
  orchestrator for the life of the cloud run, started lazily on first use and
  closed when the run ends. A profile that proxies nothing starts nothing.
- **`disallowedTools` is enforced on this side**, not in the container: the
  proxy is the only place that knows the real tool names, so a tool the
  orchestrator never lists also cannot be called by a container that guesses it.

### Adding another one

Adding a name is the decision this feature exists to make explicit, so it goes
in a diff someone reads: `proxyCapabilities` on a profile that is already
`ephemeral`, on an install where that capability is configured, together with
the `mcp-proxy.shipped.test.ts` assertion that says which profiles proxy what.
Then watch the orchestrator's log: the launcher logs what a run may proxy, the
dispatcher logs the grant, and `[McpProxy]` logs anything that failed.

## Opening a session from a channel

A coding session begins as **its own conversation**, pinned at birth. The
`open_session` control action (`portal/lib/sessions.ts`, rules in
`portal/lib/session-entry.ts`, agent-facing tool on `egress`) posts a seed
message into a Slack channel or DM, registers that thread as a conversation on
the session's profile *before anyone replies*, and kicks the first turn off in
the background.

So: **one Slack thread = one conversation = one container lane = one branch.**

By default that place is a **Slack Code channel of the session's own**, whether or
not the work has a ticket; a thread next to the asking conversation is what a
caller gets by passing `codeChannel: false`, and what the session falls back to
when Slack refuses to create a channel ([SLACK-CODE.md](SLACK-CODE.md)). The
properties below hold identically either way — the channel is the conversation
where there is one, the thread where there isn't.

Three things fall out of it:

- **Nothing is ever migrated.** A live thread does not switch executor at turn
  three, which would change its capability set under the person using it, drop
  its live session and change how replies are delivered — all mid-conversation.
  Pinned at birth, refused on a later mismatch.
- **The profile must be declared.** The launcher only warns about an unknown
  profile and runs the base configuration, which is right for a scheduled job.
  Here it would be wrong: the registration decides what *every later turn* in
  that thread runs as, so an undeclared name is refused outright.
- **The opener does not wait.** A coding turn can run for many minutes, and the
  caller is usually an agent run answering someone in a different thread. The
  seed post is the acknowledgement; the turn's result is relayed into the thread
  when it lands.

Who may open one is settled by the capability grid, not a check in the action:
the tool is on `egress`, which `harness/permissions.json` grants to `team` and
denies to `guest` at every grant, so a guest run has no tool that reaches it.

**Where to open it matters.** This install's Slack app subscribes to
`app_mention`, `message.im` and `message.mpim`
(`portal/slack-app-manifest.yml`), so in a channel every turn needs an
@mention, while in a 1:1 DM every message already arrives. A channel session is
legitimate — the seed post simply says which kind of thread the person is in.

### Telling the person a turn is working

A cloud turn is slow in a way nobody can see: a cold container starts, clones
and reads before anything happens, and under relay nothing reaches the thread
until the turn is finished. So an ephemeral conversation posts a short
acknowledgement before launching (`CLOUD_TURN_ACK` in
`portal/lib/messaging.ts`). It is delivery furniture, not an assistant turn, and
is not recorded in the conversation — otherwise "On it." would be fed back into
every later prompt as something the session said. A caller that has already said
so passes `quiet: true`; opening a session does, because the seed post is the
acknowledgement.

## Stickiness

`conversations.executor` records the executor a conversation's first run
actually landed on, and every later turn is pinned to it — written from the
run's result, so it is fact rather than intent and a run refused placement never
pins anything. Both entry points honour it: `portal/lib/portal-run.ts` (the
console) and `portal/lib/messaging.ts` (every inbound channel).

Before the first run there is no pin, so the inbound path falls back to the
*profile's* declared executor (`profileExecutor()` in `portal/lib/harness.ts`)
when it decides how to deliver. Without that, the first turn of a thread opened
on a cloud profile would be treated as a persistent run: delivery would wait for
a `reply()` the run cannot make, and the sender would get silence and then a
nudge. The pin still wins wherever it exists, because it is fact.

Pinning rather than re-deciding is deliberate. The transcript `--resume` needs
is on one machine, the lane's filesystem state is on one instance, and a thread
that changed executor mid-conversation would change its capability set under the
person using it. A profile whose `executor` changes therefore does not move live
conversations; it affects the next new one.

The live-session reuse key (`portal/lib/live-sessions.ts`) includes the executor
for the same reason it includes the trust tier: it decides what a run can reach,
so a session opened on one is not a session another message may continue.

## What an ephemeral executor still needs

The mechanism is implemented — image, runner, dispatcher, secret provisioning,
transcript transfer, lanes (`containers/`, `harness/src/executor/`). What is
still open:

- **An eval through the remote path**, in `evals/` and `harness-test.yml`, or
  the seam rots.
- **`docs/SETUP.md` is macOS/Homebrew-only throughout**, which is fine for the
  orchestrator. The container image carries its own Debian equivalents, plus
  the services a repo's tests need ([DEV-ENV.md](DEV-ENV.md)).
- **Inbound conversations on `ephemeral`.** `reply` and `email_team` are
  brokered now (above), so the capability side is done; what is still missing is
  session continuity across a container sleep (MAT-155). Until that is real,
  inbound runs stay on the orchestrator.
- **Starting a cloud conversation from a channel.** Inbound threads are created
  on the default profile by design ("profiles are an explicit choice, never
  inferred from message text"), so today only the portal console can open a
  conversation that pins to `ephemeral`.
- **The broker has not carried a real `reply` yet.** The loop is tested on both
  sides and end to end against a fake control API; what it has not done is send
  a message a person received, which is what the `cloud-broker` profile is for.
- **No profile proxies an MCP server yet**, which is the default and not an
  omission — but it also means the proxy has not yet carried a real
  `tools/call` against a real hosted server. The seam is tested on both sides
  and end to end against a fake MCP client; what it has not done is file a
  Linear comment from a container.
- **Three open questions on the proxy, for a decision rather than a default**
  (MAT-170): whether a proxied call is *attributed to the run*, so a Linear
  comment from a session reads as the session rather than a stray orchestrator
  action; whether writes are scoped further — a session may comment only on
  *its own* ticket, taken from the conversation record rather than named by the
  container, which is the `reply` property applied to tickets and the thing
  that would make a hostile repo unable to edit the board; and whether
  `tools/list` is filtered per profile at a finer grain than whole servers.
