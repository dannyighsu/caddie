#!/usr/bin/env node

/**
 * Egress MCP Server
 *
 * MCP server for outbound messaging — Slack, email, etc.
 * Proxies through the Caddie control API (/api/control).
 *
 * Env:
 *   PORTAL_URL — Base URL for the portal control API (default: http://localhost:3000)
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { readWorkspaceFile } from "./workspace-file.mjs";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
// The agent's working directory, injected by the launcher. File attachments
// must resolve inside it, so the tool can't be used to post arbitrary files
// off the host.
const WORKSPACE = process.env.CADDIE_WORKSPACE || process.cwd();
// Upload bytes travel as base64 JSON through the control API; keep it sane.
const MAX_FILE_BYTES = 25 * 1024 * 1024;

const server = new Server(
  { name: "egress", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

// --- Tool definitions ---

const tools = [
  {
    name: "post_to_slack",
    description:
      "Post an EXTRA message to Slack — for intermediate updates, side-channel notifications, or surfacing something to a Slack channel that is NOT the user's reply. " +
      "DO NOT use this for your final response or summary: the system automatically delivers your final output to the originating channel (which may not even be Slack). " +
      "Calling this with your final summary will cause duplicate messages. " +
      "Legitimate uses: posting a long-running task progress update, alerting a different Slack channel about an event, or proactively raising an issue in Slack while the user is interacting via another channel. " +
      "Messages support Slack mrkdwn formatting (*bold*, _italic_, `code`, >quotes, <url|text> links). " +
      "For a rich layout (header, fields, a divider, context lines, a monospace table in a section), pass `blocks`: an array of Block Kit blocks. " +
      "`message` is still required and becomes the notification fallback text Slack shows in push notifications and anywhere blocks can't render, so write it as a readable plain-text version of the same content. " +
      "Blocks can't be combined with filePath. " +
      "To ask for structured input, send a form, which is a legitimate use even in the conversation you're handling (pass its threadTs): `input` blocks for the fields, then an `actions` block with a submit button. Inputs in `input` blocks send nothing until the button is clicked, while anything interactive in an `actions` block submits the moment it's used, so a select there is only for a single-question form. " +
      "Give blocks and elements stable block_id and action_id values. A submit closes the form, so it takes one answer, and the answer comes back to you later as a new message in that thread starting \"[Slack form response]\", from whoever clicked. Link buttons aren't responses. " +
      "To share a file (a PDF report, a CSV, an image), pass filePath: the file is uploaded into the channel and `message` becomes the text that introduces it. " +
      "Readers can't reach your workspace, so attach the file rather than linking to its path. " +
      "Sharing a file in a public channel the bot isn't in makes it join that channel first.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "The message to post.",
        },
        from: {
          type: "string",
          description:
            "Attribution label. Message will be formatted as **[from]** message.",
        },
        channel: {
          type: "string",
          description:
            "Slack channel ID to post to. Omit to use the default channel.",
        },
        threadTs: {
          type: "string",
          description:
            "Thread timestamp to reply in. Omit to post as a new message.",
        },
        filePath: {
          type: "string",
          description:
            "Path of a file to attach, relative to your working directory (e.g. runs/2026-09/29_tuesday/artifacts/report.pdf). Must be inside your working directory; max 25 MB.",
        },
        fileTitle: {
          type: "string",
          description: "Display title for the attached file. Defaults to its filename.",
        },
        blocks: {
          type: "array",
          items: { type: "object" },
          description:
            "Block Kit blocks for a rich layout, e.g. [{\"type\":\"header\",\"text\":{\"type\":\"plain_text\",\"text\":\"Usage\"}}]. Max 50; each entry needs a \"type\". A JSON string of the array is also accepted. Omit for a plain mrkdwn post.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "list_slack_channels",
    description:
      "List the Slack channels in the workspace — use this to resolve a channel by NAME into the channel ID that post_to_slack takes, or to check whether posting somewhere will work at all. " +
      "Each result has: id, name, isPrivate, isMember, isArchived, canPost, and (when Slack reports them) numMembers, topic, purpose. " +
      "canPost is the one that decides success — NOT isMember: the bot can post to public channels it hasn't joined, so isMember:false with canPost:true is normal. Postable channels are listed first. " +
      "Pass nameFilter to search by substring instead of pulling the whole workspace.",
    inputSchema: {
      type: "object",
      properties: {
        nameFilter: {
          type: "string",
          description:
            "Case-insensitive substring to match against channel names, e.g. 'eng' matches 'engineering'. Omit to list everything.",
        },
        types: {
          type: "string",
          description:
            "Slack conversation types to include, comma-separated: public_channel, private_channel, mpim, im. Defaults to 'public_channel,private_channel'.",
        },
        includeArchived: {
          type: "boolean",
          description:
            "Include archived channels. Defaults to false — archived channels cannot be posted to.",
        },
        limit: {
          type: "number",
          description:
            "Maximum channels to return after filtering. Defaults to 200. Narrow with nameFilter rather than raising this.",
        },
      },
    },
  },
  {
    name: "open_session",
    description:
      "Start a CODING SESSION in its own Slack Code channel — a separate agent session, on a repo, in a cloud container, that the person then talks to directly there. " +
      "THIS IS THE DEFAULT for any coding task that makes actual changes to a git repository (fix this bug, add this test, refactor that module, change your own prompting), not an option to weigh up. The only work you do yourself instead is work that needs a headed browser, or credentials/local state that exist only on this machine. Reading a repo to answer a question is not change-making and stays here (repo-mount). " +
      "The session is a sub-agent: it has no calendar, no email, no Notion and no memory of this conversation — it gets the `task` text and the repo's own conventions, nothing else. So write `task` as a standalone brief: name the repo, the branch or issue, what done looks like, and anything you already ruled out. " +
      "WHERE IT OPENS: a Slack Code channel of its own, which needs no @mention and shows the session's status — named for the ticket when the work has one (e.g. `MAT-161: Broker the control API`) and for the task when it doesn't. `codeChannel: false` puts it in a thread next to this conversation instead; Slack refusing to create a channel also falls back to a thread, and the tool result says why. Either way it is a NEW place, not this conversation. Tell the person where it went, and that the session's own replies land there. " +
      "Its first turn starts immediately and can take several minutes, so this returns as soon as the thread exists — do not wait for a result here, and do not open a second session for the same task. " +
      "A session's filesystem does not survive the container sleeping, so its state lives on a pushed branch; expect it to say so when it re-clones. " +
      "STANDING SESSIONS: for a recurring job that sends each run's work into one long-lived session (via message_session), pass `persistent: true`, which starts the session's title and channel name with `[PERSISTENT]` (a title you start with it yourself does the same). A persistent session is never auto-closed: its merge turns settle the ticket and keep it open for the next task, and close_session refuses it without `force`.",
    inputSchema: {
      type: "object",
      properties: {
        task: {
          type: "string",
          description:
            "The standalone brief for the session: the repo, the task, what done looks like. This is both the thread's opening post and the session's first turn. " +
            "Cite related tickets freely in the body — they are read as background, not as this session's identity. Only the brief's FIRST LINE (and `title`) is looked at for a ticket, so if the work itself has a ticket, either open with it or pass `ticket` explicitly.",
        },
        profile: {
          type: "string",
          description:
            "The profile to pin the thread to. Defaults to 'coding'. Must be declared in agent.json — an undeclared name is refused rather than silently running the base configuration.",
        },
        channel: {
          type: "string",
          description:
            "Slack channel ID to open the thread in. Defaults to the channel of the conversation you're handling, and then to the configured default channel. In a channel (not a DM) the person must mention the bot for their replies to reach the session; the opening post says so.",
        },
        title: {
          type: "string",
          description: "Title for the session's conversation in the portal, and the code channel's name after the ticket. Defaults to a summary of the task.",
        },
        ticket: {
          type: "string",
          description:
            "The ticket the work belongs to, e.g. 'MAT-161'. It names the session's code channel and makes one ticket mean one LIVE channel: a session opened for a ticket whose channel still holds a live session is REFUSED, naming that session (use message_session to add to it, or open without the ticket if it is separate work), and one opened after that channel was closed gets the ticket's next channel ('MAT-161 (part 2)') — a new session with its own branch, not the old one resumed. So reopening work on a ticket is fine; just say which ticket. Every session gets a channel either way, so there is nothing to gain by inventing one — NEVER fabricate a ticket id here; a made-up key points at an issue that doesn't exist. Omit it for ad-hoc work and the channel is named for the task. " +
            "PASS IT EXPLICITLY whenever the brief cites other tickets as background: only the `title` and the brief's FIRST LINE are scanned for a ticket, so a key appearing further down the body is treated as a citation of related work and ignored — which is what you want, and which means a ticket mentioned only in the body will NOT be picked up.",
        },
        repo: {
          type: "string",
          description:
            "The repo the work is on, as 'owner/name' (e.g. 'MatildaAI/matilda'); a GitHub URL is accepted too. Recorded on the session next to its branch, which is what lets a review comment on its pull request come back to it as a turn — so a session opened without this hears nothing when its PR is reviewed. Pass it whenever the brief names one repo. Leave unset for work that spans several, or none.",
        },
        codeChannel: {
          type: "boolean",
          description:
            "Override where it opens. A code channel is the default, so the useful value is false: a thread next to this conversation instead. Leave unset unless you have a reason.",
        },
        persistent: {
          type: "boolean",
          description:
            "Open a STANDING session that is never auto-closed — for a recurring job (e.g. a nightly one) that sends each run's work into this one session with message_session, each run producing its own PR. A merged PR then ends that task but not the session, and close_session refuses it without `force`. It is recorded as a `[PERSISTENT]` prefix on the title and channel name — the title is the flag, so a title you start with `[PERSISTENT]` does the same. Leave unset for ordinary one-task sessions.",
        },
      },
      required: ["task"],
    },
  },
  {
    name: "close_session",
    description:
      "Close a finished coding session's Slack Code channel: post a closing report and archive the channel. " +
      "THE OVERRIDE, NOT THE NORMAL PATH: a session closes itself when its work is done — it is the one that knows, having pushed the branch and read the checks — so an open channel usually means a session that has not finished, and the right thing to do about one is nothing. " +
      "Use this for a session that died without closing itself: the no-branch-and-no-activeRun case `list_sessions` surfaces, or one whose work you have checked and found delivered while its channel sat open anyway. " +
      "Use it when the work is genuinely done and delivered (the PR is merged, or the person says it's finished) — archiving a channel whose work is still going strands it, and a session mid-turn is still working. " +
      "Only for a code channel, which is every session that got one; a session that fell back to a thread has nothing to archive. " +
      "Archiving is the end of that channel as far as this app is concerned — it cannot reopen one (Slack only unarchives for a user token). The history stays readable in Slack, and work that starts again on the same ticket later opens that ticket's next channel ('MAT-161 (part 2)') as a new session. So close when the work is done, not to tidy up something you might come back to this afternoon. " +
      "PERSISTENT SESSIONS (`persistent: true` in list_sessions; a title starting `[PERSISTENT]`) are standing sessions for recurring jobs and are REFUSED here, whatever their PR state or idle age — a sweep skips them. Pass `force: true` only when a person has explicitly asked for that session to be closed.",
    inputSchema: {
      type: "object",
      properties: {
        channel: {
          type: "string",
          description: "The code channel's id, as returned when the session was opened.",
        },
        summary: {
          type: "string",
          description:
            "The closing report, posted in the channel before it is archived and shared back as a reply on the message that asked for the session. A few lines: what was delivered, and where (the PR).",
        },
        force: {
          type: "boolean",
          description:
            "Close a PERSISTENT session anyway. Without it a persistent session is refused and nothing is posted. Only for a close a person explicitly asked for — never from a sweep or because a PR merged.",
        },
      },
      required: ["channel"],
    },
  },
  {
    name: "list_sessions",
    description:
      "List the CODING SESSIONS whose Slack Code channels are still open — the sessions you have opened and not closed. " +
      "Slack never archives a code channel itself and closing is a deliberate call — the session's own, normally — so a session that died before it could close itself sits in everyone's sidebar until something notices; this is how you find out which ones exist. " +
      "Each result has: channel (what close_session takes), channelName, ticket, conversationId, title, profile, executor, repo, branch, persistent, turns, createdAt, lastActivityAt and idleDays. " +
      "`persistent: true` is a standing session for a recurring job (its title starts `[PERSISTENT]`): it is meant to stay open across merged PRs and long idle gaps, so never treat it as finished or dead, and never close it in a sweep — close_session refuses it without `force`. " +
      "**Read `activeRun` before anything else.** When it is present the session is executing a turn right now (`runId`, `startedAt`, `runningForMinutes`), and `profile`/`executor`/`branch` may still be null simply because all three are written when a run finishes — so a session mid-first-turn looks exactly like one that never started. A session with `activeRun` is working: do not call it dead, do not reopen it, and do not archive it. `runningForMinutes` is elapsed time only — a cloud run reports no progress home, so a long turn is normal and is never by itself evidence of a hang. " +
      "`branch` is next: a session with a branch has work you can look up a PR for (`gh pr list --head <branch>`). `branch: null` AND no `activeRun` is the case nothing else will ever catch — a session that put work nowhere and is not working now. Note the branch is recorded when a turn ends, so a running session's work may already be pushed under a branch this does not yet name; check the remote (`git ls-remote --heads <remote>`) before concluding nothing was produced. " +
      "This decides nothing — whether a session is finished means reading its PR and its last turns, and that is yours to judge. A session whose channel could not be read is still listed, marked `slackUnknown`, so a transient Slack failure never hides a stalled session. " +
      "Only code channels appear: a session opened in a thread has no channel to archive.",
    inputSchema: {
      type: "object",
      properties: {
        minIdleDays: {
          type: "number",
          description:
            "Only report sessions nothing has touched for at least this many whole days. Defaults to 0 (every open session). Use e.g. 7 for a sweep of stalled ones.",
        },
        includeArchived: {
          type: "boolean",
          description:
            "Include channels that are already archived. Defaults to false — an archived code channel is a session somebody already closed.",
        },
      },
    },
  },
  {
    name: "message_session",
    description:
      "Send a message into a CODING SESSION that is already open, as that session's next turn — to add a related task to it, correct it, or redirect it. " +
      "THIS IS THE ONLY WAY TO TALK TO AN OPEN SESSION. post_to_slack into its channel shows up there but the session never hears it (its own posts are not turns), and open_session again for the same ticket is refused while its session is open. " +
      "Name the session by `conversationId` or by its code `channel`, both as list_sessions and open_session report them. Closed or archived sessions, and anything that is not a session, are refused with the reason. " +
      "The message is posted visibly into the session's channel (or thread), headed 'From <your name>:', so the person there sees what you said, and it runs as a turn on your behalf at the same team trust as a team member's own message in that channel. " +
      "If the session is mid-turn the message is folded into that turn or runs right after it; it never starts a second run. " +
      "Returns as soon as it is queued. The session answers in its own channel, not here — so don't wait for a result, and tell the person where the answer will land. " +
      "Like open_session's `task`, write it as a standalone instruction: the session has no memory of this conversation.",
    inputSchema: {
      type: "object",
      properties: {
        conversationId: {
          type: "string",
          description: "The session's conversation id (list_sessions' `conversationId`, or open_session's result).",
        },
        channel: {
          type: "string",
          description: "Or the session's code channel id (list_sessions' `channel`). Pass one of the two.",
        },
        message: {
          type: "string",
          description: "What to tell the session. Becomes its next turn, verbatim, and is posted visibly into its channel.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "schedule_reminder",
    description:
      "Schedule a one-shot notification (reminder) to be sent at a specific time. " +
      "USE THIS for any reminder request like 'remind me at 3pm', 'send me a notification tomorrow morning', etc. " +
      "DO NOT use Claude Code's built-in CronCreate or any other scheduling tool — those are blocked. " +
      "By default the reminder is delivered on the same channel the user contacted you on (use the originChannel context).",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "The reminder message to send when the time arrives.",
        },
        scheduledFor: {
          type: "string",
          description:
            "ISO 8601 timestamp for when the reminder should fire (e.g., '2026-04-09T20:00:00-07:00'). MUST be a fully qualified timestamp with timezone offset.",
        },
        from: {
          type: "string",
          description: "Optional attribution label (e.g. your name).",
        },
        notificationChannel: {
          type: "string",
          enum: ["slack", "telegram", "email"],
          description:
            "Channel to deliver the reminder on. Default is 'slack'. Set to match the originChannel from your run context, or override only if the user explicitly asked for a different channel.",
        },
        notificationRecipient: {
          type: "string",
          description:
            "Optional channel-specific recipient override (Slack channel ID, Telegram chat ID, or email address). Omit to use the configured default for the channel.",
        },
        subject: {
          type: "string",
          description:
            "Email subject line (only used when notificationChannel is 'email').",
        },
      },
      required: ["message", "scheduledFor"],
    },
  },
  {
    name: "schedule_recurring",
    description:
      "Create a recurring scheduled job on a cron schedule. " +
      "USE THIS for any recurring task request like 'every weekday at 9am', 'every hour', etc. " +
      "DO NOT use Claude Code's built-in CronCreate — that is blocked. " +
      "Two kinds, chosen with `type`: an agent run (default — each tick is a full agent turn, driven by `prompt`), " +
      "or a shell command (`type: \"command\"` — each tick runs `command`, and only a tick that PRINTS something " +
      "costs anything further). Use `type: \"command\"` for frequent polling: a 5-minute poller written as an agent " +
      "run is ~130 agent turns a day, while as a command job it is 130 cheap subprocesses and an agent turn only when " +
      "there is actually something to handle. " +
      "Notifications/results are delivered to the configured notificationChannel (defaults to slack).",
    inputSchema: {
      type: "object",
      properties: {
        type: {
          type: "string",
          enum: ["agent", "command"],
          description:
            "What each tick does. 'agent' (default) launches a full agent run with `prompt`. 'command' runs `command` in a shell and only escalates if it wrote to stdout — see `onOutput`.",
        },
        command: {
          type: "string",
          description:
            "For type 'command': the shell command line to run each tick. A full command line, so pipes, && and redirection work (e.g. 'git pull -q && python3 scripts/poll.py'). Required for a command job.",
        },
        cwd: {
          type: "string",
          description:
            "For type 'command': workspace-relative working directory (e.g. 'mounts/library'). Defaults to the workspace root. Must stay inside the workspace. Note that repo mounts expire and are swept, so a command job pointed at one will start failing once it is gone — prefer a directory that persists.",
        },
        onOutput: {
          type: "string",
          enum: ["run", "notify", "ignore"],
          description:
            "For type 'command': what a tick that printed to stdout does. 'run' (default) launches an agent run with the output appended to `prompt`; 'notify' sends the output to the notification channel; 'ignore' only logs it. Stdout that is empty ALWAYS does nothing. A non-zero exit is reported as a job failure either way.",
        },
        commandTimeoutMs: {
          type: "number",
          description:
            "For type 'command': wall-clock limit per tick in milliseconds. Defaults to 60000, maximum 600000. The command (and anything it spawned) is killed if it overruns, and the tick is reported as a failure.",
        },
        commandEnv: {
          type: "array",
          items: { type: "string" },
          description:
            "For type 'command': NAMES of environment variables to forward to the command (e.g. ['GRANOLA_API_KEY']). Pass names, never values. Nothing beyond PATH/HOME/LANG/TZ is forwarded unless named here.",
        },
        profile: {
          type: "string",
          description:
            "Named run variant from agent.json's profiles — currently only 'extended' (a higher turn limit, for long research jobs). NOT a skill name: to run a skill, put its invocation in `prompt`. Omit for the default configuration.",
        },
        cron: {
          type: "string",
          description:
            "Cron expression: 'minute hour day-of-month month day-of-week'. Examples: '0 9 * * 1-5' (weekdays 9am), '0,30 * * * *' (every 30 min), '0 9 * * 2' (Tuesdays 9am).",
        },
        prompt: {
          type: "string",
          description:
            "The prompt/instruction the agent receives each time the job fires. Required for type 'agent', and for type 'command' with onOutput 'run' (where the command's output is appended to it).",
        },
        description: {
          type: "string",
          description: "Human-readable description of what this schedule does.",
        },
        notificationChannel: {
          type: "string",
          enum: ["slack", "telegram", "email"],
          description: "Channel to deliver results/failure notifications on. Defaults to 'slack'.",
        },
        notificationRecipient: {
          type: "string",
          description: "Optional channel-specific recipient override. Worth setting explicitly when the job's failures matter: without it, Slack delivery depends on a default channel being configured, and failure alerts fall back to the owner's email.",
        },
      },
      required: ["cron"],
    },
  },
  {
    name: "schedule_oneshot_run",
    description:
      "Schedule a one-time agent run at a specific future time (different from schedule_reminder — this RUNS the agent, not just sends a notification). " +
      "Use this only when the user wants the agent to actually do work at a future time, not just receive a reminder.",
    inputSchema: {
      type: "object",
      properties: {
        profile: {
          type: "string",
          description:
            "Named run variant from agent.json's profiles — currently only 'extended'. NOT a skill name. Omit for the default configuration.",
        },
        prompt: {
          type: "string",
          description: "Prompt the agent receives when it runs.",
        },
        scheduledFor: {
          type: "string",
          description:
            "ISO 8601 timestamp with timezone offset (e.g., '2026-04-09T15:00:00-07:00').",
        },
        description: {
          type: "string",
          description: "Human-readable description.",
        },
        notificationChannel: {
          type: "string",
          enum: ["slack", "telegram", "email"],
          description: "Channel for results/failure notifications.",
        },
        notificationRecipient: {
          type: "string",
          description: "Optional channel-specific recipient override. Worth setting explicitly when the job's failures matter: without it, Slack delivery depends on a default channel being configured, and failure alerts fall back to the owner's email.",
        },
      },
      required: ["prompt", "scheduledFor"],
    },
  },
  {
    name: "list_schedules",
    description: "List all currently scheduled jobs. Returns the job ID, cron, next run time, and description for each.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "update_schedule",
    description:
      "Update an existing scheduled job. Only the fields you provide will be changed; everything else stays the same. " +
      "Use list_schedules first to find the job ID.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "The job ID to update.",
        },
        cron: {
          type: "string",
          description: "New cron expression. Omit to keep the current schedule.",
        },
        prompt: {
          type: "string",
          description: "New prompt/instruction. Omit to keep the current prompt.",
        },
        command: {
          type: "string",
          description: "Command-job only: new shell command line. Omit to keep the current one.",
        },
        cwd: {
          type: "string",
          description: "Command-job only: new workspace-relative working directory.",
        },
        onOutput: {
          type: "string",
          enum: ["run", "notify", "ignore"],
          description: "Command-job only: new handling for a tick that printed output.",
        },
        commandTimeoutMs: {
          type: "number",
          description: "Command-job only: new per-tick wall-clock limit in milliseconds.",
        },
        commandEnv: {
          type: "array",
          items: { type: "string" },
          description: "Command-job only: new list of environment variable NAMES to forward. Replaces the existing list.",
        },
        description: {
          type: "string",
          description: "New human-readable description.",
        },
        profile: {
          type: "string",
          description: "New profile/skill variant.",
        },
        notificationChannel: {
          type: "string",
          enum: ["slack", "telegram", "email"],
          description: "New notification channel.",
        },
        notificationRecipient: {
          type: "string",
          description: "New channel-specific recipient override.",
        },
      },
      required: ["jobId"],
    },
  },
  {
    name: "delete_schedule",
    description: "Delete a scheduled job by its job ID. Use list_schedules first to find the right ID.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: {
          type: "string",
          description: "The job ID to delete.",
        },
      },
      required: ["jobId"],
    },
  },
];

// --- Tool handlers ---

async function handlePostToSlack(args) {
  const { message, from, channel, threadTs, filePath, fileTitle, blocks } = args;

  let file;
  if (filePath) {
    const { filename, data } = await readWorkspaceFile(WORKSPACE, filePath, MAX_FILE_BYTES);
    file = {
      filename,
      contentBase64: data.toString("base64"),
      ...(fileTitle && { title: fileTitle }),
    };
  }

  // If this run was created by one of the agent's own tasks, its source-task
  // facts arrive via CADDIE_THREAD_CONTEXT (inherited from the run env, set
  // only for scheduled/triggered runs). Forward them so a reply in the posted
  // Slack thread can be traced back to the task (mirrors the send_email path).
  let threadContext;
  const rawCtx = process.env.CADDIE_THREAD_CONTEXT;
  if (rawCtx) {
    try { threadContext = JSON.parse(rawCtx); } catch { /* ignore malformed */ }
  }

  const body = {
    action: "notify",
    channel: "slack",
    message,
    ...(from && { from }),
    ...(channel && { slackChannel: channel }),
    ...(threadTs && { threadTs }),
    ...(file && { file }),
    ...(blocks !== undefined && { blocks }),
    ...(threadContext && { threadContext }),
  };

  const res = await fetch(`${PORTAL_URL}/api/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  const result = await res.json();

  if (!result.success) {
    return {
      content: [{ type: "text", text: `Failed to post: ${result.error}` }],
      isError: true,
    };
  }

  return {
    content: [
      {
        type: "text",
        text: file
          ? `Posted to Slack with ${file.filename} attached.`
          : blocks
            ? "Block Kit message posted to Slack."
            : "Message posted to Slack.",
      },
    ],
  };
}

async function handleListSlackChannels(args) {
  const { nameFilter, types, includeArchived, limit } = args;

  const res = await fetch(`${PORTAL_URL}/api/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      action: "list_slack_channels",
      ...(nameFilter && { nameFilter }),
      ...(types && { types }),
      ...(includeArchived !== undefined && { includeArchived }),
      ...(limit !== undefined && { limit }),
    }),
  });

  const result = await res.json();

  if (!result.success) {
    return {
      content: [{ type: "text", text: `Failed to list channels: ${result.error}` }],
      isError: true,
    };
  }

  const channels = result.channels ?? [];
  if (channels.length === 0) {
    return {
      content: [
        {
          type: "text",
          text: nameFilter
            ? `No channels matched "${nameFilter}". The bot only sees public channels plus private ones it belongs to.`
            : "No channels visible to the bot.",
        },
      ],
    };
  }

  // Note truncation explicitly: without it, "not in the list" reads as
  // "doesn't exist" when it really means "we stopped paging".
  const note = result.truncated
    ? "\n\n(Results truncated — narrow with nameFilter or raise limit.)"
    : "";

  return {
    content: [
      {
        type: "text",
        text: `${channels.length} channel(s):\n${JSON.stringify(channels, null, 2)}${note}`,
      },
    ],
  };
}

