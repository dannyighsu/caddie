# Live agent sessions

A conversation has at most one agent process, held open between turns. A message
that arrives while that process is working **steers the turn in flight**; a
message that arrives between turns is **the next turn of the same Claude
conversation**.

This replaces one-run-per-message (MAT-155).

This page is the `persistent` executor, where the orchestrator itself holds the
process. A conversation on `ephemeral` gets the same two behaviours by other
means: the process is held *inside the container*, which is where it has to run.
A message arriving mid-turn is injected into it over HTTP (`POST
/run/{runId}/steer`), and the process is kept open between turns too, for as
long as that instance stays awake (MAT-180). Across instances — a container that
slept, a turn placed on a fresh one — continuity is the exported transcript and
`--resume`, which is the floor the held process optimizes on top of rather than
replaces. Same protocol layer, same `prepareRun`, same ownership rule for the
result. The `--resume` half is decided on the orchestrator by
`portal/lib/session-resume.ts`, gated on the same key as below, and it decides
the prompt in the same breath; the container's own reuse gate is the same
boundary again, applied to the process it is holding — see
[EXECUTORS.md](EXECUTORS.md) § The orchestrator holds no session for a cloud
run; the container holds its own, § Lanes, MAT-177 and MAT-180.

## What was wrong

Every inbound message launched its own `claude -p` synchronously from the
channel callback. Two mentions in a Slack thread seconds apart ran the agent
**twice, concurrently**, over the same workspace, each copy unaware of the other.
Nothing serialized them: the scheduler's active-run lock is keyed by profile and
only the scheduler takes it. The only dedup was per *message* (Slack message
claims, Linear `firstDelivery`, the Gmail claim), which stops the same message
running twice and says nothing about two different ones.

Inbound runs also never passed `--resume`. History reached the agent as rendered
text, capped at 20 turns and 60k characters — so a follow-up message was answered
by an agent that had never actually had the earlier conversation.

Neither was fixable by queueing alone. Queueing stops the double run but makes a
correction wait for the thing it is trying to correct, which is the opposite of
what "stop, do it this way instead" is for.

## How it works

```
inbound message
  → conversation (by external id)
  → live session for that conversation?            lib/live-sessions.ts
      live and matching → send into it
      none              → open one (resuming the conversation's last session)
      can't open        → one-shot launch, as before
  → session.send(message)
      the session was idle → a new turn; this caller owns the result
      the session was busy → a steer; the turn's own caller owns the result
```

The engine picks an injected message up **at its next tool boundary**, so a
mid-turn correction lands promptly but not instantaneously — the same as typing
into an interactive session. A turn that is mid-`Bash` finishes that command
first.

### Layers

| Layer | File | What it owns |
|---|---|---|
| Protocol | `harness/src/runtime/claude-code-session.ts` | One subprocess, `--input-format stream-json` on stdin, newline-delimited events back. Turn timeout, idle shutdown, settling a turn when the process dies. |
| Run setup | `harness/src/agent/launcher.ts` | `prepareRun()` — profile, placement, skills, resolvers, permissions, capabilities, secrets — shared by `launch()` and `launchSession()`. Composes each turn's prompt. |
| Routing | `portal/lib/live-sessions.ts` | One session per conversation, who may use it, resume after shutdown. |
| Delivery | `portal/lib/messaging.ts` | Which caller records the assistant turn and sends the reply. |

### One prepared run, many turns

`launch()` and `launchSession()` share `prepareRun()` deliberately. A steered
turn must run under exactly the permissions, capabilities and secrets the first
turn did; a second setup path for sessions is how a session quietly ends up more
privileged than a run.

The first turn carries the system prompt and the run-context block. Later turns
carry only the message, a fresh timestamp, and any per-turn context (the channel
envelope, who sent this one) — the engine still holds the rest, and re-sending
it would both waste the cache prefix and re-assert a context that has moved on.

## Who may use an existing session

Four things must match, as `SessionKey`: **trust tier**, **profile**,
**delivery mode** and **executor**. All four were baked into the process when it
was spawned — capabilities, secrets, the team directory, the delivery contract
and the machine it runs on are all chosen from them and cannot be changed
afterwards. (Only `persistent` runs have a live session to reuse at all; the
executor is in the key so a conversation's pin can never be quietly crossed.
See [EXECUTORS.md](EXECUTORS.md).)

