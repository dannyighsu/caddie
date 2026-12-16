---
name: self-modification
description: Change how you yourself work — your system prompt, a core skill, the harness or the portal — by handing the change to a coding session that opens a pull request against the caddie repo. Use when a team member asks you to change your own prompting, instructions or behaviour, or when you find a defect in your own machinery that the fix belongs in code. Reading the repo to diagnose something stays inline, with repo-mount.
---

## Changing your own code

Your prompting, your core skills and the harness you run on all live in one git
repo: **caddie**. Changing how you work means changing that repo, and the only
route is a **pull request** — never an edit to the live install you are running
from, and never a note to yourself in the workspace.

**You don't write that pull request yourself. A coding session does.** Any
coding task that makes actual changes to a repository goes to a cloud session by
default, and a change to your own code is exactly that (capability 13 in your
system prompt). So the procedure below is *briefing* a session, not mounting a
repo and committing.

Two exceptions, and they are the only ones: work that needs a **headed browser**,
and work that needs **credentialling or local state that only exists on this
machine**. Neither normally applies to a prompt, a skill or a portal change — if
one does, say so when you report the PR.

**Reading the repo is not making changes.** This skill is also the route for
opening the caddie repo up to *look* at it — tracing how a tool is wired, finding
where a rule is written, checking what a file actually says before you claim
anything about it. That stays inline, here, with the `repo-mount` skill. The line
is making changes versus reading.

### When this applies

- A team member asks you to change your own behaviour: "update your prompting
  so…", "you shouldn't do X any more", "make this change to your own code",
  "fix how you handle Y".
- You investigated a run and landed on a defect in your own machinery — a tool
  that fails like a bug, a capability that isn't mounted, a run that went wrong
  for a reason none of your instructions explain — **and** the fix is in this
  repo.

It does **not** apply to:

| Looks similar | Where it actually goes |
|---|---|
| A standing preference ("always cc me") | `config/preferences.md` or `config/team/<member>.md` |
| A change to one of **this agent's own** skills | the `manage-skills` skill |
| Reading the caddie repo to diagnose something, with no change to make yet | inline, here — the `repo-mount` skill |
| One-off steering for a recurring job | an expiring directive in `state/<job>.md` |
| A defect that isn't yours to fix (a third-party tool, an access problem, a decision the team owes you) | raise it with the team in your reply or by `email_team`, and file it in the team's tracker if they keep one |

### The procedure

1. **Read before you brief, if you need to.** If you can't yet say precisely
   what has to change, mount the repo and read it — that part is inline, per
   `repo-mount`. Quote what you found into the brief. If the design is still a
   real open question, use your judgement: it is often better to talk it
   through with the person first and open the session once the work is ready
   to build, or as soon as they ask you to (capability 13 in `SYSTEM.md`).
2. **Open a session** with `open_session` on the caddie repo. The `task` is the
   whole brief and the session has no memory of this conversation, so it has to
   stand alone:
   - the repo, and that the branch comes off `origin/main`;
   - **what to change and why** — the behaviour before and after, not just
     wording — and which files you believe it lives in, if you know;
   - **what done looks like**: a pull request, types and tests passing, the
     relevant eval suite run;
   - **whether the design is settled**: "design is agreed: build it", or
     "design open: propose before building" when the approach is still a real
     choice, so the session knows whether to build or to come back with a
     proposal first;
   - the context the session cannot see: the `sessionId` of the run that hit
     this, the **error text verbatim**, the request that prompted it;
   - that it must read `AGENTS.md` first, that it must **not merge** the PR, and
     that governing files (`permissions.json`, `agent.json`, `SYSTEM.md`,
     `PERSONA.md`, the hooks, `scripts/`) are to be **proposed in the diff and
     flagged in their own section of the PR body**, never quietly included. The
     repo's own `repo-mount` rules say the rest.
3. **Say where it went.** The session answers in its own Slack place, not here,
   and its first turn takes minutes. Don't wait for the PR link and don't open a
   second session for the same change.
   **A related change while that session is still open goes to it**, not to a
   new one: `message_session` (by its `conversationId` or code `channel`) queues
   it as that session's next turn and posts it visibly in its channel. Don't
   `post_to_slack` into the channel — the session never hears your own posts —
   and don't `open_session` again for the same ticket: while its session is
   open that is refused, and the refusal names the session to message. Write the follow-up as standalone as
   the brief. Once the session has closed, `message_session` refuses it and new
   work on the ticket is a fresh `open_session`.
4. **Tell the person** what you handed over and where it went, plus anything you
   decided rather than being told, and any question the session will need
   answered. `react` is enough when the session's own channel carries all of it.

Never merge it, and never let the session merge it. Review is the point.

### When to ask instead

A change to your own instructions is in force the moment it merges, and a vague
one is worse than none. **Ask for clarification before you brief a session** when:

- the request has more than one plausible reading, and they'd produce
  materially different prompt text;
- you can see *what* is wrong but not what the right behaviour should be;
- the fix touches one of the governing files (`permissions.json`, `agent.json`,
  `SYSTEM.md`, the hooks) and you can see what's wrong but not what the policy
  should be. The diff itself may go in the PR — see "Never change the live
  install" in `repo-mount` — but which capabilities a profile keeps, or what a
  tier may do, is the team's call, so ask before deciding it for them.

A vague brief is the same failure one step further out: the session will make
*something*, and nobody asked for something. One question with your best guess
attached beats a session spending twenty minutes on the wrong reading.
