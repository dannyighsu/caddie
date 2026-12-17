# Slack Code channels

A Slack Code channel is a channel Slack creates for one piece of agent work.
Caddie treats the whole channel as one conversation: everything said in it is
for the agent, no mention needed, and every message is a turn of the same
Claude session.

Slack's own documentation: <https://docs.slack.dev/ai/slack-code/>.

## Contents

- [What Slack does](#what-slack-does)
- [Opening one ourselves](#opening-one-ourselves)
- [How Caddie handles it](#how-caddie-handles-it)
- [The stop button](#the-stop-button)
- [Setting up an existing install](#setting-up-an-existing-install)
- [Not built yet](#not-built-yet)

## What Slack does

A person opens a code channel from Slack's **New code channel** button, by
prompting the agent in a DM, or from a workflow step. Slack creates the channel,
invites the bot, and sends an `app_mention` carrying the opening prompt. After
that, every message in the channel reaches the app as a `message.session`
event, whether or not it mentions the bot. Slack shows the agent's session
state in the channel ("Working…", ready, and so on), and offers the person a
stop button while it is working.

## Opening one ourselves

Slack isn't the only thing that can open a code channel: `open_session` opens
one for **every** session, through `agents.conversations.create`.

| The brief | Where the session opens | Why |
|---|---|---|
| Names a ticket (`MAT-161`, or a tracker URL) | Its own code channel, named `MAT-161: <what the work is>` — or `MAT-161 (part 2)` if the ticket's earlier channels are archived | Tracked work deserves a durable, findable home, and the ticket is a name to give it |
| Names none | Its own code channel, named after the task | A session's own place is where its noise belongs; next to the asking conversation it is just a thread of notifications in somebody's main channel |
| `codeChannel: false` | A thread next to the asking conversation | An explicit ask, for the caller who knows the work wants no channel |

A channel is the default because a thread put the session's traffic wherever the
work happened to be asked — which, for an unticketed session opened from a DM or
the install's default channel, is the noisiest possible place for it. A ticket
decides the channel's *name* and its idempotency key now, not whether there is
one.

The ticket is passed explicitly as `ticket`, or inferred from the brief
(`detectTicket` in
[portal/lib/session-entry.ts](../portal/lib/session-entry.ts));
`codeChannel` overrides the route either way.

**Inference reads the title and the brief's first line, and nothing else.** A
brief states its subject at the top and cites related work in its body, so a
key further down is another ticket's and is ignored. This is position and role,
not shape: a cited `MAT-177` is a perfectly real key that simply isn't this
session's. Scanning the whole brief and taking the first match got this wrong
in the way that costs the most — the citation became the channel's *name* and
its *idempotency key*, so a session whose brief cited an earlier ticket three
times as background went looking for that ticket's channel, found it archived,
and fell back to a DM thread. A brief that cites other tickets should pass
`ticket` explicitly; citing them in the body is now free.

Ticket-shaped strings that are never tickets (`UTF-8`, `GPT-4`, `CVE-2026-1234`)
are still ignored, because people write them in subject lines too and the
alternative is a channel named after an encoding. The rule against **inventing**
a ticket survives the change of default: there is nothing to gain by it now, and
a fabricated key names an issue nobody can open.

An unticketed channel's name comes from the brief's own first line, which is
prose rather than a title, so it is tidied before Slack sees it — Markdown
backticks and asterisks and Slack's own `<`, `>`, `|` link syntax removed,
leading list markers dropped, length capped at 80 — and falls back to
`Coding session` rather than to an empty name Slack would refuse.

Three properties of the create call are load-bearing:

- **`session_id` is an idempotency key.** For ticketed work it is derived from
  the ticket and the part, so opening a session for `MAT-161` twice returns the
  same channel rather than a second one: one ticket is one live channel without
  us tracking it. Part 1 keys on the ticket alone (`caddie-mat-161`), so the keys
  an install has already used don't move under it; see **Reopening a ticket's
  work** below.
  For unticketed work it is a **fresh nonce per open**, which is the opposite
  property and the right one — two ad-hoc sessions are two pieces of work and
  must not land in one channel, and a key derived from the brief's text would
  collide with an identically-worded brief or with a channel `close_session`
  already archived. It is never simply omitted: the origin-refusal retry below
  re-creates with the same key, and with no key that retry can leave two
  channels behind.
- **`origin_channel_id` + `origin_message_ts` link the channel to the message
  that asked for it.** Slack invites that message's author automatically, and an
  origin link is also what lets the eventual archive share its summary back
  there. Slack refuses some origins (an externally shared channel, for one), and
  a refusal naming the origin is retried without it.
- **The calling bot is the channel's agent**, invited as part of creation. So
  everything below — detection, one conversation per channel, `auto` delivery,
  session status, the stop button — applies unchanged to a channel we opened.

Two things are ours rather than Slack's:

- **The person has to be invited.** `agents.conversations.create` has no invite
  argument, and the automatic invite only covers an origin message's author, so
  the member the session was opened for is invited with
  `conversations.invite` — which needs `channels:manage` for a public channel
  and `groups:write` / `groups:write.invites` for a private one, and a code
  channel is private. Without those scopes the channel exists and they cannot
  see it, which is worse than a thread, so the tool result says so loudly.
- **The profile is the session's, not the install's.** The conversation is
  registered on `open_session`'s profile before the first turn, so
  the code channel profile in Settings → Slack applies only to channels *Slack* opened — those
  carry no profile of their own.

If the channel can't be created, the session still opens, **in a thread**, and
says why (`codeChannelRefusal` maps Slack's error codes to the thing a person
would have to change). This path carries every session's worth of load now
rather than only the ticketed ones, so the explanations that used to name a
ticket take one optionally and read correctly without it: telling someone a
channel "already exists for this ticket" when their session never had a ticket
sends them looking for something that was never there.

### Closing one

`close_session` posts a closing report and archives the channel
(`agents.conversations.archive`), sharing that report back on the origin
message. Slack never archives a code channel itself, so finished ones pile up
until something does.

It is a deliberate call, not automatic: nothing here observes a PR merging, and
archiving a channel whose work is still going strands it. The history stays
readable in Slack, but as far as this app is concerned archiving is the end of
that channel: it cannot reopen one, and work that starts again on the ticket
opens that ticket's next channel instead.

**The session closes itself** (MAT-182). Whether the work is finished is known
inside the session — it pushed the branch, opened the PR, read the checks — and
was being guessed at from outside, so sessions lingered open or were archived
mid-flight. The coding profile mounts the `close-session` capability, whose one
tool takes the closing report and *no channel*: which session is supplied by the
control broker from the run's own conversation
(`BrokerScope.sessionChannel`), so a session can end itself and nothing else.
See [EXECUTORS.md § Brokered control](EXECUTORS.md#brokered-control-how-a-container-reaches-an-api-it-cannot-reach).

Two things follow from where that call happens — mid-turn, from a container:

- **The archive waits for the turn's answer.** A cloud session's final message
  is relayed into its channel *after* the run ends, and Slack refuses a post
  into an archived channel, so an immediate archive would have lost the report
  of the turn that closed the session. The brokered close posts the summary now
  and registers the archive in `portal/lib/session-close.ts`, which the two
  delivery sites (`slack-handler`, `github-handler`) flush once the answer is
  in. The register is a column on the conversation (`pending_archive`), so a
  portal restart in between no longer loses it, and the scheduler's tick
  archives one nothing delivered after — a turn orphaned by a redeploy, whose
  handler died with the old process — once it is ten minutes old and the run
  ledger shows no turn running there. Late is still the failure worth having:
  the opposite one archives a channel whose session is still talking. See
  [GITHUB-WEBHOOK.md § When the session closes itself](GITHUB-WEBHOOK.md#when-the-session-closes-itself).
- **An unmerged PR is allowed and disclosed.** `prState` is a required argument,
  and `open` makes the report say the PR is unmerged and that review feedback
  will no longer reach the channel. Allowed because work that ends at "up for
  review" is finished work and the review lands on somebody else's clock;
  disclosed because a review *does* come back as a turn of that session
  (`github-handler`) and has nowhere to go once the channel is archived. The
  prompting (`CODING.md` § Closing the session) tells a session expecting to
  iterate on review to stay open.

**The orchestrator keeps `close_session` on `egress`** — with a channel
argument — as the override for a session that died without closing itself. That
is the case `list_sessions` already surfaces: no branch *and* no `activeRun`.

### Persistent sessions (`[PERSISTENT]`)

Some sessions are **standing sessions** for a recurring job: a nightly job sends
each run's work into one long-lived session as a `message_session` turn, and
each run opens its own PR. Closing on a merged PR — the session's own habit, and
an idle sweep's — would end it after the first night. So a session can be
**persistent**:

- **The flag is the title.** A session is persistent when its conversation
  title starts `[PERSISTENT]` — case-insensitive, and also after the ticket
  prefix a channel name gets (`MAT-161: [PERSISTENT] ...`). The rule is
  `isPersistentTitle` in `portal/lib/session-entry.ts`, and everything that asks
  reads it off the row's title: the close refusal, the merge turn,
  `list_sessions`. `open_session`'s `persistent: true` is how a caller asks for
  one, and all it does is put the prefix on the title (`withPersistentMarker`)
  before the title names the channel and the conversation. There is no
  separate column: one record, the one a person sees in the sidebar, and no
  way for the flag and the name to disagree. The marker says what the channel
  *is* — a standing one — rather than an instruction about it.
- **What the marker turns into.** The conversation row keeps the title
  verbatim, which is what is read. The Slack channel name does not: Slack slugs
  a Code channel's name, so `[PERSISTENT] nightly-fix` shows as
  `persistent-nightly-fix` — lowercased, brackets gone. Nothing reads the slug.
- **The coding run doesn't see its title** (its run context carries the
  branch and the session marker, not the title), so it learns it is persistent
  from its merge turn, which says so.
- **`list_sessions` reports `persistent`**, so a sweep can skip it.
- **`close_session` refuses it** — the session's own and the orchestrator's —
  before anything is posted, unless `force: true` is passed for a close a person
  asked for (`persistentCloseRefusal` in `portal/lib/session-close.ts`). A
  lookup that fails refuses too: archiving can't be undone.
- **Its merge turn keeps it open**: the ticket is settled as usual and the
  session says it stays open for its next task
  ([GITHUB-WEBHOOK.md § A merge or a close](GITHUB-WEBHOOK.md#a-merge-or-a-close)).
- **Its lane's saved disk is never discarded** (`portal/lib/lane-discard.ts`),
  because that only happens on archive; it is rewritten at the end of every
  turn instead. A forced close discards it like any other. The bucket's
  three-day lifecycle rule still applies, so a standing session idle for longer
  than that recovers from its branch, as any session would.

### Reopening a ticket's work

Work on a ticket genuinely restarts — a review comes back, a follow-up lands,
the first PR turns out to be half of it — and `close_session` has archived the
channel by then. Slack refuses the opening post into an archived channel, so the
idempotency key handing back the channel that used to be the ticket's home is a
dead end.

**There is no unarchive this app can call.** Not a detail of the current
implementation; it was checked:

| Call | Why not |
|---|---|
| `agents.conversations.unarchive` | Doesn't exist. Slack Code documents `create`, `archive`, `setProperties`, `setCommands`, `setView`, `listViews`, `removeView`, `getCanvas`, `setCanvasContent` — and says an archived channel "can be reopened if needed", meaning by a person in Slack |
| `conversations.unarchive` | Exists, and refuses bot tokens in so many words: *"Bot tokens (`xoxb-…`) cannot currently be used to unarchive conversations."* This app is bot-token-only |
| `admin.conversations.unarchive` | Needs an admin **user** token, and an Enterprise/Business+ plan |

Adding a long-lived `xoxp-` user token to every install, with the vault, doctor
and env plumbing that implies, is a much larger grant of authority than
reopening a channel is worth.

So **a ticket's second session gets a second channel.** `open_session` walks
parts upwards from 1 (`walkCodeChannelParts` in
[portal/lib/session-entry.ts](../portal/lib/session-entry.ts)): part 1 keys on
`caddie-mat-161`, part 2 on `caddie-mat-161-part-2`, and the first part whose
channel isn't archived is the one the session opens in. One ticket is therefore
one *live* channel at a time:

- a session opened while the ticket's channel is **open** is **refused**. The
  error names the live session (conversation id and channel) and points at
  `message_session` to add to it, or at opening without that ticket. Nothing is
  posted, registered or queued. It used to join the channel, which
  re-registered the live session's conversation and overwrote its profile,
  title and repo. On 2026-12-10 that moved an open MAT-179 session's repo
  mid-run, so its PR's reviews routed to the wrong repo. The gate is
  `gateExistingCodeChannel` in
  [portal/lib/session-entry.ts](../portal/lib/session-entry.ts), and
  `registerSessionConversation` refuses to update a row that already carries a
  seed post, as a backstop;
- a session opened after it was **closed** gets `MAT-161 (part 2)`, with the
  seed post saying so and saying that it carries none of the earlier session's
  history;
- a channel somebody unarchived by hand is found again, because the walk always
  starts at part 1 and Slack's idempotency table — not anything we store — is
  the record of which parts exist;
- after `CODE_CHANNEL_PART_LIMIT` archived parts the session falls back to a
  thread and says which channels it found, so the walk can't spin.

The part marker goes *after* the key — `MAT-161 (part 2): ...`, never
`MAT-161-2` — because `ticketFromChannelName` reads the ticket off the channel's
name for `list_sessions` and the closing report, and all of those mean the
ticket rather than which of its channels this is.

A second channel rather than a reopened one also disposes of a hazard that was
the alternative's real cost. **The channel is the conversation**
(`codeChannelExternalId`), so reusing an archived channel would have handed the
new session the closed session's conversation row — its message history, its
`branch`, and the `session_id` an inbound run resumes as a Claude session. Every
reopen would have had to remember to reset those. A new channel is a new
conversation, with nothing to reset.

### Finding the ones still open

A deliberate call needs something to prompt it, and the agent has no other way
to see a channel it has forgotten about. `list_sessions` is that: every
code-channel conversation that is still open, least recently touched first,
with the branch its work is on, how many whole days since anything happened in
it, and whether it is executing a turn right now.

| Field | Why the sweep needs it |
|---|---|
| `channel` | What `close_session` takes |
| `activeRun` | Present only while a turn is executing (`runId`, `startedAt`, `runningForMinutes`), read from the ledger rather than the conversation row. **Read it first.** Without it the report could not tell a session part-way through a long first turn from one whose container never picked it up |
| `branch` | The work's branch, as the last run observed it (`conversations.branch`) — enough to find the PR with `gh pr list --head`. `null` **together with no `activeRun`** is the interesting case: a session that never put work anywhere is one no PR-driven trigger can ever fire for. `null` *with* an `activeRun` means only that the turn hasn't ended yet, and its work may already be pushed |
| `repo` | The `owner/name` the work is on, recorded when the session was opened (`conversations.repo`). With the branch it is what routes a review comment back to this session — see [GITHUB-WEBHOOK.md](GITHUB-WEBHOOK.md). `null` means no review comment will ever reach it. Unlike `branch` this is written at open time, so it says nothing about whether the session ever ran |
| `idleDays` | Whole days since `updated_at`, floored — a threshold in days is what a sweep actually asks about |
| `persistent` | A standing session, its title starting `[PERSISTENT]` ([Persistent sessions](#persistent-sessions-persistent)). A sweep skips it whatever its idle age or PR state; `close_session` refuses it without `force` |
| `turns`, `lastActivityAt`, `ticket`, `profile`, `executor` | Context for the report |

It **decides nothing**. Whether a session is finished means reading its PR and
its last few turns, and writing the closing report; that is the agent's
judgment, and a threshold is a bad proxy for it. What the agent cannot do
without this is find out which sessions exist at all.

Two cross-checks against Slack, both of which can only narrow the list: an
archived channel is dropped (somebody already closed it), and a channel Slack
says is not a code channel is dropped (`record_type` is the authority on what
can be archived). A channel that cannot be read at all is **kept**, marked
`slackUnknown` — a transient `conversations.info` failure must not make a real
stalled session disappear from the report.

One cross-check that can only *widen* it: the ledger is asked which of the
surviving conversations has an `inbound` run still `running`, and the answer
becomes `activeRun`. This is the one thing the conversation row cannot say.
`profile`, `executor` and `branch` are all written when a run **finishes** —
`branch` from the work tree the runner observed, by `lib/session-branch.ts`'s
rule — so a session in the middle of its first turn reported all three null and
was indistinguishable from a session that never ran. Those two states call for
opposite actions (leave it alone; reopen it), and the report was being read off
`branch: null` to choose between them. A ledger that cannot be reached degrades
to the previous behaviour — no `activeRun` anywhere — rather than failing the
call.

`runningForMinutes` is elapsed time and nothing else. A cloud run sends no
progress back to the orchestrator, so there is no signal here for whether a turn
is working or wedged, and a long one is normal. The same caveat `list_runs`
carries.

The filter on `minIdleDays` is applied before Slack is asked about each channel,
so a sweep for week-old sessions doesn't spend a `conversations.info` on every
session the install has ever opened.

The rules for reading a conversation row are in
[portal/lib/session-sweep.ts](../portal/lib/session-sweep.ts), pure and tested;
the listing itself is `listSlackSessions` in
[portal/lib/sessions.ts](../portal/lib/sessions.ts).

### Messaging one that is open

The orchestrator can't speak to an open session the way a person does. Its own
posts never become turns: `slack-inbound` drops the bot's messages and
`self-posts` drops anything the harness posted, which is the guard that keeps a
channel's bootstrap out of it and must stay. And a second `open_session` for the
same ticket isn't a message either. It used to re-register the session's
conversation as if the channel were new, and is now refused (see
[Reopening a ticket's work](#reopening-a-tickets-work)).

`message_session` is the way in. It takes `conversationId` or a code `channel`
plus the `message`, and:

1. **Refuses anything that isn't an open session.** That covers no such
   conversation, a conversation that isn't a session, a channel Slack reports
   archived or not a code channel, and a session that closed itself and is
   waiting to be archived. A code-channel conversation is a session by its key.
   A thread is one only when it has a pinned profile and opens with the
   session's seed post.
2. **Claims the conversation's lane**, so the message queues behind anything
   already in line instead of racing it. A turn already running is steered or
   held and run next by the dispatcher, as any mid-turn message is. It never
   starts a second run.
3. **Posts it visibly**, headed `From <agent name>:`, top-level in the channel
   or in the session's thread. The post is recorded as a self-post, so it never
   comes back as a second copy of the turn.
4. **Queues the turn** through `handleInboundMessage` on the session's own
   external id and pinned profile, with its usual relay.

The turn runs on `orchestratorIdentity`. That is `portalIdentity`, the identity
`open_session` gives a first turn, so the trust tier is `team` and no higher. It
is marked `via: "orchestrator"`, so the session's prompt and history say
*Orchestrator, on behalf of <member>* rather than putting the words in the
member's mouth.

Only the orchestrator has it. It is an `egress` tool, which every coding and
cloud profile removes and placement refuses on `ephemeral`. It is not in the
control broker's `BROKERED_ACTIONS`, so a session can't message another session.
Code: [portal/lib/session-message.ts](../portal/lib/session-message.ts).

## How Caddie handles it

| Concern | Regular channel or DM | Code channel |
|---|---|---|
| What gets answered | Mentions in channels and group DMs; everything in a 1:1 DM | Everything, mention or not |
| Conversation key | One per thread: `slack:<channel>:<thread_ts>` | One per channel: `slack:<channel>` |
| Where the answer goes | In the thread | Top-level; in a thread only if the person replied in one |
| Delivery mode | `tool` (the agent calls `reply`) | `auto` (the run's final text is the reply) |
| Profile of a new conversation | The default profile | Settings → Slack, code channel profile |
| Session status | — | `processing` while a turn is running or held, `active` once none is |
| Mid-turn posts | — (the agent calls `reply`) | `post_update`, rarely, top-level ([Mid-turn updates](#mid-turn-updates)) |

The code is in `portal/lib/slack.ts` (events, detection, status),
`portal/lib/slack-inbound.ts` (what is answered, and where) and
`portal/lib/slack-handler.ts` (the turn and the stop button).

### Detection

A `message.session` event is an ordinary channel message — `channel_type` is
`channel` or `group` — with nothing on it marking a code channel. So Caddie
asks: `conversations.info` on the channel, and it is a code channel when
`properties.record_channel.record_type === "agent_channel"`. Slack sets that
when the channel is created and on no other kind of channel.
`properties.code_channel` is not a usable test: a new code channel has it as
`{}`.

Whether a channel is a code channel never changes, so the answer is cached in
memory. DMs are never looked up. A failed lookup is treated as a regular
channel and not cached, so the message is handled as any channel message would
be and the next one asks again.

### One conversation per channel

The channel exists for one piece of work, so it is the conversation. Every
message, top-level or threaded, is a turn of the same agent session, and a
message sent while the agent is working steers the turn in flight as it does
anywhere else (see [SESSIONS.md](SESSIONS.md)). Inbound files are kept per
channel for the same reason.

Answers are posted top-level, as Slack's code-channel guidance asks. When the
person replied in a thread, the answer goes back to that thread; the
conversation is still the channel's.

Because a thread reply joins the channel's one transcript, the agent is told
what it answers: the prompt opens with a line quoting the start of the thread's
parent message, and whether it was the agent's own (`threadContextLine` in
`portal/lib/slack-inbound.ts`). If the parent can't be read, the line still says
the message was threaded.

Threads are for side discussion of the channel's work, not for a second task.
Two sessions in one channel would share one container lane and one branch, so a
separate task gets its own session, which means its own channel or thread
elsewhere.

### Delivery: final text is the reply

Code-channel turns run with `deliveryMode: "auto"`: the orchestrator posts the
run's final text. Two reasons, either sufficient:

- The coding profile has no `reply` tool. It runs on the ephemeral executor,
  where egress capabilities are refused, so the orchestrator relays the answer
  the same way it does for any cloud conversation
  ([EXECUTORS.md](EXECUTORS.md)).
- `reply` threads by design, and a code channel wants top-level posts.

### Formatting: Markdown in, `mrkdwn` out

The agent writes Markdown. Slack's `text` field is not Markdown — it is
`mrkdwn`, where bold is one asterisk, links are `<url|label>` and headings do
not exist — so an answer posted verbatim arrives with `## What I built`,
`**bold**` and `[PR](url)` printed as their own source.

`portal/lib/slack-mrkdwn.ts` translates on the way out, called from the
transport functions in `portal/lib/slack.ts` so every outbound post gets it
rather than each of the callers remembering to. It is idempotent and never
reinterprets text that is already `mrkdwn`, which is what makes one call site
per transport function safe: the same strings also carry hand-built `mrkdwn`
like the `*[from]*` attribution and the `<url|View trace>` link.

Headings become bold lines, bullets become `•`, and a pipe table becomes a
fenced block of padded columns, because Slack has no table and a pipe table
wraps into rubble. Fenced code and inline code pass through untouched. Block
Kit `blocks` are left alone — a caller that supplies them built the layout
deliberately, and its `text` is only the notification fallback.

### Which profile a new channel runs

A new code-channel conversation starts on the **code channel profile** in
Settings → Slack (vault `SLACK_CODE_CHANNEL_PROFILE`), read per message, so a
change applies to the next new channel without a restart:

| Value | Result |
|---|---|
| Unset or empty | The install's default profile |
| `coding` | The coding sub-agent. Its profile names the `ephemeral` executor, so the install needs one configured |
| Any other profile in `agent.json` | That profile |

Profiles are never inferred from message text. This is not an exception to
that: opening a code channel is itself the person's explicit request for coding
work, so the channel's kind is the choice, not anything said in it. As with
every conversation, the profile is fixed when the conversation is created;
changing the variable affects new channels only.

The profile does not raise what the sender may do. The launcher clamps the
profile's grant to the sender's trust tier (`resolveGrant` in
`harness/src/agent/launcher.ts`), so a guest who opens a code channel runs under
the guest policy whatever grant the profile declares.

### Session status

Caddie sets the channel's status with `agents.sessions.setStatus`:
`processing` while the channel's conversation has a turn running **or held**,
and `active` only once it has neither. The call carries no `thread_ts` — in a
code channel the session is the channel, and Slack rejects one.

The status is derived in one place, `portal/lib/conversation-activity.ts`,
from holds on the conversation's turn: `handleInboundMessage` takes one for its
whole length, whichever path called it — a message in the channel,
`open_session`'s first turn, `message_session`, a review or CI turn, a held
message being drained — and a message held behind a busy lane keeps one until
it has run or been given up on. A message steered into the running turn, or
held behind it, returns at once and lets its own hold go; that changes nothing,
because the handler that owns the run still holds one. Until 2026-12-10 the
inbound handler and `open_session` kept separate bookkeeping, and a second
message in a channel whose first turn was still running cleared the spinner
for the rest of that turn. A self-closed session's archive is flushed at the
same idle moment, after the `active` write.

The holds are in memory, on `globalThis` (the Slack listeners and the control
API are bundled separately). A turn reaped as orphaned is settled idle by the
scheduler (`settleOrphanedTurn`).

Status updates are best-effort. A failed one is logged and leaves a stale
indicator; it never drops the person's message or the agent's answer.

**The status is the acknowledgement here**, so a code channel is opened `quiet`
(`portal/lib/messaging.ts`) and posts none of the progress notices a thread
gets: no "working in the container", no steer notice, no held notice. In a
thread those are the only sign a slow turn is alive; in a code channel the
spinner already says it, and a post per message is noise. What still speaks up
is a message that could not be run at all — a held turn whose lane never
freed — because that is silence rather than progress, and silence is the
failure MAT-177 is about.

### Mid-turn updates

A code channel's answer is the run's final text, relayed when the run ends, so
a long turn is otherwise silent until then. `post_update(text)`
(`harness/tools/session-update-mcp.mjs`, capability `session-update`) lets the
session say something *during* the turn — and only in its own channel:

- **The channel is the harness's, never the agent's.** The tool takes no
  channel. On a cloud run the broker substitutes `BrokerScope.sessionChannel`
  (the container only sees the placeholder `CADDIE_SESSION_CHANNEL=brokered`,
  which is how the tool knows to list itself); on a local run the launcher
  injects `CADDIE_SESSION_CHANNEL` from `AgentInput.sessionChannel`. The portal
  (`portal/lib/session-updates.ts`) then refuses any channel that isn't a
  code-channel session with a turn running.
- **Top-level, via `sendMessage`**, which records it as a self-post — so the
  event Slack sends back for it is dropped by the inbound filter instead of
  becoming a turn.
- **Never the answer.** The turn's final text is still relayed exactly as
  before. The update is recorded in the conversation as an `assistant` row
  marked `update`, rendered in later turns' history as a mid-turn update, and
  not counted as a reply.
- **Rare.** The tool description and `CODING.md` § Mid-turn allow it for
  four things: being blocked, something unexpected, a decision taken, or a PR
  opened. The one routine exception is **the code being written, just before a
  long wait** (suite, build, CI checks, a review subagent). That update goes out
  once, foreground or background, pushed or not, so the person isn't waiting
  through the test run to learn the work exists. The full rule is
  `cloud-coding-session` § When the code is written. It is never a progress
  log. At most five per turn (a "turn" being one busy stretch, steers
  included); past that it is refused.

The tool is listed only for a run that is a code-channel session. It is in the
base capabilities (so a code channel on the default, persistent profile has it
too) and removed from `cloud`, `cloud-preview` and the orchestrator-check
profiles.

## The stop button

Pressing stop sends `agent_session_stopped`. Caddie then:

1. Marks every turn in flight in that channel as stopped, so nothing it produces
   — answer or error notice — is posted.
2. Closes the channel's live session. On the `persistent` executor this ends the
   turn now.
3. Sets the channel to `active`. Slack does not move the status off
   `processing` itself; the app has to.

On the `ephemeral` executor there is no process held open *between* turns to
close, and a cloud run cannot be cancelled from the portal. It finishes in its
container and its answer is withheld. Until it does, the lane is busy — so a new
message is injected into that turn rather than starting a second run, which on a
stopped turn means it reaches an agent whose answer nobody will see. Say it
again once the channel is back to `active`. A message the lane cannot take at
all is held and runs as the next turn; it is never dropped. See
[EXECUTORS.md](EXECUTORS.md) § Lanes.

The conversation survives a stop. The next message resumes the same Claude
session, so "stop, do it this way instead" works as it does in a thread.

**Caveat:** a stopped turn's answer is withheld from Slack but still recorded in
the conversation history, because auto delivery records the assistant turn
before handing it to the channel. The agent's next turn can see an answer the
person never did.

**Caveat:** which turns were stopped is held in the portal's memory and lost on
restart. An ephemeral run stopped before a restart and finishing after it has
its answer posted.

## Setting up an existing install

A new install created from `make slack-app` already has all of this. An
existing app needs:

| Where in the app settings | Add |
|---|---|
| OAuth & Permissions, bot scopes | `code_channels:manage`, `channels:manage`, `groups:write`, `groups:write.invites`, `channels:history`, `groups:history` |
| Event Subscriptions, bot events | `message.session`, `agent_session_stopped` |
| App features | Code channels enabled (`features.code_channels.enabled` in the manifest) |

The simplest route is to paste
[portal/slack-app-manifest.yml](../portal/slack-app-manifest.yml) into the
app's App Manifest page, which sets all three. Then reinstall the app to the
workspace: new scopes take effect only after a reinstall. Set
the code channel profile in Settings → Slack if the install should not use its
default profile.

Two limits on Slack's side:

- The workspace must have Slack Code enabled for the person opening the channel.
- A Slack Connect channel cannot host a code channel.

## Not built yet

| Slack capability | API | Status |
|---|---|---|
| Caddie opening a code channel itself | `agents.conversations.create` | Built — every session opened by `open_session`. See [Opening one ourselves](#opening-one-ourselves) |
| Archiving a finished channel | `agents.conversations.archive` | Built as `close_session`, called deliberately — by the session itself when its work is done ([Closing one](#closing-one)), or by the orchestrator as the override for a session that died first. Nothing detects a PR merging, so no channel archives itself on a timer — `list_sessions` is how the orchestrator finds the ones still open |
| Context bar, including PR status | `setProperties` | Not built |
| Tabs | `setView` | Not built |
| `suspended` status (waiting on the person) | `agents.sessions.setStatus` | Not used. Caddie sets only `processing` and `active` |
