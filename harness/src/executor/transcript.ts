/**
 * Session Transcript Transfer
 *
 * How a conversation survives a machine it no longer has.
 *
 * Claude Code keeps each session as a JSONL file under
 * `~/.claude/projects/<slugged-cwd>/<sessionId>.jsonl`, and `claude --resume
 * <sessionId>` reads exactly that file. On the orchestrator the file is simply
 * there from the last run. A container's disk is gone the moment it sleeps, so
 * for an ephemeral run the file has to travel: exported at the end of a run,
 * carried home with the result, and written back into place before the next
 * run resumes.
 *
 * This is what "the same Claude conversation continues" rests on. It is not a
 * process snapshot: the container re-runs its entrypoint and the agent's own
 * turn history is what comes back, which is why a coding run must leave its
 * real state on a pushed git branch rather than in a working tree it will
 * never see again.
 *
 * The slug is a function of the working directory, so the directory a run uses
 * inside the container (`CADDIE_WORKSPACE`, `/workspace` in the image) is
 * usually not the one on the orchestrator (`~/.caddie`). Restoring therefore
 * rewrites each entry's `cwd` to the target workspace — otherwise the resumed
 * session would tell the agent it is somewhere it isn't.
 */

import { mkdir, readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { resolve } from "path";

/** A session's transcript, as it travels between machines. */
export interface SessionTranscript {
  sessionId: string;
  /** The raw JSONL, one entry per line. */
  jsonl: string;
}

/**
 * Claude Code's project directory for a working directory. Every character
 * that isn't alphanumeric becomes `-` — not just the separators, so the `.` in
 * `~/.caddie` counts too.
 */
export function projectDirFor(workspace: string, home = homedir()): string {
  return resolve(home, ".claude", "projects", workspace.replace(/[^a-zA-Z0-9]/g, "-"));
}

export interface TranscriptLocation {
  /** The working directory the session ran in. */
  workspace: string;
  /** Home directory holding `.claude/projects`. Defaults to the real one. */
  home?: string;
}

/** Where a session's transcript lives for a given workspace. */
export function transcriptPath(
  sessionId: string,
  { workspace, home }: TranscriptLocation
): string {
  return resolve(projectDirFor(workspace, home), `${sessionId}.jsonl`);
}

/**
 * Read a session's transcript off disk, or null if there isn't one.
 *
 * Null is an ordinary outcome, not an error: a run that failed before the CLI
 * wrote anything has no transcript, and a run whose transcript is missing
 * should start a fresh session rather than fail.
 */
export async function exportSession(
  sessionId: string,
  location: TranscriptLocation
): Promise<SessionTranscript | null> {
  if (!sessionId) return null;
  try {
    const jsonl = await readFile(transcriptPath(sessionId, location), "utf-8");
    return jsonl.trim() ? { sessionId, jsonl } : null;
  } catch {
    return null;
  }
}

/**
 * Whether a session could actually be resumed from this machine right now.
 *
 * Exactly the question `exportSession` answers, asked by a caller that has to
 * decide something *before* the dispatcher reads the file. The portal needs it:
 * a resumed turn is sent only the new message, because the engine is supposed
 * to be holding the history already — so if the transcript turns out to be
 * missing, a run would arrive with neither the history nor a session to
 * continue, and the agent would be answering a reply to a conversation it has
 * never seen. Deciding the prompt on this means the two can't disagree.
 *
 * Implemented in terms of `exportSession` rather than a cheaper `stat` so that
 * it cannot drift from it: "resumable" has to mean the same thing in both
 * places, including the empty-file case.
 */
export async function hasTranscript(
  sessionId: string,
  location: TranscriptLocation
): Promise<boolean> {
  return (await exportSession(sessionId, location)) !== null;
}

/**
 * Rewrite the working directory recorded in every entry.
 *
 * The entries are JSONL written by the CLI; a line that doesn't parse is
 * passed through untouched rather than dropped, because a transcript with one
 * odd line is still a resumable conversation and silently losing turns is
 * worse than carrying a line we didn't understand.
 */
function rewriteCwd(jsonl: string, workspace: string): string {
  return jsonl
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      try {
        const entry = JSON.parse(line) as Record<string, unknown>;
        if (typeof entry.cwd !== "string") return line;
        return JSON.stringify({ ...entry, cwd: workspace });
      } catch {
        return line;
      }
    })
    .join("\n");
}

/**
 * Write a transcript where `claude --resume` will look for it, under the given
 * workspace. Returns the path written.
 */
export async function restoreSession(
  transcript: SessionTranscript,
  location: TranscriptLocation
): Promise<string> {
  const dir = projectDirFor(location.workspace, location.home);
  await mkdir(dir, { recursive: true });
  const path = resolve(dir, `${transcript.sessionId}.jsonl`);
  await writeFile(path, rewriteCwd(transcript.jsonl, location.workspace), "utf-8");
  return path;
}

/**
 * The last thing the agent actually said in a transcript, or null.
 *
 * What a lost run leaves behind. A run killed mid-turn never produces an
 * `AgentResult`, so the only account of it that exists is the JSONL the engine
 * had written by the time its container went away — and the most recent
 * assistant text in that file is as close to an answer as the turn ever got.
 * Delivering it, framed as partial, is the difference between a person getting
 * something and getting the total silence MAT-181 is about.
 *
 * Deliberately narrow about what counts:
 *
 *   - **Text blocks only.** A tool call is not an answer, and neither is
 *     thinking: the first is work and the second was never addressed to anyone.
 *   - **Not a subagent's.** `isSidechain` entries are a delegated
 *     conversation's, and handing one back as the turn's own answer attributes
 *     it to the wrong speaker.
 *   - **The last one, not all of them.** Earlier assistant text in the same
 *     turn has usually been superseded by the work that followed it.
 *
 * An unparseable line is skipped rather than thrown on, for the reason
 * `rewriteCwd` gives: a transcript with one odd line is still a transcript.
 */
export function lastAssistantText(jsonl: string): string | null {
  let latest: string | null = null;
  for (const line of jsonl.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "assistant" || entry.isSidechain === true) continue;
    const message = entry.message as { content?: unknown } | undefined;
    const content = message?.content;
    if (typeof content === "string") {
      if (content.trim()) latest = content.trim();
      continue;
    }
    if (!Array.isArray(content)) continue;
    const text = content
      .filter(
        (block): block is { type: string; text: string } =>
          Boolean(block) &&
          typeof block === "object" &&
          (block as { type?: unknown }).type === "text" &&
          typeof (block as { text?: unknown }).text === "string"
      )
      .map((block) => block.text.trim())
      .filter(Boolean)
      .join("\n\n");
    if (text) latest = text;
  }
  return latest;
}