The trust tier is the one that matters. A guest's message injected into a team
member's live session would execute with the team's capabilities, secrets and
private directory mounted — the whole boundary the channel auth gate exists to
draw. A mismatched message is therefore **not** injected and does **not**
displace the session: it runs isolated, in a one-shot process, which is the
conservative answer when the difference is a trust boundary.

The same rule governs resume: a session a team member started is never resumed
for a guest. That holds on both executors and by the same string. On
`persistent` the key is remembered in process alongside the session id
(`lastSession`); on `ephemeral` there is no process to remember anything, so it
is stored on the conversation as `conversations.session_key` and compared
before a turn is allowed to `--resume`. A session id on the record whose key is
absent — a conversation whose last run predates the column — is refused like a
mismatch, because an unprovable key proves nothing. `portal/lib/session-resume.ts`.

## Lifetime

- A session shuts itself down after `CADDIE_SESSION_IDLE_MS` (default 5 minutes)
  with no turn in flight. It holds a subprocess with the run's whole environment
  in it, so it is bounded rather than permanent.
- The wall-clock ceiling (`timeoutMs`) is **per turn**, not per session. A turn
  that exceeds it kills the process, as a one-shot run's does.
- `--max-turns` is also per turn — verified against the CLI, not assumed — so a
  long-lived conversation doesn't starve its later turns. The warning hook
  (`harness/scripts/turn-limit-warning.sh`) matches that by deriving the current
  turn from the transcript: it counts model responses (distinct `message.id`)
  after the last genuine user message — one response spans several transcript
  entries, one per content block, and counting entries warns early. Anything wider — a launch timestamp, the whole transcript —
  measures the session rather than the turn, and tells the agent to stop work it
  still has budget for. A session's environment is frozen when the process
  spawns, so a timestamp *cannot* distinguish this turn from the five before it.
- After shutdown the conversation's session id is remembered, and the next
  message resumes it (`claude --resume`), continuing the engine's own transcript
  rather than a text render of it.

The registry is in-process memory. An install is one `next start` process that
owns every channel listener and the scheduler, so that is the whole picture
today. Two consequences:

- **After a portal restart** a conversation opens a fresh session with rendered
  history — exactly what every message did before any of this existed.
- **If the portal is ever run as more than one process**, a session is reachable
  only from the instance that opened it, and this needs a real address (a socket
  per session, or the CLI's own `messaging_socket_path`) rather than a `Map`.

## Delivery: who owns the result

Both the message that started a turn and every message that steered it settle on
the **same** result. Exactly one of them may act on it, or one answer is
delivered twice and billed twice. `send()` reports which: `steered: false` owns
the turn.

A steered message therefore records no assistant turn and sends no reply. Its
ledger row is closed as `skipped`, with a note naming the session it joined,
because no run was launched for it — it is part of another one. The row stays in
the Runs list, so the message is still visible and replayable.

## Reply handles

`CADDIE_REPLY_TARGET` is injected when a process is spawned, and a process's
environment can't be changed afterwards. Once one process handles several
messages, the handle in it goes stale: a run started by one email and then
steered by a second would reply to the first, setting In-Reply-To to the earlier
message and deriving its recipients from *that* message's headers — dropping
anyone added to the thread since.

`portal/lib/reply-targets.ts` records the handle of each inbound message, and
`reply` uses the freshest one for the conversation. Still harness-chosen, never
agent-supplied: the conversation and channel come from the injected target, and
only the within-conversation handle is refreshed. Slack (the handle is the
thread) and Linear (the conversation *is* the agent session) can't go stale and
are unaffected.

## Not addressed here

- **An inbound run can still overlap a scheduled run** on the same workspace.
  The active-run lock is per profile and only the scheduler takes it. Serializing
  the two would make an inbound message wait behind a cron job, which is a worse
  trade; it needs its own decision.
- **Cross-process addressability**, as above.
- **Nothing runs in a held process between turns.** A container's session stays
  open so the *next turn* is cheap, not so the agent can work unprompted while
  nobody is looking. There is no in-container watcher and no background task: a
  PR's checks and reviews reach the session as webhook-woken turns the
  orchestrator starts (`portal/lib/github-handler.ts`), which is what makes them
  visible in the session's channel and stoppable by a person. MAT-180 was
  written before that route existed and proposed the held process as somewhere
  for a poller to live; the poller is the part that was declined.
