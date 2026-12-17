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

**If the workspace has the repo**, either you are on the same instance as last
turn, or the container slept and the runner put the lane's saved disk back
before this turn started. It does that only when the saved checkout is your
branch as pushed, or ahead of it, so the tree is good either way. Confirm where
you actually are before trusting anything you remember:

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

On a fresh container that takes about a minute when the repo's seeded database
has a kept snapshot to restore, and about four when it has to be built — `up`
prints each step's time, and says which happened. Run it in the background and
read code while it works. Later calls on the same container take seconds. A
snapshot is only used while the paths its key covers have no uncommitted
changes, so `dev-env setup` after editing a migration builds in full, which is
what you want.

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

## When the code is written, say so before the long wait

A turn's answer reaches the person only when the turn ends. So a turn spent on
five minutes of coding and then eight minutes of tests takes thirteen minutes to
come back, even though the work existed after five. The person could have been
reading the diff during those eight minutes. That gap is why this rule exists.

**As soon as the change is written, and before you start anything you expect
to take more than a couple of minutes, call `post_update` once.** Those steps
include the local test suite, a typecheck or build, e2e, a test run that needs
`dev-env up`, the pull request's CI checks, or a review subagent. Post it
whether you run the step in the foreground or the background, and whether you
have pushed yet or not. Say:

- **what you changed**, in a line;
- **where it is**: the branch, or the pull request's full URL if there is one.
  Push first when that is cheap, so they can open the diff while you wait. A
  WIP commit is fine; the branch is going to be pushed anyway;
- **what you are now waiting on, and roughly how long it will take**
  (*"running the full suite, ~8 min"*).

Then run it, read the result, act on it, and report the outcome in your final
message as usual. That answer still says how the checks came out. The update
tells the person the work exists. It doesn't replace the answer.

- **Once, not a log.** Don't post when each step starts or finishes, or when
  a test fails and you fix it. One more update is fine if, after a
  *substantive* fix, you start a second long wait. Use judgement, and keep it
  to a sentence.
- **Skip it when the whole remaining wait is short.** If a minute or two will
  finish the turn, the answer itself is the update.
- **Only where the tool exists.** `post_update` is listed only for a session
  in a Slack Code channel. Without it, carry on; there is nothing to post to.

