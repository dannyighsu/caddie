## Migrations: hard cutover

This is a personal app with a few independent installs. They share only the
repo and nothing pulls automatically, so each one upgrades on its own schedule
and there are no uptime or backward-compatibility requirements. When you rename
or move persisted state (Redis keys, env vars, file layouts, database schema),
stop the server, migrate once on each install, and restart. Don't carry
dual-read/dual-write paths, fallbacks to old names, or compatibility shims. The
old names go away completely.

An install runs exactly one agent, defined in `harness/agent/`; variation
between runs is a profile in its `agent.json`, never a second agent. Don't
reintroduce an agent id.

An install is **one agent, but not necessarily one machine.** A run is placed on
an executor class — `persistent`, the orchestrator machine that owns the
workspace, or `ephemeral`, a stateless container — named per run by
`AgentProfile.executor` and defaulting to `persistent`. Capabilities declare
what they need from their host in `requirements`, and the launcher refuses to
place a run on an executor that lacks it rather than mounting a capability that
degrades silently. Headed-browser work stays on `persistent` permanently; that
is a decision, not a migration waypoint. See [docs/EXECUTORS.md](docs/EXECUTORS.md).

A **conversation** has at most one agent process. A message arriving while it
works steers the turn in flight; a message arriving between turns is the next
turn of the same Claude conversation. One message no longer means one run, and
two messages for one conversation never run the agent twice at once. What may
reuse a session — same trust tier, profile, delivery mode and executor — is a
security boundary, not an optimization. See
[docs/SESSIONS.md](docs/SESSIONS.md).

That holds on both executors, by different means. On `persistent` the
orchestrator holds the process, between turns as well as during one. On
`ephemeral` the process is held inside the container, where it has to run: for
the length of a run, so a message arriving mid-turn is injected into it, and
between turns too for as long as that instance stays awake. Across instances — a
container that slept, a turn placed on a fresh one — continuity is the exported
transcript and `--resume`, which is the floor and not an alternative. Either way
a mid-turn message steers; it never starts a second run. **A lane still runs one run at a time**, because two runs in one clone
corrupt each other, and nothing about steering relaxes that: a steer adds a
message to the run that already owns the clone. A message that genuinely cannot
reach the turn in flight is held and runs as that conversation's next turn.
Dropping it is not an option — doing exactly that, silently, was MAT-177.

A coding session **begins** as its own conversation rather than an existing
thread being switched onto another executor: `open_session` posts a seed message,
registers that conversation on the session's profile *and claims its container
lane* before anyone replies, and only then runs the first turn — so one session
is one conversation is one container lane is one branch. The lane claim is what
makes the registration sufficient: without it a message said in the new channel
could reach the container first and the session's own opening brief lost the
race (MAT-177). Pinned at birth, never migrated. **A session gets its own Slack
Code channel by default** (no @mention needed, session status shown,
the session closes it itself when its work is done, and `close_session` is the
orchestrator's override for one that didn't), titled after its ticket when it
has one and after the task when it doesn't; `codeChannel: false` is how a caller
asks for a thread instead. A channel Slack refuses still opens the session, in a
thread, saying why. See [docs/SLACK-CODE.md](docs/SLACK-CODE.md).

Coding work that **makes actual changes** to a repo belongs in such a session
rather than in an orchestrator turn. Only two kinds of work genuinely need the
orchestrator — a **headed browser**, and **credentialling or local state that
only exists on that machine** — and reading a repo to answer a question is not
change-making and stays inline (`repo-mount`). The agent-facing side of this is
capability 13 in `harness/agent/SYSTEM.md` and the `self-modification` skill. A cloud
session that needs one of those two for a **check** asks the orchestrator with
`request_orchestrator_check`, fire-and-forget, and gets the result as a later
turn — see [docs/EXECUTORS.md](docs/EXECUTORS.md) § Orchestrator checks.

A conversation is also **pinned** to the executor its first run landed on, and
to one container lane when that is `ephemeral`: its turns reach the same
instance, and two conversations never share a workspace. A cloud conversation
has no held-open process, so each message is its own run resumed by session id,
and the orchestrator relays the answer rather than the run calling `reply()`.
Both in [docs/EXECUTORS.md](docs/EXECUTORS.md).

The agent's workspace lives outside the repo at `~/.caddie/` (override with
`WORKSPACE_DIR`; resolved by `workspaceDir()` in `harness/src/workspace.ts`).
It's the agent's data, not app code. Don't reintroduce repo-relative workspace
paths.

