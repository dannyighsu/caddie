/**
 * Background work left unresolved by a turn
 *
 * A cloud turn is one shot. `runTurn` returns, the runner secures the work tree
 * and the container's run is over — nothing re-invokes the model when a
 * background task finishes. So a turn that ends with "waiting on the suite,
 * I'll report back" has promised something that can never happen: the results
 * are never read, the findings are never acted on, the pull request is never
 * opened, and the session sits silent until a human types into its channel.
 * That is the real failure, and the work surviving on a branch (the
 * `secureWorkTree` backstop) does not fix it — it only means the code wasn't
 * lost while the turn stalled with nobody told.
 *
 * This module answers one question about a finished turn: **did it leave
 * background work nobody collected?** It reads the session transcript the
 * runner already exports, because that is the one record of the turn that is
 * both complete and already on disk.
 *
 * ## Why the transcript rather than the container
 *
 * The obvious alternative is to look at the container: a background shell is a
 * real child process, so `ps` would find it. Three things make the transcript
 * the better source:
 *
 * - **It sees the finished-but-unread case.** A suite that completed thirty
 *   seconds before the turn ended has no process left, and is exactly as
 *   stranded as one still running — the agent never read the result either way.
 *   A process scan reports that turn as clean.
 * - **It sees subagents.** A background `Agent` is not a child process of the
 *   container at all; it is a task inside the engine.
 *   `ps` cannot distinguish it from nothing.
 * - **It needs no new plumbing and cannot misattribute.** Entries are the
 *   engine's own record, keyed by session, where `ps` would also show the dev
 *   server, `pnpm install` and anything else the turn legitimately left
 *   running on purpose.
 *
 * It is a heuristic, and deliberately one that errs toward silence: every rule
 * below resolves a launch on any evidence that the agent (or the engine)
 * accounted for it. A false negative costs the bug we already have; a false
 * positive costs a continuation turn nobody needed, which is why the runner
 * caps them.
 *
 * ## What the engine actually records
 *
 * Verified against a real transcript written by Claude Code 2.1.337, and
 * against the CLI's own published tool schema (`sdk-tools.d.ts`):
 *
 * - A background `Bash` launch produces a `tool_result` whose entry carries
 *   `toolUseResult.backgroundTaskId` and `toolUseResult.backgroundOutputPath`.
 *   Structured fields, not prose — so this does not depend on parsing the
 *   result text.
 * - `toolUseResult.backgroundEndsWithFinalResponse` is set by the CLI when it
 *   will **terminate** that command at the agent's final response, "so no
 *   completion notification can follow". Its own documented case is "a headless
 *   session that takes no further input and is not waiting for background
 *   commands". That flag is the difference between a continuation that can
 *   collect the work and one that has to re-run it, and it is why the nudge
 *   text below is written two ways.
 * - A completion is delivered back into the conversation as an `attachment`
 *   entry whose `attachment.type` is `queued_command` and whose prompt is a
 *   `<task-notification>` block naming `<task-id>` and `<status>`.
 *
 * - An `Agent` call records its outcome on `toolUseResult.status`:
 *   `async_launched` (running in the background, with `agentId` and an
 *   `outputFile`) or `completed` (it ran in the foreground and has finished).
 *   A finished agent that reports through `SubagentHandback` leaves only a
 *   pointer in the tool result — `toolUseResult.handback` is `send` or
 *   `flagged` — and the report itself arrives as a queued message opening
 *   `<agent-message from="<agentId>" …>`, stamped
 *   `origin: { kind: "peer", senderTaskId: <agentId> }`. That message *is* the
 *   collection, and it carries no `<task-notification>`; missing it is what
 *   made every later turn of a session nudge over a report the agent had
 *   already read and acted on (MAT-186).
 *
 * Entries from a subagent's own transcript (`isSidechain: true`) are skipped as
 * launches: a subagent's background shell is not the main agent's to collect,
 * and it dies with the subagent. They are read for one thing only — whether
 * the subagent itself finished.
 *
 * ## Whose work, and how often to ask
 *
 * The transcript is the whole session, not the turn. Two consequences:
 *
 * - **Only this turn's launches count** (`fromLine`). A launch from an earlier
 *   turn was nudged, or reported in a note, in the turn that made it; carrying
 *   it into a turn that answers a new message from the person nags them about
 *   work they already heard about.
 * - **The cap is counted from the transcript** (`nudges`). The nudges the
 *   runner sent are user messages in the same file, so how many times an item
 *   has been asked about survives a container restart for free — the
 *   transcript is what a restored session travels with.
 */

