/**
 * Inbound attachments, carried to an ephemeral run.
 *
 * A message's files are downloaded on the machine that received the message —
 * Slack, email and Telegram all write them into the workspace's run-artifacts
 * directory — and the prompt names each one by its absolute path there
 * (`portal/lib/inbound-prompt.ts`). On the orchestrator that path is the file.
 * In a container it is a path on somebody else's disk: the run reads the
 * sentence "saved to /home/.../Screenshot.png", tries to open it, and finds
 * nothing. The person who attached a screenshot is simply told the agent
 * couldn't see it.
 *
 * So attachments travel the same way the session transcript does, and for the
 * same reason: the container cannot reconstruct them. The dispatcher reads the
 * bytes of the files *this turn's prompt actually references* and puts them in
 * the run request; the runner writes them into its own workspace and rewrites
 * the paths in the prompt to where they now are. The agent sees a path that
 * exists, and nothing above the dispatcher has to know which executor the run
 * landed on.
 *
 * The same cargo travels on `POST /run/{runId}/steer`, because a message that
 * arrives mid-turn is still a message and can still have a screenshot on it.
 * Carrying files only on the cold-run path left "look at this" — the commonest
 * reason to interrupt a working agent — pointing at another machine's disk.
 *
 * Two things are deliberate:
 *
 * - **Only this turn's files.** The filtering is the prompt's
 *   (`[attachment:<name>]` markers in the conversation window), so a thread
 *   with thirty images doesn't re-ship all thirty on every turn.
 * - **A file that can't travel says so.** Over the size ceiling, or unreadable,
 *   and it is named in the prompt as absent with the reason, rather than left
 *   as a path the run will fail to open. "I can't see that file" is an answer;
 *   an ENOENT in a tool call is a mystery.
 *
 * Placement inside the container mirrors the orchestrator's own layout —
 * `runs/<month>/<day>/artifacts/<scope>/<file>` relative to the workspace root
 * — which keeps it under `runs/`, already one of the seeded paths excluded from
 * a coding session's checkout (./seeded-paths.ts). A file from outside the
 * workspace goes under `runs/attachments/`, which is the same bargain.
 */

import { mkdir, readFile, stat, writeFile } from "fs/promises";
import { dirname, isAbsolute, relative, resolve } from "path";
import type { InboundAttachment } from "../agent/types.js";

/**
 * One attachment on the wire. `hostPath` is what the prompt says, `relPath` is
 * where it goes in the container, and exactly one of `content` / `unavailable`
 * is set — the bytes, or why there are none.
 */
export interface WireAttachment {
  fileName: string;
  mimeType: string;
  hostPath: string;
  relPath: string;
  /** base64. */
  content?: string;
  unavailable?: string;
}

/**
 * The biggest single file worth sending. A screenshot is a megabyte; this is
 * the ceiling at which a video someone dropped in a thread stops being worth
 * base64-ing through a Worker.
 */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** And the biggest total, so ten files at the limit can't make a 100MB request. */
export const MAX_ATTACHMENTS_BYTES = 25 * 1024 * 1024;

function humanBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** A file name safe to use as a path segment. */
function safeSegment(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
  return cleaned || "attachment";
}

/**
 * Where a host file goes in the container, relative to the workspace root.
 *
 * The orchestrator's own relative layout when the file is in its workspace
 * (which is where every channel's downloader puts it), and `runs/attachments/`
 * otherwise. Never absolute and never escaping the root: the runner resolves
 * this against its workspace, so a `..` here would write outside it.
 */
export function placementFor(hostPath: string, workspace: string): string {
  const rel = relative(workspace, hostPath);
  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  const name = hostPath.split("/").pop() ?? "attachment";
  return `runs/attachments/${safeSegment(name)}`;
}

/**
 * Read the files this run's prompt references, for the run request.
 *
 * Never throws and never fails the run: an attachment that can't be read is
 * carried as `unavailable` with the reason, because a run that can't see one
 * file is still a run worth doing.
 */
