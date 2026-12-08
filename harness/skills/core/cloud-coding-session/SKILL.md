---
name: cloud-coding-session
description: Set up and resume work on a repository inside an ephemeral container — clone it at the workspace root, create or recover the task branch, push before every turn ends, and recover after the container has slept. Use at the start of every turn of a cloud coding session, and before reporting a turn finished.
---

## Cloud coding session

The container you are in keeps your conversation but not your disk. This skill
is the two procedures that follow from that: **start a turn by establishing
ground truth**, and **end a turn by making the work survive**.

Run the start procedure at the beginning of *every* turn, including the first.
It is three commands and it is the only way to tell "my files are here" from "I
remember my files being here".

## Start of turn

```bash
cd "$CADDIE_WORKSPACE"
ls -A                     # empty? the container slept, or this is turn one
git -C . status 2>/dev/null || true
```

**If the workspace has the repo**, you are on the same instance as last turn.
Confirm where you actually are before trusting anything you remember:

```bash
git status --short --branch
git log --oneline -3
```

**If the workspace is empty**, clone the repo *at the workspace root* — not into
a subdirectory. Claude Code discovers `CLAUDE.md` / `AGENTS.md` from the working
directory, so a repo one level down means the project's own conventions never
load:

```bash
cd "$CADDIE_WORKSPACE"
gh repo clone <owner>/<repo> .          # the dot matters
git checkout <task-branch> 2>/dev/null || git checkout -b <task-branch>
```

**Then keep your own home out of the checkout.** The workspace root is also
where your `config/`, `.claude/`, `runs/`, `mounts/` and the rest are seeded, so
a fresh clone there sees all of it as untracked files of the repo's. Write them
into `.git/info/exclude` — never a `.gitignore`, which would be a change to
someone else's codebase and would show up in your diff:

```bash
cat >> .git/info/exclude <<'EOF'
/.claude/
/.rag/
/.playwright-mcp/
/.env*
/config/
/conversations/
/jobs/
/state/
/mounts/
/runs/
/tickets/
/outreach/
EOF
git status --short          # should now show only your own work
```

Do this on the turn that clones. Later turns get the same block from the runner,
which writes it before the turn starts.

Then bring up the repo's dev environment before you start reading code, since
you'll want the tests (next section).

## The dev environment

There is no Docker here — no socket, so `docker compose up`, `make db` and
anything else that starts a container will fail. The image carries the services
instead, and `dev-env` starts the ones the repo declares in
`.caddie/dev-env.json`:

```bash
test -f .caddie/dev-env.json && dev-env up
```

On a fresh container that takes several minutes — matilda's is about seven,
most of it seeding the test database — so run it in the background and read
code while it works. Later calls on the same container take seconds.

`up` starts the services (Postgres, Redis, object storage), writes the repo's
test variables where every later Bash command picks them up, and runs the repo's
setup — install, browsers, the seeded test database — once per container. It is
idempotent: run it again on any turn where `dev-env status` says something is
down. Run `dev-env setup` to redo the setup after you change a migration or a
seed. `dev-env env` shows the variables your commands now see.

**With a dev environment, run the suite CI runs before you open or update a
pull request** — the repo's own instructions say which. The manifest sets the
repo's "require" variables, so a suite whose service is missing fails instead
of skipping; a run that reports green with suites skipped has verified less
than it says. If `dev-env up` itself fails, that is the thing to report: the
command, its last lines, and that you could not run the database-backed tests.
Don't route around it by testing against something else.

**Without one**, install what the repo needs yourself (`pnpm install`, `npm ci`,
`uv sync` — whatever it uses), and say in the pull request which tests could not
run here and why.

**If you recovered from a sleep, say so in your reply** — one line at the top:
the container restarted, you re-cloned, and what state the branch is in. Don't
bury it, and don't pretend continuity you don't have.

## Which branch is `<task-branch>`

**Your run context tells you.** A `Session branch:` line in the run context is
the conversation's own record of this session's branch, and it is authoritative
— more so than your memory of naming it, which is exactly what a sleep
destroys. When that line is present, that name is `<task-branch>`: check it out,
and do not invent a variation on it because the name looks unfamiliar. An
unfamiliar name is the normal case on a resumed turn.

```bash
git fetch -q origin <task-branch> && git checkout <task-branch>
```

There is no `Session branch:` line on a session's **first** turn, because no
branch exists yet. Then it is yours to name: one branch per session, named for
the task, `<something-short-and-kebab>`, created once and reused for every turn.
Put it in your first reply so the person can find it.

You do not have to report the name back for the record to be kept — the runner
reads it off the work tree at the end of every turn and the orchestrator stores
it. Which also means the record follows what you actually *do*: if you switch
branches mid-session, the next turn is pointed at the new one.

## End of turn

**Before you write your final message**, make the work survive:

```bash
git add -A
git commit -m "<what changed>"   # WIP is fine; existing beats tidy
git push -u origin <task-branch>
```

**This push is expected to work.** Pushing your own clone is allowed — the only
repo a push is refused for is the live caddie checkout the harness itself runs
from, which is never the one in your workspace. If a push *is* refused, read the
message: it names the repo it thinks you are pushing. Report that rather than
retrying it in a loop, and never reach for `--force`.

Then report: the branch, what you changed, what you ran, what's left.

A turn that ends without a push has thrown its work away, and the next turn will
not know. If there is genuinely nothing to commit, say that rather than
skipping the check.

**There is a backstop, and reaching it is the exception.** If a turn ends with
an uncommitted or unpushed tree, the runner commits and pushes it for you and
appends a line to your answer saying it had to — so the work survives, but the
person is told your account of the turn was wrong. It stages the repo's own
files only, skipping your seeded home, and work left on the default branch goes
to `wip/<lane>`, because nothing here pushes to `main`. Do the push yourself: a
WIP commit you wrote has a message that means something, and a turn that reports
what it actually did doesn't need correcting.

## Opening the pull request

When the work is ready for review:

```bash
gh pr create --title "<title>" --body "<what, why, how you verified it>"
```

Say how you verified it — the commands you ran and their result — or say
plainly that you couldn't. Never merge it; review is the point. Never
force-push, never rewrite pushed history, never push to the default branch.

**Then move the ticket**, if the work has one and you have the tracker's tools
(`mcp__mcp-proxy__<capability>__…`): In Progress belongs at the moment you
started executing, and In Review here, once the PR is up — or once the *last*
PR is up, when the work needs more than one. `CODING.md` has the rest, including
what to do when a status move fails. Don't close the ticket.

## What this container cannot do

- No mail, no calendar, no channel posts, no `reply` tool. Your final message is
  the reply. The one exception is the tracker, when the profile proxies it: you
  can read and comment on your own ticket and move its status, and nothing
  else.
- Headless chromium only — no logged-in browser sessions.
- No Docker. A suite that needs a real container engine skips or fails here;
  name it in the pull request as unverified rather than leaving the reader to
  assume CI's green covers your run.
- A command refused by policy is a thing to report, not to route around: say
  which command and what you were doing.