/** One piece of background work a turn started and nobody accounted for. */
export interface PendingBackgroundWork {
  /** The engine's own id for the task, when it reported one. */
  id?: string;
  /** The tool that started it — `Bash` for a shell, `Agent` for a subagent. */
  tool: string;
  /** A short label for a person: the command, or the subagent's description. */
  label: string;
  /** Where the engine is writing its output, when it said. */
  outputPath?: string;
  /**
   * True when the CLI flagged this launch `backgroundEndsWithFinalResponse` —
   * it is killed at the agent's final response, so a continuation turn cannot
   * read it and has to re-run the work in the foreground instead.
   */
  diesWithTurn: boolean;
  /**
   * How many continuation nudges in this session have already named this
   * work. The runner stops nudging at `MAX_NUDGES_PER_WORK`.
   */
  nudges: number;
}

/** What `pendingBackgroundWork` needs besides the session transcript. */
export interface PendingBackgroundWorkOptions {
  /**
   * The line of the transcript the current turn began at. Launches before it
   * belong to earlier turns and are not this turn's to chase. Evidence that
   * resolves a launch is read from the whole file regardless.
   */
  fromLine?: number;
  /**
   * Subagent transcripts by agent id (`subagents/agent-<id>.jsonl` next to the
   * session's own file), for the agents still pending. One that shows the
   * subagent finished resolves it: there is nothing left running to collect.
   */
  subagentTranscripts?: ReadonlyMap<string, string>;
}

/**
 * The opening line of every continuation nudge. Exported so the transcript
 * scan can recognise the nudges it has already sent, which is how the cap
 * survives a restart.
 */
export const NUDGE_HEADER = "Your turn ended with background work that nobody collected:";

/**
 * How many nudges any one piece of background work gets in a session. Two, as
 * the agent's own instructions promise: the first is the one that works, a
 * second covers collecting it having started one more job, and past that it is
 * a note to the person rather than another billed turn.
 */
export const MAX_NUDGES_PER_WORK = 2;

/** Tools that start work which outlives the tool call. */
const BACKGROUND_AGENT_TOOLS = new Set(["Agent", "Task"]);

/**
 * Tools that end a background task outright. Naming a task id from one of these
 * accounts for it however little of its output was read — the agent decided it
 * was done with it, which is a decision and not an oversight.
 */
const STOP_TOOLS = new Set(["TaskStop", "KillShell", "KillBash"]);

/**
 * Id fields the engine uses for a registered background task, in the order we
 * trust them. `backgroundTaskId` is the verified one for a shell; the others
 * appear on the task-registering tools in the CLI's schema (`Monitor`,
 * `Workflow`) and are accepted so a renamed or additional field degrades to
 * "we know its id" rather than "we never saw it".
 */
const ID_FIELDS = ["backgroundTaskId", "taskId", "agentId"] as const;

/** What the engine says when asked about a task it no longer has. */
const TASK_GONE = /No task found/i;

/** `<agent-message from="…">`, capturing the sender's address. */
const AGENT_MESSAGE_FROM = /<agent-message\b[^>]*?\bfrom="([^"]+)"/g;

/** A status in a task notification that means the task is over. */
const TERMINAL_STATUS = /<status>\s*(completed|failed|killed|stopped|cancelled)\s*<\/status>/i;

interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface Launch {
  toolUseId: string;
  /** Transcript line of the result that registered it. */
  line: number;
  tool: string;
  id?: string;
  outputPath?: string;
  diesWithTurn: boolean;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** The content blocks of a transcript entry's `message`, or an empty list. */
function blocksOf(entry: Record<string, unknown>): Record<string, unknown>[] {
  const message = asRecord(entry.message);
  const content = message?.content;
  if (!Array.isArray(content)) return [];
  return content.filter((b): b is Record<string, unknown> => Boolean(asRecord(b)));
}

/** A one-line label for a launch, for the nudge and the note. */
function labelFor(tool: string, input: Record<string, unknown>): string {
  const raw =
    str(input.command) ??
    str(input.description) ??
    str(input.prompt) ??
    str(input.skill) ??
    tool;
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > 120 ? `${flat.slice(0, 117)}...` : flat;
}

/** The plain text of a user entry that is not a tool result, or "". */
function userText(entry: Record<string, unknown>): string {
  const message = asRecord(entry.message);
  if (typeof message?.content === "string") return message.content;
  return blocksOf(entry)
    .filter((b) => b.type === "text")
    .map((b) => str(b.text) ?? "")
    .join("\n");
}

/** Agent ids an entry's text or origin says a subagent message came from. */
function agentMessageSenders(entry: Record<string, unknown>, text: string): string[] {
  const senders: string[] = [];
  for (const match of text.matchAll(AGENT_MESSAGE_FROM)) senders.push(match[1]);
  for (const holder of [entry, asRecord(entry.attachment)]) {
    const origin = asRecord(holder?.origin);
    const sender = origin?.kind === "peer" ? str(origin.senderTaskId) : undefined;
    if (sender) senders.push(sender);
  }
  return senders;
}

/**
 * Whether a subagent's own transcript shows it finished: it handed its report
 * back, or its last assistant message ended its turn.
 */
export function subagentFinished(jsonl: string): boolean {
  let lastStop: unknown;
  for (const line of jsonl.split("\n")) {
    let entry: Record<string, unknown> | null;
    try {
      entry = asRecord(JSON.parse(line));
    } catch {
      continue;
    }
    if (!entry || entry.type !== "assistant") continue;
    if (blocksOf(entry).some((b) => b.type === "tool_use" && b.name === "SubagentHandback")) {
      return true;
    }
    lastStop = asRecord(entry.message)?.stop_reason;
  }
  return lastStop === "end_turn";
}

/** A tool result's content as text, whether a string or a list of blocks. */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((b) => str(asRecord(b)?.text) ?? "")
    .filter(Boolean)
    .join("\n");
}

/**
 * Whether an `Agent` call's result is something still to be collected, and if
 * so under which id.
 *
 * - `async_launched`: running in the background. Collected by its task
 *   notification, a hand-back from its id, or a read of its `outputFile`.
 * - `completed` with a hand-back pointer (`handback` `send`/`flagged`, or the
 *   result text pointing at a `SubagentHandback`): it finished, and its report
 *   is the `<agent-message>` from its id. Collected when that arrives.
 * - `completed` otherwise: the result *was* the report, or (`withheld`)
 *   nothing will ever be delivered. Either way there is nothing to collect.
 * - No status at all: an older engine. Background unless the call asked for
 *   the foreground, as before.
 */
function agentLaunch(
  call: ToolUse,
  result: Record<string, unknown> | null,
  content: string
): Omit<Launch, "toolUseId" | "line"> | null {
  const id = result ? ID_FIELDS.map((f) => str(result[f])).find(Boolean) : undefined;
  const status = result ? str(result.status) : undefined;
  const base = { tool: call.name, ...(id ? { id } : {}), diesWithTurn: false };

  if (status === "async_launched") {
    const outputPath = str(result?.outputFile) ?? str(result?.backgroundOutputPath);
    return { ...base, ...(outputPath ? { outputPath } : {}) };
  }
  const handback = result ? str(result.handback) : undefined;
  if (handback === "withheld") return null;
  const pointsAtHandback =
    handback === "send" || handback === "flagged" || /SubagentHandback/.test(content);
  if (pointsAtHandback) return id ? base : null;
  if (status !== undefined) return null;
  return call.input.run_in_background === false ? null : base;
}

/** Whether the subagent's own transcript, when the runner found one, shows it finished. */
function finishedPerOwnTranscript(
  id: string,
  transcripts: ReadonlyMap<string, string> | undefined
): boolean {
  const own = transcripts?.get(id);
  return own !== undefined && subagentFinished(own);
}