export async function collectAttachments(
  attachments: InboundAttachment[],
  workspace: string
): Promise<WireAttachment[]> {
  const wire: WireAttachment[] = [];
  let budget = MAX_ATTACHMENTS_BYTES;
  for (const attachment of attachments) {
    const base = {
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      hostPath: attachment.path,
      relPath: placementFor(attachment.path, workspace),
    };
    try {
      const { size } = await stat(attachment.path);
      if (size > MAX_ATTACHMENT_BYTES) {
        wire.push({
          ...base,
          unavailable: `it is ${humanBytes(size)}, over the ${humanBytes(
            MAX_ATTACHMENT_BYTES
          )} limit for a file sent to a container`,
        });
        continue;
      }
      if (size > budget) {
        wire.push({
          ...base,
          unavailable: `this turn's attachments exceed the ${humanBytes(
            MAX_ATTACHMENTS_BYTES
          )} total sent to a container`,
        });
        continue;
      }
      const bytes = await readFile(attachment.path);
      budget -= bytes.byteLength;
      wire.push({ ...base, content: bytes.toString("base64") });
    } catch (err) {
      wire.push({
        ...base,
        unavailable: `it could not be read on the orchestrator (${
          err instanceof Error ? err.message : String(err)
        })`,
      });
    }
  }
  return wire;
}

/** What the runner did with one turn's attachments. */
export interface MaterializedAttachments {
  /** Host path -> the path it now has in this container. */
  paths: Map<string, string>;
  /** The ones with no bytes here, as `fileName: reason`. */
  missing: { fileName: string; reason: string }[];
}

/**
 * Write the carried attachments into this container's workspace.
 *
 * A write that fails joins `missing` rather than throwing: the same reasoning
 * as the collect side — the turn is still worth running, and the prompt will
 * say the file isn't here.
 */
export async function materializeAttachments(
  attachments: WireAttachment[],
  workspace: string
): Promise<MaterializedAttachments> {
  const paths = new Map<string, string>();
  const missing: { fileName: string; reason: string }[] = [];
  for (const attachment of attachments) {
    if (attachment.content === undefined) {
      missing.push({
        fileName: attachment.fileName,
        reason: attachment.unavailable ?? "it was not sent to this container",
      });
      continue;
    }
    const target = resolve(workspace, attachment.relPath);
    // The placement is the dispatcher's, not the message's — but it crossed a
    // wire to get here, so a path that escapes the workspace is refused rather
    // than trusted.
    if (relative(workspace, target).startsWith("..")) {
      missing.push({
        fileName: attachment.fileName,
        reason: `its placement (${attachment.relPath}) is outside the workspace`,
      });
      continue;
    }
    try {
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, Buffer.from(attachment.content, "base64"));
      paths.set(attachment.hostPath, target);
    } catch (err) {
      missing.push({
        fileName: attachment.fileName,
        reason: `it could not be written in this container (${
          err instanceof Error ? err.message : String(err)
        })`,
      });
    }
  }
  return { paths, missing };
}

/**
 * The note appended for files that didn't make it, or null when they all did.
 *
 * Addressed to the run, because the run is what has to tell the person: the
 * prompt above still names the orchestrator's path for these, and that path is
 * not a thing here.
 */
export function describeMissingAttachments(
  missing: { fileName: string; reason: string }[]
): string | null {
  if (missing.length === 0) return null;
  const lines = missing.map((m) => `- ${m.fileName}: ${m.reason}`);
  return (
    `Attachments that did not reach this container (the paths named above are ` +
    `on the orchestrator and do not exist here, so don't try to read them — say ` +
    `you couldn't see the file):\n${lines.join("\n")}`
  );
}

/**
 * Point the prompt at the files as they are here.
 *
 * Plain string replacement of each host path, which is exact rather than
 * clever: the path in the prompt was rendered from the same record the
 * dispatcher read the bytes from, so there is nothing to pattern-match. Every
 * occurrence goes, since a path can appear in the current message and again in
 * the history.
 */
export function rewriteAttachmentPaths(prompt: string, paths: Map<string, string>): string {
  let rewritten = prompt;
  for (const [hostPath, localPath] of paths) {
    if (hostPath === localPath) continue;
    rewritten = rewritten.split(hostPath).join(localPath);
  }
  return rewritten;
}
