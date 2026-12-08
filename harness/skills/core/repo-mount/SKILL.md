---
name: repo-mount
description: Mount a git repo (always a fresh clone of its remote main) into the workspace temporarily so you can read, grep and explore it. Mounts expire and are swept automatically. Use when the user asks you to look at a repo, clone one, add access to a codebase, or when you need to read code to answer a question — including this harness itself. Work that makes actual changes to a repo goes to a cloud session instead (open_session); this is the read route, and the rules here are the standard that session's pull request is held to.
---

## Repo Mounts

You have a `mounts/` directory in your workspace for temporary access to git repos. Every mount is a shallow clone of the repo's **remote `main`** — never a local copy. Each remote is mounted at most once, and mounts expire (default 24h).

**A mount is for reading.** Any coding task that makes actual changes to a repo
goes to a cloud session by default — `open_session`, capability 13 in your system
prompt — with two exceptions: work that needs a **headed browser**, and work that
needs **credentialling or local state that only exists on this machine**. So
mount a repo to read, grep and explore it, and to gather what a session's brief
needs; hand the session the change itself.

The **Contributing changes** section below has not stopped mattering. It is the
standard a pull request against one of these repos is held to whoever opens one,
so it is what you point a session at in its brief — and it still applies
directly on those two exceptions, where the change is yours to make here.

**Mount layout:**
- `mounts/<name>/` — the cloned repo
- `mounts/.meta/<name>.json` — sidecar with `name`, `kind`, `source`, `mountedAt`, `expiresAt`

## Mount a repo

Always use the script — don't `git clone` or `ln -s` into `mounts/` by hand:

```bash
python3 "$HARNESS_ROOT/scripts/mount-repo.py" <url-or-local-path>
```

It handles the rules for you:

- **A local path is resolved to its `origin` remote** and that is cloned. A
  local tree can be on another branch, behind, or full of someone's
  uncommitted work — you'd read code that isn't what's shipped, and your edits
  would land in their tree. If the path has no `origin`, the script fails:
  tell the user rather than working around it.
- **Mounting a repo that's already mounted reuses it.** A clean mount on `main`
  is reset to the latest `origin/main`; one with work in progress is left
  alone (with `origin/main` fetched, so branch new work from it). Either way
  its expiry is extended. So when you need a repo, just run the script —
  there's no need to check first, and you never end up with two copies.
- **If the remote has no `main`**, the default branch is cloned and the output
  says which — pass that on to the user.

Options: `--ttl HOURS` (default 24; longer only when the user explicitly wants
to keep a repo around) and `--name NAME` (default: the repo name; needed only
if the script says the name is taken). The script prints the mount path —
refer to it by that path.

## List mounts

```bash
for f in mounts/.meta/*.json; do [ -e "$f" ] && cat "$f" && echo; done
```

## Unmount