/**
 * The background work this turn started and left unaccounted for.
 *
 * A launch is **resolved** — and so absent from the result — when the
 * transcript shows any of:
 *
 * - a task notification for its id carrying a terminal `<status>`, which means
 *   the engine delivered the completion into the conversation and the model was
 *   given it;
 * - a `BashOutput` on it whose own result reported a terminal status, which is
 *   the result being read;
 * - an explicit stop (`TaskStop`, `KillShell`) naming its id — the agent decided
 *   it was done with it, and a decision is not an oversight;
 * - any later tool call naming its **output path**: a `Read` of the file, or a
 *   `grep` of it. Weaker than the others, since the file may still be being
 *   written, but an agent that went to the file did go after the result, and
 *   treating that as stranded would nudge every turn that tails a log;
 * - for a subagent, an `<agent-message>` from its id — its `SubagentHandback`
 *   report reaching the conversation — or its own transcript showing it
 *   finished;
 * - any tool result saying the engine has **no such task** (`No task found`)
 *   for a call that named its id: nothing is left to collect;
 * - for a subagent whose id the engine never reported, any terminal task
 *   notification delivered after it — the weakest of the rules, and chosen
 *   deliberately so that a collected subagent does not provoke a continuation
 *   turn on every cloud turn that ever used one.
 *
 * Everything else is pending, including a launch that was polled mid-flight and
 * never read again: a `BashOutput` on a still-running shell is not the result.
 */