// --- Schedule tool handlers ---

async function callControl(body) {
  const res = await fetch(`${PORTAL_URL}/api/control`, {
    method: body.action ? "POST" : "GET",
    headers: { "Content-Type": "application/json" },
    body: body.action ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

function formatControlResponse(result, successMessage) {
  if (!result.success) {
    return {
      content: [{ type: "text", text: `Failed: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `${successMessage}\n${JSON.stringify(result, null, 2)}`,
      },
    ],
  };
}

async function handleScheduleReminder(args) {
  const result = await callControl({
    action: "notify",
    message: args.message,
    scheduledFor: args.scheduledFor,
    ...(args.from && { from: args.from }),
    ...(args.notificationChannel && { notificationChannel: args.notificationChannel }),
    ...(args.notificationRecipient && { notificationRecipient: args.notificationRecipient }),
    ...(args.subject && { subject: args.subject }),
  });
  return formatControlResponse(result, "Reminder scheduled.");
}

async function handleScheduleRecurring(args) {
  const result = await callControl({
    action: "schedule",
    cron: args.cron,
    prompt: args.prompt,
    ...(args.type && { type: args.type }),
    ...(args.command && { command: args.command }),
    ...(args.cwd && { cwd: args.cwd }),
    ...(args.onOutput && { onOutput: args.onOutput }),
    ...(args.commandTimeoutMs && { commandTimeoutMs: args.commandTimeoutMs }),
    ...(args.commandEnv && { commandEnv: args.commandEnv }),
    ...(args.profile && { profile: args.profile }),
    ...(args.description && { description: args.description }),
    ...(args.notificationChannel && { notificationChannel: args.notificationChannel }),
    ...(args.notificationRecipient && { notificationRecipient: args.notificationRecipient }),
  });
  return formatControlResponse(result, "Recurring schedule created.");
}

async function handleScheduleOneshotRun(args) {
  const result = await callControl({
    action: "run",
    prompt: args.prompt,
    scheduledFor: args.scheduledFor,
    ...(args.profile && { profile: args.profile }),
    ...(args.description && { description: args.description }),
    ...(args.notificationChannel && { notificationChannel: args.notificationChannel }),
    ...(args.notificationRecipient && { notificationRecipient: args.notificationRecipient }),
  });
  return formatControlResponse(result, "One-shot run scheduled.");
}

async function handleListSchedules() {
  const res = await fetch(`${PORTAL_URL}/api/control`, { method: "GET" });
  const result = await res.json();
  return {
    content: [
      {
        type: "text",
        text: `Scheduled jobs:\n${JSON.stringify(result, null, 2)}`,
      },
    ],
  };
}

async function handleUpdateSchedule(args) {
  const result = await callControl({
    action: "update_schedule",
    jobId: args.jobId,
    ...(args.cron && { cron: args.cron }),
    ...(args.prompt && { prompt: args.prompt }),
    ...(args.command && { command: args.command }),
    ...(args.cwd && { cwd: args.cwd }),
    ...(args.onOutput && { onOutput: args.onOutput }),
    ...(args.commandTimeoutMs && { commandTimeoutMs: args.commandTimeoutMs }),
    ...(args.commandEnv && { commandEnv: args.commandEnv }),
    ...(args.description && { description: args.description }),
    ...(args.profile && { profile: args.profile }),
    ...(args.notificationChannel && { notificationChannel: args.notificationChannel }),
    ...(args.notificationRecipient && { notificationRecipient: args.notificationRecipient }),
  });
  return formatControlResponse(result, `Updated job ${args.jobId}.`);
}

async function handleDeleteSchedule(args) {
  const result = await callControl({
    action: "schedule",
    jobId: args.jobId,
  });
  return formatControlResponse(result, `Deleted job ${args.jobId}.`);
}

/**
 * Open a coding session in its own Slack thread.
 *
 * The channel defaults to the one this run is already talking in, read from
 * CADDIE_REPLY_TARGET — injected by the harness, never agent-supplied — so a
 * session opens next to the conversation that asked for it without the model
 * having to know, or be able to choose, where that is.
 */
function currentSlackTarget() {
  try {
    const target = JSON.parse(process.env.CADDIE_REPLY_TARGET || "{}");
    return target?.slack ?? {};
  } catch {
    return {};
  }
}

async function handleOpenSession(args) {
  const current = currentSlackTarget();
  const channel = args.channel || current.channel;
  // The message this run is answering becomes the new channel's origin, which is
  // how the person who asked gets added to it, what Slack quotes into the new
  // channel as its context, and where the eventual closing report is shared
  // back. Only when the session opens next to that conversation — an explicit
  // `channel` is somewhere else.
  //
  // `messageTs` is the message itself; `threadTs` is the thread it sits in,
  // which for a session asked for *inside* a thread is some earlier, unrelated
  // message — so the new channel opened quoting that one as the request and the
  // session's own brief read as a reply to something it had nothing to do with
  // (reported 2026-12-08). Fall back to the thread only when Slack sent no
  // message ts, where the thread's parent is the only handle there is.
  const originMessageTs =
    !args.channel && current.channel ? current.messageTs || current.threadTs : undefined;
  const result = await callControl({
    action: "open_session",
    task: args.task,
    profile: args.profile || "coding",
    ...(channel && { slackChannel: channel }),
    ...(args.title && { title: args.title }),
    ...(args.ticket && { ticket: args.ticket }),
    ...(args.repo && { repo: args.repo }),
    ...(args.codeChannel !== undefined && { codeChannel: args.codeChannel }),
    ...(args.persistent === true && { persistent: true }),
    ...(originMessageTs && { originMessageTs }),
  });
  if (!result.success) {
    return {
      content: [{ type: "text", text: `Could not open the session: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  const mention = result.requiresMention
    ? " Replies there must mention the bot, since it's a channel rather than a DM."
    : "";
  const where =
    result.kind === "code-channel"
      ? `Session opened on profile "${result.profile}" (${result.executor}) in its own Slack Code channel ` +
        `${result.channel} — "${result.channelName}". Every message there is a turn, no mention needed.` +
        (result.inviteProblem ? ` WARNING: ${result.inviteProblem} Tell them.` : "")
      : `Session opened on profile "${result.profile}" (${result.executor}) in channel ${result.channel}, ` +
        `thread ${result.threadTs}.${mention}` +
        (result.fellBackToThread
          ? ` It wanted a code channel of its own and couldn't have one: ${result.fellBackToThread}. Say so rather than hiding it.`
          : "");
  return {
    content: [
      {
        type: "text",
        text:
          `${where} Its first turn is running now and will post its own result there.\n` +
          JSON.stringify(result, null, 2),
      },
    ],
  };
}

/** Archive a finished session's code channel, with its closing report as the summary. */
async function handleCloseSession(args) {
  const result = await callControl({
    action: "close_session",
    slackChannel: args.channel,
    ...(args.summary && { summary: args.summary }),
    ...(args.force === true && { force: true }),
  });
  if (!result.success) {
    return {
      content: [
        {
          type: "text",
          text:
            `Could not close the session: ${result.error ?? "unknown error"}` +
            (result.persistent ? " Leave it open unless a person asked for this close." : "") +
            (result.summaryPosted ? " The closing report was posted, so the channel is still open with it in." : ""),
        },
      ],
      isError: true,
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `Code channel ${args.channel} archived${result.summaryPosted ? " with the closing report as its summary" : ""}.`,
      },
    ],
  };
}

/** Queue a message as an open session's next turn. */
async function handleMessageSession(args) {
  if (!args.conversationId && !args.channel) {
    return {
      content: [{ type: "text", text: "Say which session: pass conversationId or channel (list_sessions has both)." }],
      isError: true,
    };
  }
  const result = await callControl({
    action: "message_session",
    message: args.message,
    ...(args.conversationId && { conversationId: args.conversationId }),
    ...(args.channel && { slackChannel: args.channel }),
  });
  if (!result.success) {
    return {
      content: [{ type: "text", text: `Could not message the session: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  const where = result.kind === "thread" ? `its thread in ${result.channel}` : `its code channel ${result.channel}`;
  return {
    content: [
      {
        type: "text",
        text:
          `Message posted in ${where} and queued as the session's next turn` +
          (result.turnInFlight ? " — a turn is running now, so it joins that turn or runs straight after it." : ".") +
          " The session answers there, not here.",
      },
    ],
  };
}

/** List the still-open code-channel sessions, for a sweep of the finished ones. */
async function handleListSessions(args) {
  const result = await callControl({
    action: "list_sessions",
    ...(args.minIdleDays !== undefined && { minIdleDays: args.minIdleDays }),
    ...(args.includeArchived !== undefined && { includeArchived: args.includeArchived }),
  });
  if (!result.success) {
    return {
      content: [{ type: "text", text: `Could not list sessions: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  const sessions = result.sessions ?? [];
  if (sessions.length === 0) {
    // Said plainly: an empty sweep is a clean sidebar, not a lookup that failed.
    return {
      content: [
        {
          type: "text",
          text:
            args.minIdleDays
              ? `No open code-channel sessions idle for ${args.minIdleDays}+ day(s). Nothing to sweep.`
              : "No open code-channel sessions. Nothing to sweep.",
        },
      ],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `${sessions.length} open session(s), most idle first:\n${JSON.stringify(sessions, null, 2)}`,
      },
    ],
  };
}

const handlers = {
  post_to_slack: handlePostToSlack,
  list_slack_channels: handleListSlackChannels,
  open_session: handleOpenSession,
  close_session: handleCloseSession,
  list_sessions: handleListSessions,
  message_session: handleMessageSession,
  schedule_reminder: handleScheduleReminder,
  schedule_recurring: handleScheduleRecurring,
  schedule_oneshot_run: handleScheduleOneshotRun,
  list_schedules: handleListSchedules,
  update_schedule: handleUpdateSchedule,
  delete_schedule: handleDeleteSchedule,
};

// --- MCP wiring ---

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const handler = handlers[name];

  if (!handler) {
    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  try {
    return await handler(args ?? {});
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