This is the "implementation is done and you are now waiting" case in
`CODING.md` § Mid-turn. Of everything a mid-turn update is for, it is the one
that should happen on most turns that run a real suite.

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
git status --short                      # read it; stage what is yours
git add <the paths you changed>         # not `-A` — see below
git commit -m "<what changed>"          # WIP is fine; existing beats tidy
git push -u origin <task-branch>
```

**Stage the paths you changed, never `git add -A`.** The same rule as
`repo-mount`, and it bites harder here: your home shares the workspace root with
the checkout, so `-A` sweeps up anything of yours that `.git/info/exclude`
doesn't name — and it stages the harness's own edits to `.claude/`, which is how
a repo that tracks `.claude/skills` had that file deleted by a session's commit.
Read `git status --short` and stage from it. If a change you don't recognise is
in there, it isn't yours to commit.

**This push is expected to work.** Pushing your own clone is allowed — the only
repo a push is refused for is the live caddie checkout the harness itself runs
from, which is never the one in your workspace. If a push *is* refused, read the
message: it names the repo it thinks you are pushing. Report that rather than
retrying it in a loop, and never reach for `--force`.

Then report: the branch, what you changed, what you ran, what's left — and,
when the turn opened or updated a pull request, **its full URL**, plus on
ticketed work a short version of the ticket-state section (below). Your final
message is the Slack post in the session's code channel; a reader there should
not have to go looking for the PR or open it to learn whether the ticket can
close. `CODING.md` § How your answer reaches the person.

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

## Background work has to finish inside the turn that started it

A background suite and a review subagent report back only while the turn is
alive. Your turn is one shot: once you write your final message the turn is
over, and nothing re-invokes you when the job finishes. So **if you start one,
wait for it in this turn and act on what it says** — poll it, read its output,
and let what it found change what you do next. That is the whole reason to
have started it.

**Waiting for it is not a reason to stay silent.** Before you start waiting,
post the one update that § When the code is written, say so before the long
wait describes. Then wait, collect the result, and act on it as above.

**Never end a turn with "I'll report back when X finishes."** Nothing will wake
you up. The suite's result is never read, the findings are never acted on, the
pull request is never opened, and the session sits silent until a person
notices. End instead with what you actually have: the branch, what ran, what
passed, what didn't, and what the next turn should do first.

If the work genuinely won't fit in the turn, make that an **explicit handoff**
rather than a promise. "The migration test needs about twenty minutes; it isn't
started. Next turn: run `pnpm test:migrations` before touching anything else" is
useful. "I'll let you know how it goes" is not — there is no later.

**There is a backstop here too, and it costs a turn.** If you end a turn with a
background task nobody collected, the runner sends you one more turn telling you
to go and read it — at most twice for any one task in the whole session, counted
across container restarts. If the work is still uncollected after that, or the
run is out of time, it appends a note to your answer saying so — the same deal
as the branch backstop: the work isn't lost, but the person is told your account
of the turn was wrong. It only asks about work the current turn started; a turn
that answers a new message is not asked about an earlier one's.

What counts as collected: reading the result (`BashOutput`, or a `Read` of the
output file), its completion notification, stopping it (`TaskStop`), the engine
answering `No task found` for it, or — for a subagent — its report arriving as
an `<agent-message>` from its id (a `SubagentHandback`), or its own transcript
showing it finished.

## Showing a UI change

A reviewer reading a diff of markup and styles cannot see what the screen now
looks like. When your change alters something a person would see or use in a
browser, do two things **by default, without being asked**:

1. **Expose a running preview** of the branch and give its URL to the person —
   in the pull request *and* in your reply (§ A running preview). It is how they
   try the change without checking anything out.
2. **Put a picture of it in the pull request** (§ Taking the shot). The preview
   dies with this container; the screenshot is the record that survives.

"Visible" is broad: layout, styling, copy, a new page or form, a flow, and
behaviour a person reaches through the UI — a chat answer, a validation
message, what a button now does. Not for every change: a refactor with no
visible effect, a migration, a backend-only fix, a library, a CLI, a test —
nothing to show, so don't manufacture one. The test is whether a person
reviewing this would otherwise have to check the branch out and run it to see
what you did. When unsure, expose it: an unused preview costs nothing.

### Taking the shot

If you are also exposing a preview — and for a visible change you are — expose
it **first** and shoot against `http://127.0.0.1:<port>/`: the preview's
server is already the app, and a dev server you start from Bash on the same port
makes `expose_preview` refuse. Otherwise bring the app up the way the repo says
— `dev-env up` first if there's a manifest, then its own dev-server command —
and wait for it to answer before you shoot, rather than sleeping a guess:

```bash
pnpm dev >/tmp/dev.log 2>&1 &
until curl -sf -o /dev/null http://127.0.0.1:3000/; do sleep 2; done
```

Shots go in `shots/` at the repo root, which is never committed: exclude it
before the first one (§ Getting it onto the pull request has the line and the
reason), then `mkdir -p shots`.

**Prefer the repo's own Playwright** when its lockfile has one. It can sign in,
wait for a selector instead of a timer, set a viewport, and reuse the fixtures
and page objects the e2e suite already has — which is the difference between a
screenshot of the page you meant and one of a spinner or a sign-in wall. Run it
from the repo root so bare specifiers resolve, and keep the script out of the
tree by evaluating it rather than writing a file:

```bash
pnpm exec playwright install chromium   # the manifest's setup usually did this

node --input-type=module -e '
import { chromium } from "playwright";
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
await page.goto("http://127.0.0.1:3000/the/route", { waitUntil: "networkidle" });
await page.getByRole("heading", { name: "The thing you changed" }).waitFor();
await page.screenshot({ path: "shots/after-wide.png", fullPage: true });
await browser.close();
'
```

For a page needing no login and no interaction, the system chromium is one
command and no dependencies:

```bash
chromium --headless=new --disable-gpu --no-sandbox --hide-scrollbars \
  --window-size=1280,800 --screenshot=shots/after-wide.png \
  http://127.0.0.1:3000/the/route
```

**Shoot before *and* after** when you changed something that already existed:
stash your work (or check out the base commit), shoot, restore, shoot again. A
pair answers the reviewer's actual question; a lone "after" asks them to
remember what it used to look like. Add a narrow viewport (`375x812`) when the
change could plausibly break small screens.

What you can't do is a logged-in browser *session* — there's no persistent
profile and no saved cookies here. Sign in programmatically against the seeded
test database, the way the e2e suite does. If the screen is genuinely
unreachable without a real account, say so in the pull request instead of
shipping a photograph of a login form.

### Getting it onto the pull request

**Screenshots never go on the task branch.** Not in their own commit, not "to
drop before merge": that step gets missed, and the PNGs land in the repo they
were showing. Keep them in `shots/` at the repo root and keep that directory
out of git locally, before you take the first one — in `.git/info/exclude`,
never the repo's `.gitignore`:

```bash
grep -qxF '/shots/' .git/info/exclude || echo '/shots/' >> .git/info/exclude
```

`gh` cannot upload an image (GitHub's attachment endpoint belongs to the web UI
alone), so upload each one to the install's screenshot store instead. It
answers with a URL to embed:

```bash
for f in shots/*; do
  printf '%s ' "$f"
  curl -sS --fail-with-body -T "$f" "http://pr-shots.internal/$(basename "$f")"; echo
done
# shots/after-wide.png {"url":"https://pr-shots.<zone>/<random>/after-wide.png"}
```

Name each file for what it shows (`before-wide.png`, `after-narrow.png`): the
name is the last part of the URL. PNG, JPEG, GIF and WebP, up to 10 MB each.
Every upload gets a new URL, so a re-shot image is a new upload and a new link
in the body, never a stale one.

Then embed them, each under a line saying what it shows:

```
### Screenshots
**Before** — the billing form at 1280 wide
![Before, 1280 wide](https://pr-shots.<zone>/<random>/before-wide.png)

**After** — the same form with the new plan picker
![After, 1280 wide](https://pr-shots.<zone>/<random>/after-wide.png)
```

They render inline in private repos as well as public ones: the store is
public by URL, which is what lets GitHub's image proxy fetch them. **That also
means anyone holding a link can open it**, so never shoot a screen with a real
person's data, a secret or a token on it — use the seeded test account, as
above. If the upload answers 503, this install has no screenshot store: say so
in the pull request, describe the change in words and link the preview, and
still don't commit the images.

**Before every push of the task branch, check no image slipped into it.**
The exclude keeps `shots/` out of `git add`, but not a screenshot saved
somewhere else:

```bash
base=$(gh repo view --json defaultBranchRef --jq .defaultBranchRef.name)
git fetch -q origin "$base"
git diff --name-only --diff-filter=AM "origin/$base"...HEAD -- \
  ':(glob,icase)**/*.png' ':(glob,icase)**/*.jp*g' ':(glob,icase)**/*.gif' \
  ':(glob,icase)**/*.webp' 'shots/'
```

Anything it prints must be an asset the change genuinely needs (a new icon, a
test fixture). A screenshot is not one: move it into `shots/` and remove it
from the branch in a new commit, since rewriting pushed history is off the
table, then upload it instead:

```bash
grep -qxF '/shots/' .git/info/exclude || echo '/shots/' >> .git/info/exclude
mkdir -p shots
git rm -q --cached <file>
case <file> in shots/*) ;; *) mv <file> shots/ ;; esac
git commit -m "Remove screenshot from the branch"
```

Both halves matter. The exclude is per clone, so a fresh clone that took no
shot this turn doesn't have it yet; and a file left untracked anywhere git
still sees is picked up by the end-of-turn rescue commit and pushed right
back.

### A running preview