export function pendingBackgroundWork(
  jsonl: string,
  { fromLine = 0, subagentTranscripts }: PendingBackgroundWorkOptions = {}
): PendingBackgroundWork[] {
  const launches: Launch[] = [];
  /** tool_use id -> the transcript line it was made on. */
  const toolUseLines = new Map<string, number>();
  /** The nudges already sent in this session, with where they landed. */
  const nudges: { line: number; text: string }[] = [];
  /** Agent ids a sidechain entry shows handing back its report. */
  const handedBack = new Set<string>();
  /** tool_use id -> the call, for labelling and for spotting uncollected ones. */
  const toolUses = new Map<string, ToolUse>();
  /**
   * Task ids named by a stop tool. Kept apart from `pathReferences` because a
   * bare mention of an id is not collection: a `BashOutput` on a shell that is
   * still running is a glance, and ending the turn after one is the original
   * failure rather than a resolution of it.
   */
  const stopped = new Set<string>();
  /** Every string any tool call named, matched only against output paths. */
  const pathReferences = new Set<string>();
  /** Task ids whose completion was delivered into the conversation. */
  const notified = new Set<string>();
  /** Whether any terminal notification arrived at all. */
  let anyTerminalNotification = false;
  /** tool_use ids that got a result. */
  const answered = new Set<string>();

  const lines = jsonl.split("\n");
  for (let lineNo = 0; lineNo < lines.length; lineNo++) {
    const trimmed = lines[lineNo].trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown> | null;
    try {
      entry = asRecord(JSON.parse(trimmed));
    } catch {
      // A transcript with one unreadable line is still a transcript. Losing a
      // turn silently is worse than carrying a line we didn't understand.
      continue;
    }
    if (!entry) continue;
    // A subagent's own background work is not the main agent's to collect —
    // but a subagent handing its report back means it finished.
    if (entry.isSidechain === true) {
      const agentId = str(entry.agentId);
      if (
        agentId &&
        entry.type === "assistant" &&
        blocksOf(entry).some((b) => b.type === "tool_use" && b.name === "SubagentHandback")
      ) {
        handedBack.add(agentId);
      }
      continue;
    }

    if (entry.type === "assistant") {
      for (const block of blocksOf(entry)) {
        if (block.type !== "tool_use") continue;
        const id = str(block.id);
        const name = str(block.name);
        if (!id || !name) continue;
        const input = asRecord(block.input) ?? {};
        toolUses.set(id, { id, name, input });
        toolUseLines.set(id, lineNo);
        // Anything this call named. The launching call cannot name its own task
        // id (the engine mints it afterwards), so there is no need to exclude
        // it from either set.
        for (const value of Object.values(input)) {
          const s = str(value);
          if (!s) continue;
          pathReferences.add(s);
          if (STOP_TOOLS.has(name)) stopped.add(s);
        }
      }
      continue;
    }

    if (entry.type === "user") {
      const result = asRecord(entry.toolUseResult);
      const blocks = blocksOf(entry);
      if (!blocks.some((b) => b.type === "tool_result")) {
        // A message rather than a result: a nudge this runner sent, or a
        // subagent's hand-back delivered as a user turn.
        const text = userText(entry);
        if (text.startsWith(NUDGE_HEADER)) nudges.push({ line: lineNo, text });
        for (const sender of agentMessageSenders(entry, text)) notified.add(sender);
        continue;
      }
      for (const block of blocks) {
        if (block.type !== "tool_result") continue;
        const forId = str(block.tool_use_id);
        if (!forId) continue;
        answered.add(forId);
        const call = toolUses.get(forId);
        if (!call) continue;
        const content = resultText(block.content);

        if (BACKGROUND_AGENT_TOOLS.has(call.name)) {
          const launch = agentLaunch(call, result, content);
          if (launch) launches.push({ toolUseId: forId, line: lineNo, ...launch });
        } else {
          const taskId = result
            ? ID_FIELDS.map((f) => str(result[f])).find(Boolean)
            : undefined;
          const outputPath = result ? str(result.backgroundOutputPath) : undefined;
          if (taskId || outputPath) {
            launches.push({
              toolUseId: forId,
              line: lineNo,
              tool: call.name,
              id: taskId,
              outputPath,
              diesWithTurn: result?.backgroundEndsWithFinalResponse === true,
            });
          }
        }

        // A BashOutput that reported a terminal status is the result being
        // read, which resolves whatever it was read for. And the engine saying
        // it has no such task means there is nothing left to collect: asking
        // again would send the agent after output that does not exist.
        if (TERMINAL_STATUS.test(content) || TASK_GONE.test(content)) {
          for (const value of Object.values(call.input)) {
            const s = str(value);
            if (s) notified.add(s);
          }
        }
      }
      continue;
    }

    if (entry.type === "attachment") {
      const attachment = asRecord(entry.attachment);
      if (!attachment || attachment.type !== "queued_command") continue;
      const prompt = str(attachment.prompt) ?? "";
      // A subagent's hand-back: its report reached the conversation.
      for (const sender of agentMessageSenders(entry, prompt)) notified.add(sender);
      if (!TERMINAL_STATUS.test(prompt)) continue;
      anyTerminalNotification = true;
      for (const match of prompt.matchAll(/<task-id>\s*([^<\s]+)\s*<\/task-id>/g)) {
        notified.add(match[1]);
      }
    }
  }

  /** How many nudges after `line` named this work. */
  const nudgesFor = (line: number, id: string | undefined, label: string): number =>
    nudges.filter(
      (n) => n.line > line && (id ? n.text.includes(`(id \`${id}\`)`) : n.text.includes(`: ${label}`))
    ).length;

  const pending: PendingBackgroundWork[] = [];
  for (const launch of launches) {
    if (launch.line < fromLine) continue;
    const call = toolUses.get(launch.toolUseId);
    const resolvedById = Boolean(
      launch.id &&
        (notified.has(launch.id) ||
          stopped.has(launch.id) ||
          handedBack.has(launch.id) ||
          finishedPerOwnTranscript(launch.id, subagentTranscripts))
    );
    // Substring rather than equality: the path is usually an argument inside a
    // longer command (`tail -f /tmp/.../abc.output`, or a `grep` of it), so an
    // exact match would only ever catch a bare `Read`. Verified against a real
    // transcript, where exactly that near-miss happened.
    const resolvedByPath = Boolean(
      launch.outputPath &&
        [...pathReferences].some((ref) => ref.includes(launch.outputPath!))
    );
    // A subagent the engine gave us no id for: the only evidence available is
    // that *something* reported back. Weak on purpose — see the doc comment.
    const resolvedByAnyNotification =
      !launch.id && !launch.outputPath && anyTerminalNotification;

    if (resolvedById || resolvedByPath || resolvedByAnyNotification) continue;

    const label = call ? labelFor(launch.tool, call.input) : launch.tool;
    pending.push({
      ...(launch.id ? { id: launch.id } : {}),
      tool: launch.tool,
      label,
      ...(launch.outputPath ? { outputPath: launch.outputPath } : {}),
      diesWithTurn: launch.diesWithTurn,
      nudges: nudgesFor(launch.line, launch.id, label),
    });
  }

  // A tool call that never got a result at all: the turn ended with the engine
  // still holding it. Only counted for the background-agent tools, because for
  // everything else an unanswered call means the turn was cut off mid-tool,
  // which is a different failure with its own reporting.
  for (const call of toolUses.values()) {
    if (answered.has(call.id)) continue;
    if (!BACKGROUND_AGENT_TOOLS.has(call.name)) continue;
    if (call.input.run_in_background === false) continue;
    const line = toolUseLines.get(call.id) ?? 0;
    if (line < fromLine) continue;
    const label = labelFor(call.name, call.input);
    pending.push({
      tool: call.name,
      label,
      diesWithTurn: false,
      nudges: nudgesFor(line, undefined, label),
    });
  }

  return pending;
}