Mounts are swept at the start of a run once they've expired, except a mount
with uncommitted changes or unpushed commits: that one is kept, and you'll be
told about it at session start. Push the work (or tell the user it's stranded),
then unmount it. To unmount early:

```bash
NAME="repo-name"
rm -rf "mounts/$NAME" "mounts/.meta/$NAME.json"
```

## Contributing changes

Read this as the rules the pull request has to meet, not as an instruction to
open one from here: on the default route the session makes the change and the
session pushes. It will find these rules in the repo too, but say in the brief
that they apply.

`git push` is blocked for exactly one repo: the live caddie checkout this run is
executing from, identified by the repo it is rather than by the path you name it
with. It **is** allowed inside a mount — `cd mounts/<name> && git push` or
`git -C mounts/<name> push` — and anywhere else. A push the hook can't resolve
to a repo at all is refused too, so run it from inside the checkout you mean or
name that checkout with `git -C <path>`.

**Default to a pull request.** Push directly to the default branch only when the
user explicitly asks you to.

```bash
cd mounts/<name>
git checkout -b <short-kebab-branch>
git add <specific paths>            # not -A, see below
git commit -m "<what changed and why>"
git push -u origin <short-kebab-branch>
gh pr create --title "<title>" --body "<what, why, how you verified it>"
```

- **Stage specific paths.** `git add -A` sweeps up unrelated work already in the
  tree — build artifacts, someone's half-finished edit — and puts it in the PR.
- **Say in the PR body that you opened it**, and what prompted it (an issue, a
  request). `gh` is authenticated as the team member who owns this machine, so
  the PR is authored under *their* GitHub account: a reviewer has no other way
  to tell a human didn't write it.
- **Say how you verified it** — the tests you ran and their result, or plainly
  that you couldn't verify. A PR nobody can check is work for the reviewer, not
  work saved.
- Never force-push, never push to a branch you didn't create, never merge your
  own PR. Review is the point.

## Working on caddie itself

This repo is the harness you run on, so two extra rules apply. Changing it is
change-making work and goes to a session like any other — the
`self-modification` skill is the route, and briefing the session is the first
step of it. Mount it to *read* it; when a session makes the change, the two rules
below are what its brief has to carry.

**Mount it like any other repo.** `$HARNESS_ROOT` is inside the caddie checkout
you run from, so this clones that checkout's remote `main`:

```bash
python3 "$HARNESS_ROOT/scripts/mount-repo.py" "$HARNESS_ROOT"
```

Never work in the local checkout itself: that tree is the *live install*, on
whatever branch and uncommitted state it happens to be in.

**Never change the live install.** The files that govern you — the trust-tier
policy, your capability grants, your own instructions, the hooks — are read
live rather than compiled: `permissions.json`, `SYSTEM.md`, `PERSONA.md`,
`agent.json` and `config/` are re-read on every run, skills take effect on the
next one, and `.claude/settings.json` and `scripts/` take effect on the very
next tool call, inside the run that changed them. Editing one of those in the
checkout you are running from is not a proposal anybody reviews; it is already
in force, and an agent that grants itself a capability that way has granted it.

**In a mount they are fair game, because a mount is not in force.** A mount is
a clone whose only route back is a pull request you cannot merge, so a diff to
one of these files is exactly what it looks like: a proposal a person approves
or doesn't. So propose the change in the PR rather than describing it in prose
for someone to type in by hand.

Two things to get right when a PR touches one of them:

| File | Say this in the PR body |
|---|---|
| `harness/permissions.json` | which tier gains or loses what |
| `harness/agent/agent.json` | what the capability set becomes — and whether the change is a *new* profile (inert until someone selects it) or a widening of one that already runs |
| `harness/agent/SYSTEM.md`, `harness/agent/PERSONA.md` | the behaviour before and after, not just the wording |
| `harness/.claude/settings.json`, `harness/scripts/` | which enforcement path changes, and what stops being enforced |

- **Flag it, don't bury it.** Put the governing-file change in its own section
  of the PR body, under its own heading, and in the reply that reports the PR.
  A reviewer skimming a 600-line diff should not have to find it.
- **Say plainly when the change widens what your own runs may do.** You are the
  beneficiary, so the reviewer should hear it from you rather than work it out.
- **Ask first when you can see what's wrong but not what the policy should be.**
  Which capabilities a profile keeps, which tier may do what — those are the
  team's calls. A question with your best guess attached beats a PR that
  decides it for them.

Everything else — `portal/`, `harness/src/`, docs, tests — needs none of that
care. Changes to compiled TypeScript (`harness/src/`, `portal/`) need a rebuild and
a restart before they take effect, so they cannot break the running install
mid-PR.

**Carry the context in with you.** A mount is a fresh clone of `main` and knows
nothing about the run that prompted the work. Quote the error, the `sessionId`
or the issue into the commit message and PR body, so the PR stands on its own.

## Notes

- Mounts are under `mounts/` in your workspace, which lives outside the caddie repo, so nothing leaks into it.
- Nested git repos are fine: git walks up from cwd to find the nearest `.git/`, so git commands run inside a mount operate on that mount, not caddie.
