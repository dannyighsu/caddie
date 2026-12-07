# Slack Code channels

A Slack Code channel is a channel Slack creates for one piece of agent work.
Caddie treats the whole channel as one conversation: everything said in it is
for the agent, no mention needed, and every message is a turn of the same
Claude session.

Slack's own documentation: <https://docs.slack.dev/ai/slack-code/>.

## Contents

- [What Slack does](#what-slack-does)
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

## How Caddie handles it

| Concern | Regular channel or DM | Code channel |
|---|---|---|
| What gets answered | Mentions in channels and group DMs; everything in a 1:1 DM | Everything, mention or not |
| Conversation key | One per thread: `slack:<channel>:<thread_ts>` | One per channel: `slack:<channel>` |
| Where the answer goes | In the thread | Top-level; in a thread only if the person replied in one |
| Delivery mode | `tool` (the agent calls `reply`) | `auto` (the run's final text is the reply) |
| Profile of a new conversation | The default profile | `SLACK_CODE_CHANNEL_PROFILE` |
| Session status | — | `processing` at turn start, `active` at turn end |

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

A new code-channel conversation starts on `SLACK_CODE_CHANNEL_PROFILE`, set in
`portal/.env`:

```bash
SLACK_CODE_CHANNEL_PROFILE=coding
```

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
`processing` when a turn starts, `active` when it ends. A steer joins the turn
in flight, so the channel goes back to `active` only when that turn's work is
done. The call carries no `thread_ts` — in a code channel the session is the
channel, and Slack rejects one.

Status updates are best-effort. A failed one is logged and leaves a stale
indicator; it never drops the person's message or the agent's answer.

## The stop button

Pressing stop sends `agent_session_stopped`. Caddie then:

1. Marks every turn in flight in that channel as stopped, so nothing it produces
   — answer, error notice or status change — is posted.
2. Closes the channel's live session. On the `persistent` executor this ends the
   turn now.
3. Sets the channel to `active`. Slack does not move the status off
   `processing` itself; the app has to.

On the `ephemeral` executor there is no held-open process to close, and a cloud
run cannot be cancelled from the portal. It finishes in its container and its
answer is withheld. Until it does, the lane is busy, so a new message gets
"your earlier turn is still running" rather than a second run.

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
| OAuth & Permissions, bot scopes | `code_channels:manage`, `channels:history`, `groups:history` |
| Event Subscriptions, bot events | `message.session`, `agent_session_stopped` |
| App features | Code channels enabled (`features.code_channels.enabled` in the manifest) |

The simplest route is to paste
[portal/slack-app-manifest.yml](../portal/slack-app-manifest.yml) into the
app's App Manifest page, which sets all three. Then reinstall the app to the
workspace: new scopes take effect only after a reinstall. Set
`SLACK_CODE_CHANNEL_PROFILE` if the install should not use its default profile,
and restart the portal.

Two limits on Slack's side:

- The workspace must have Slack Code enabled for the person opening the channel.
- A Slack Connect channel cannot host a code channel.

## Not built yet

| Slack capability | API | Status |
|---|---|---|
| Caddie opening a code channel itself, e.g. from a mention elsewhere | `agents.conversations.create` | Not built. Needs a decision on what triggers it |
| Archiving a finished channel | `agents.conversations.archive` | Not built. Slack does not archive code channels automatically, so they accumulate until someone archives them by hand |
| Context bar, including PR status | `setProperties` | Not built |
| Tabs | `setView` | Not built |
| `suspended` status (waiting on the person) | `agents.sessions.setStatus` | Not used. Caddie sets only `processing` and `active` |
