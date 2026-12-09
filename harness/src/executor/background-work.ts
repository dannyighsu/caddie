/**
 * Background work left unresolved by a turn
 *
 * A cloud turn is one shot. `runTurn` returns, the runner secures the work tree
 * and the container's run is over — nothing re-invokes the model when a
 * background task finishes. So a turn that ends with "waiting on the suite,
 * I'll report back" has promised something that can never happen: the results
 * are never read, the findings are never acted on, the pull request is never
 * opened, and the session sits silent until a human types into its channel.
 * That is MAT-137's real failure, and the work surviving on a branch (the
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
 * Entries from a subagent's own transcript (`isSidechain: true`) are skipped: a
 * subagent's background shell is not the main agent's to collect, and it dies
 * with the subagent.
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
}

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

/** A status in a task notification that means the task is over. */
const TERMINAL_STATUS = /<status>\s*(completed|failed|killed|stopped|cancelled)\s*<\/status>/i;

interface ToolUse {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

interface Launch {
  toolUseId: string;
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
 * - for a subagent whose id the engine never reported, any terminal task
 *   notification delivered after it — the weakest of the rules, and chosen
 *   deliberately so that a collected subagent does not provoke a continuation
 *   turn on every cloud turn that ever used one.
 *
 * Everything else is pending, including a launch that was polled mid-flight and
 * never read again: a `BashOutput` on a still-running shell is not the result.
 */
export function pendingBackgroundWork(jsonl: string): PendingBackgroundWork[] {
  const launches: Launch[] = [];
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

  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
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
    // A subagent's own background work is not the main agent's to collect.
    if (entry.isSidechain === true) continue;

    if (entry.type === "assistant") {
      for (const block of blocksOf(entry)) {
        if (block.type !== "tool_use") continue;
        const id = str(block.id);
        const name = str(block.name);
        if (!id || !name) continue;
        const input = asRecord(block.input) ?? {};
        toolUses.set(id, { id, name, input });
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
      for (const block of blocksOf(entry)) {
        if (block.type !== "tool_result") continue;
        const forId = str(block.tool_use_id);
        if (!forId) continue;
        answered.add(forId);
        const call = toolUses.get(forId);
        if (!call) continue;

        const taskId = result
          ? ID_FIELDS.map((f) => str(result[f])).find(Boolean)
          : undefined;
        const outputPath = result ? str(result.backgroundOutputPath) : undefined;
        const diesWithTurn = result?.backgroundEndsWithFinalResponse === true;
        const isBackgroundShell = Boolean(taskId) || Boolean(outputPath);
        const isBackgroundAgent =
          BACKGROUND_AGENT_TOOLS.has(call.name) && call.input.run_in_background !== false;

        if (isBackgroundShell || isBackgroundAgent) {
          launches.push({
            toolUseId: forId,
            tool: call.name,
            id: taskId,
            outputPath,
            diesWithTurn,
          });
        }

        // A BashOutput that reported a terminal status is the result being
        // read, which resolves whatever it was read for.
        const content = typeof block.content === "string" ? block.content : "";
        if (TERMINAL_STATUS.test(content)) {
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
      if (!TERMINAL_STATUS.test(prompt)) continue;
      anyTerminalNotification = true;
      for (const match of prompt.matchAll(/<task-id>\s*([^<\s]+)\s*<\/task-id>/g)) {
        notified.add(match[1]);
      }
    }
  }

  const pending: PendingBackgroundWork[] = [];
  for (const launch of launches) {
    const call = toolUses.get(launch.toolUseId);
    const resolvedById = Boolean(
      launch.id && (notified.has(launch.id) || stopped.has(launch.id))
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

    pending.push({
      ...(launch.id ? { id: launch.id } : {}),
      tool: launch.tool,
      label: call ? labelFor(launch.tool, call.input) : launch.tool,
      ...(launch.outputPath ? { outputPath: launch.outputPath } : {}),
      diesWithTurn: launch.diesWithTurn,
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
    pending.push({
      tool: call.name,
      label: labelFor(call.name, call.input),
      diesWithTurn: false,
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
    "Your turn ended with background work that nobody collected:",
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
