/**
 * Turning workspace paths into email attachments.
 *
 * Shared by `send_email` and `email_team`. Reads each file through
 * {@link readWorkspaceFile} (so the workspace confinement is the same one the
 * Slack upload path uses) and returns the wire shape the control API's email
 * channel takes.
 *
 * The caps exist because Gmail refuses a raw message over ~35 MB and base64
 * inflates bytes by about a third. Refusing here gives the model a sentence it
 * can act on; letting it through gives it a Gmail 400 it cannot.
 */

import { mimeTypeFor, readWorkspaceFile } from "./workspace-file.mjs";

/** Total attachment bytes allowed across one message, before base64. */
export const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
/** Attachments allowed on one message. */
export const MAX_ATTACHMENTS = 10;

/**
 * Resolve `paths` (workspace-relative) into `{ filename, mimeType,
 * contentBase64 }` entries. Throws with a message meant for the model if any
 * path is bad or the set is too big — never partially: a send that silently
 * dropped an attachment is the failure this whole path exists to prevent.
 *
 * Returns undefined for no paths, so callers can spread the result.
 */
export async function collectAttachments(workspace, paths) {
  if (paths === undefined || paths === null) return undefined;
  const list = Array.isArray(paths) ? paths : [paths];
  const wanted = list.map((p) => String(p).trim()).filter(Boolean);
  if (wanted.length === 0) return undefined;

  if (wanted.length > MAX_ATTACHMENTS) {
    throw new Error(
      `${wanted.length} attachments is too many; the limit is ${MAX_ATTACHMENTS} per message.`,
    );
  }

  const out = [];
  let total = 0;
  for (const path of wanted) {
    const { filename, size, data } = await readWorkspaceFile(workspace, path, MAX_TOTAL_BYTES);
    total += size;
    if (total > MAX_TOTAL_BYTES) {
      throw new Error(
        `These attachments total ${total} bytes; the limit is ${MAX_TOTAL_BYTES} per message. Send fewer, or publish them and link instead.`,
      );
    }
    out.push({ filename, mimeType: mimeTypeFor(filename), contentBase64: data.toString("base64") });
  }
  return out;
}