`expose_preview` runs the app in this container and puts it at a private URL —
`https://<id>-preview.<zone>/`, behind the team's Cloudflare Access login — that
the person opens in their own browser. For a visible change it is the default,
not an extra.

**Bring it up:**

1. **Find how the repo runs its app**: its README, `package.json` scripts, a
   `Procfile`, the e2e config. Use the repo's own dev-server command; don't
   invent one.
2. **`dev-env up` first** if the repo has `.caddie/dev-env.json` — that is the
   database and services. Its result's `secrets` lists the secrets the app will
   get. A secret the manifest doesn't list never reaches a preview, even when
   your own shell has it, so an app that calls a real service (a model API, a
   payments sandbox) needs the name in the manifest *and* exported by the
   install. If that's missing, say which feature it breaks rather than working
   around it.
3. **`expose_preview(port, command)`** with the foreground start command. It
   must listen on `0.0.0.0` on `$PORT` (pass `--host 0.0.0.0`, `--hostname
   0.0.0.0` or the framework's equivalent), and if the app needs to know its
   own origin, point `APP_URL` or the like at `$PREVIEW_URL`. Don't start the
   server from Bash: the runner owns this process so it outlives your turn.
4. **Check it serves what you changed**, against `http://127.0.0.1:<port>/`
   and the routes you touched. You can't open the public URL yourself, because
   Access is in front of it. A page that only shows an error is not a preview.

**Give it to the person.** The full URL goes in the pull request **and in your
reply**. Link straight to what changed (`https://<id>-preview.<zone>/settings/billing`,
not only the root), and add what they need to get in:

- they sign in to Access with their team email the first time;
- if the app has its own login, the seeded test account to use (from the
  repo's seeds or e2e fixtures), never a real person's;
- how long it lasts. In the reply, something like: *"Preview:
  <url> — live while this session is active and for up to an hour after my
  last turn. If it says it's asleep, reply here and I'll bring it back."*

**Keeping it current.** A dev server with hot reload picks up your next commit
on its own. A built or production-mode server doesn't: call `expose_preview`
again on the same port after changing the code. It restarts the app and keeps
the URL.

**Lifetime.** It lives only while this container is awake. Someone using it
keeps the container up for at most an hour after your last turn. After that,
or 15 minutes after nobody has used it, the container sleeps and the link shows
an "asleep" page. When you're asked to bring it back, run `dev-env up` again if
needed and call `expose_preview` on the same port. The URL doesn't change, so
links already in the pull request work again.

**When it can't run here** — it needs a service or credential this container
doesn't have, or the repo has no way to run its UI locally — say so in the
reply and the pull request: what you tried and what's missing. Then fall back
to screenshots. Don't present a broken preview as a working one.

## Opening the pull request

When the work is ready for review:

```bash
gh pr create --title "<title>" --body "<what, why, how you verified it>

<the Session marker line from your run context>"
```

**The body carries your `Session marker:` line**, exactly as the run context
gives it, in every pull request you open — in this repo or any other. It is
an HTML comment, so GitHub renders nothing; it is how the pull request's
reviews, CI failures and merge come back to this session. The runner adds it
at the end of a turn if it is missing, but by then the PR may already have
had events nobody routed.

Say how you verified it — the commands you ran and their result — or say
plainly that you couldn't. If the change is visible on screen, a screenshot is
part of verifying it (above). Never merge it; review is the point. Never
force-push, never rewrite pushed history, never push to the default branch.

**Ticketed work ends the PR body with a section headed exactly
`## TICKET STATE AFTER THIS PR IS SHIPPED`**: whether the ticket can be closed
when this merges (plainly yes or no), what is left if anything, what should
become its own ticket, and anything a human still has to do — a deploy, a
migration, a credential. You read the whole ticket and wrote the whole diff;
whoever decides to close it has neither. `CODING.md` § Every pull request says
where the ticket stands has the full list. Keep it true as review changes the PR. And
**say it in your final message too** — the same answer in two or three
sentences, next to the PR's full URL — because the Slack post in the code
channel is what most people read.

**Then move the ticket**, if the work has one and you have the tracker's tools
(`mcp__mcp-proxy__<capability>__…`): In Progress belongs at the moment you
started executing, and In Review here, once the PR is up — or once the *last*
PR is up, when the work needs more than one. `CODING.md` has the rest, including
what to do when a status move fails. Don't close the ticket while the PR is
open — the section above is how you say it *could* be closed, and the merge is
when you act on it (next section).

## Closing the session when the work is done

Nothing archives a session's Slack Code channel on its own, and you are the one
who knows whether the task is finished. When the work is delivered and there is
nothing left for this session to do, call `close_session`: it posts your closing
report into this session's channel and the channel is archived once this turn's
answer has been delivered into it. The report goes up first and your answer
lands right under it, so keep the answer to one line ("Closed — report above")
rather than repeating the report.

```
close_session(summary: "<what was delivered, where, what you verified>",
              prState: "merged" | "open" | "none",
              pr: "<url, unless prState is none>")
```

It takes no channel — the session is this one, supplied by the harness — so it
can only ever close your own. The report is the session's last word in the
channel, so put in it what the person needs rather than leaving it in a final
message they will read above an archived channel.

**When the PR merges on ticketed work, the ticket comes first.** Reread the
ticket-state section as it stands on the merged PR. If it says *yes* and nothing
in it or in review needs a human decision, move the ticket to the team's
completed state (Done), read it back to confirm, say so in the report, then call
`close_session` — explicitly non-blocking follow-ups don't hold it open; list
them in the report. If anything *is* open — the section says *no* or is unsure,
a decision only a human can make, scope that may or may not belong to the
ticket — don't move the ticket and don't call `close_session`: make the turn's
answer the question, short and with your recommendation, and act on the reply
next turn. If the status move fails, say so and leave the session open rather
than archiving with the ticket silently in the wrong state. `CODING.md` § When
the pull request merges has the whole rule.

**A persistent session never closes itself.** If its merge turn says it is
persistent (its title and channel name start `[PERSISTENT]`), it is a standing session for
a recurring job: settle the ticket as above, then end the turn saying the session
stays open for its next task, and don't call `close_session` — it is refused
without `force: true`, which is only for a close a person explicitly asked for.
`CODING.md` § Persistent sessions.

**Closing with the PR still open is allowed**, and `prState: "open"` puts a line
in the report saying it is unmerged. But a review on that PR, and a CI failure on
your branch, come back as turns of *this* session answered in *this* channel —
archiving is permanent, so if you expect to iterate on review, leave the session
open and close it when that is done. If you are unsure, don't close:
`CODING.md` § Closing the session has the rest.

## What this container cannot do

- No mail, no calendar, no channel posts, no `reply` tool. Your final message is
  the reply. There are three exceptions, all about your own work and nobody
  else's: the tracker, when the profile proxies it — read and comment on your
  own ticket and move its status — `close_session`, which closes this session
  (above), and `post_update`, a rare mid-turn line in this session's own
  channel (blocked, something unexpected, a decision taken, the PR opened,
  the change written and a long test run or checks about to start — never a progress log;
  `CODING.md` § Mid-turn). None can reach another ticket,
  session or channel.
- Headless chromium only — no persistent profile, no logged-in browser
  sessions. Enough to screenshot a UI change (see above); not enough to drive
  a site you have to be signed into.
- No Docker. A suite that needs a real container engine skips or fails here;
  name it in the pull request as unverified rather than leaving the reader to
  assume CI's green covers your run.
- For those two — a check that needs a real headed browser, or infrastructure
  that has to be deployed to be verified — `request_orchestrator_check` asks
  the orchestrator to run it, after you have tried yourself. The same tool,
  with `kind: "ops-task"`, asks it to *do* credentialled or local-state work
  you can't do from here and that should stay done — create a bucket, set a
  Worker secret, deploy the real Worker — after a team member approves it.
  Fire-and-forget: finish the turn, and the result arrives as a later one.
  `CODING.md` § Checks and tasks only the orchestrator can run.
- A command refused by policy is a thing to report, not to route around: say
  which command and what you were doing.