/** `- Bash (id abc123): pnpm test` */
function bullet(work: PendingBackgroundWork): string {
  const id = work.id ? ` (id \`${work.id}\`)` : "";
  const path = work.outputPath ? `, output at \`${work.outputPath}\`` : "";
  return `- ${work.tool}${id}: ${work.label}${path}`;
}

/**
 * The continuation turn's message.
 *
 * Written to be read by the agent that just ended its turn, and to be specific
 * about which of the two situations it is in — because the right action differs.
 * When the engine is holding the shells open (the ordinary case in a held-open
 * session, where stdin is still readable) the output is there to be collected.
 * When the CLI flagged them `backgroundEndsWithFinalResponse` they are already
 * gone and the only honest instruction is to run the work again in the
 * foreground.
 */
export function backgroundWorkNudge(pending: PendingBackgroundWork[]): string {
  const dead = pending.filter((w) => w.diesWithTurn);
  const alive = pending.filter((w) => !w.diesWithTurn);

  const parts: string[] = [
    NUDGE_HEADER,
    "",
    pending.map(bullet).join("\n"),
    "",
    "This is a one-shot cloud turn. Nothing will re-invoke you when a " +
      "background task finishes, so ending the turn waiting on one means its " +
      "result is never read and whatever you said you would do with it never " +
      "happens. Do not end this turn waiting again.",
  ];

  if (alive.length > 0) {
    parts.push(
      "",
      "Collect the output now — `BashOutput` on the shell id, or read the " +
        "output file — and act on what it says."
    );
  }
  if (dead.length > 0) {
    parts.push(
      "",
      "These were terminated when you ended your turn, so there is no output " +
        "left to read: run that work again in the foreground and wait for it " +
        `here — ${dead.map((w) => w.label).join("; ")}.`
    );
  }

  parts.push(
    "",
    "Then finish what you said you would: commit and push the branch, open or " +
      "update the pull request, and end with what you actually have — what " +
      "ran, what passed, what didn't. If something genuinely cannot finish in " +
      "this turn, say so as a handoff naming what the next turn should do " +
      "first, not as a promise to report back."
  );

  return parts.join("\n");
}

/**
 * The note appended to the turn's answer when background work is *still*
 * unresolved after the runner has spent its continuations or its clock.
 *
 * Same principle as `describeSecuredWork`: the person reading the turn is the
 * one who needs to know the agent's account of it was incomplete. Giving up
 * silently here would recreate the bug one level up — a stalled session with
 * nobody told.
 */
export function describeUnfinishedBackgroundWork(
  pending: PendingBackgroundWork[],
  reason: "cap" | "timeout" | "no-session"
): string {
  if (pending.length === 0) return "";

  const why =
    reason === "cap"
      ? "the runner asked it to collect them and it still didn't"
      : reason === "timeout"
        ? "the run ran out of wall-clock budget before it could"
        : "this turn ran one-shot, so there was no session left to continue in";

  return (
    `⚠️ This turn ended with background work nobody collected, and ${why}. ` +
    `Anything the turn said it would do with these results did not happen:\n\n` +
    `${pending.map(bullet).join("\n")}\n\n` +
    `Treat the turn's account of them as unfinished, and tell the session to ` +
    `pick them up — a cloud turn is one-shot, so nothing will do it on its own.`
  );
}