Its system prompt is `harness/agent/PERSONA.md` followed by
`harness/agent/SYSTEM.md` — unless a profile sets `systemPrompt`, which replaces
both with one file in the agent directory and withholds the persona-shaped run
context (shared preferences, team directory, per-member standing instructions).
That exists for runs that are **not** the install's agent: a cloud coding run is
a sub-agent working on a repo in a container, and telling it that it is
someone's assistant is both wasted context and the wrong instructions. The
shipped case is the `coding` profile with `harness/agent/CODING.md`. `SYSTEM.md` is committed and shared by every
install, so it names no person, place or household; who the agent is and whom
it serves goes in `PERSONA.md`, which is untracked. The same split holds for
skills: `harness/skills/core/` is shared and names nobody, and the agent's own
skills in `harness/agent/.claude/skills/` are untracked. The seeds in
`harness/agent/config/` are generic templates. Setting up an install is
[docs/SETUP.md](docs/SETUP.md).

## Setting up an install

Run `make setup`, then act on `make doctor`: fix every `TODO` line yourself (the
fix is on the line), and hand each `PERSON` line to the person with the exact
step it names: the command, or the console page and setting. Re-run `make
doctor` until it exits 0. Never ask the person for a value the vault has;
`make vault-pull` puts it where it belongs. The details are
[docs/SETUP.md](docs/SETUP.md).

Setup stays this simple only while every secret is routable. When you add one:

- a portal env var is documented in `portal/.env.example`, since `make
  vault-push` skips undocumented ones;
- a secret kept in `app_settings` goes into `SETTINGS` in `portal/lib/vault.ts`;
- an install-specific file goes into `FILES` there, and a value that describes
  the machine rather than the install into `PER_MACHINE`;
- anything an install requires gets a line in `scripts/doctor.sh`.

## Reporting the harness's own defects

When an agent hits something that looks like a defect in its own machinery — a
tool that fails like a bug, a capability that isn't mounted, a run that went
wrong for a reason no instruction explains — it does **not** write a file in its
workspace. There is no `tickets/` directory and no `ticketing` skill any more;
the `self-modification` skill took its place.
Two routes, and the agent picks by whether the fix is in this repo:

| Situation | What the agent does |
|---|---|
| The fix is in its own code (prompt, skill, harness, portal) | Briefs a coding session on this repo, which opens the pull request — `harness/skills/core/self-modification/SKILL.md`. Reading the repo to work out *what* to brief stays inline, with `repo-mount` |
| It isn't the agent's to fix, or needs a decision first | Raises it with the team in the reply or by `email_team`, and files it in the team's own tracker if the install has one |

Either way the report has to carry the `sessionId` and the error text, because
traces are evicted after about a week.

### Why the local tickets went away

A ticket in the workspace was invisible to everyone who wasn't reading that
install's disk, had no status and no owner, and — the reason it was dropped —
"create a ticket" is what a team member says when they mean *an issue in our
tracker*. The generic phrase captured the harness-defect skill, so a request
that should have gone to the team's issue tracker silently became a markdown
file nobody would see. A PR is the better artifact anyway: it is reviewable,
revertable, and already the proposal.

### Changing how this works

| What | Where |
|---|---|
| What the agent is told to do with a defect | the Self-diagnosis capability in `harness/agent/SYSTEM.md` |
| When a change to the agent's own code becomes a PR, and when it asks first | `harness/skills/core/self-modification/SKILL.md` |
| What "create a ticket" from a team member means | the Task tracking capability in `harness/agent/SYSTEM.md` |
| What a PR against this repo must meet, and what the agent must not change — the read route too | `harness/skills/core/repo-mount/SKILL.md` |

Behavior changes belong in the **skill**, not the persona — the persona only
points at it. Keep the two in sync when you rename or move anything.

### Conventions worth preserving

- **Never a substitute for answering the person.** A report, a PR and a reply
  are not interchangeable; the reply always ships.
- **Team turns only.** A guest's run never produces a defect report or a PR.
  Reference a `sessionId` rather than quoting private content, so guest-supplied
  text never reaches the repo.
- **A repeat of a known problem joins the existing report** — a comment on the
  issue or the open PR — rather than starting a second one. The occurrence count
  is the signal for how live a bug is, and near-duplicates destroy it.
- **`tickets/` stays in the exclusion lists.** `portal/lib/rag-files.ts` and
  `harness/tools/artifacts-publish.mjs` still exclude and protect the path.
  Installs that ran the old behavior have real files there; keep them out of RAG
  and out of published artifacts rather than re-exposing them.

A defect report is a report about the system, not a to-do list. Standing
preferences go in `config/`, skill changes go through `manage-skills`, and
one-off steering for a recurring job goes in `state/<job>.md`.

## Evals

`evals/` replays real situations through real agent runs with every side effect
faked. See `evals/README.md`.

```bash
pnpm eval email-inbound            # the agent on inbound external email
```

Run the relevant suite after changing the system prompt or persona, a skill, standing instruction
or the inbound prompt path (`portal/lib/inbound-prompt.ts`, shared with the
eval driver). Cases run on Sonnet by default. That bar is deliberately tighter
than production's Opus, so don't "fix" a failing case by switching models. When
a behavior is corrected, add the case that would have caught it.
