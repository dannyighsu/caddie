/**
 * Reading a caller-supplied file out of the agent's workspace.
 *
 * Shared by every egress tool that can attach a file (Slack uploads, email
 * attachments). The bytes travel as base64 through the control API rather than
 * the portal reading a path off disk: the portal does not necessarily share a
 * filesystem with the run that named the path (see docs/EXECUTORS.md), and a
 * path crossing that boundary would work on `persistent` and silently break on
 * `ephemeral`.
 *
 * Every error here is phrased for the model that will read it — it names the
 * path it was given, not the resolved one.
 */

import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve } from "node:path";

/**
 * Extensions worth naming explicitly. Anything else is sent as
 * `application/octet-stream`, which mail clients and Slack both handle — an
 * unknown type is not a reason to refuse the send.
 */
const MIME_TYPES = {
  ".bmp": "image/bmp",
  ".csv": "text/csv",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".gif": "image/gif",
  ".heic": "image/heic",
  ".htm": "text/html",
  ".html": "text/html",
  ".ics": "text/calendar",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".json": "application/json",
  ".md": "text/markdown",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".rtf": "application/rtf",
  ".svg": "image/svg+xml",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".txt": "text/plain",
  ".webp": "image/webp",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".zip": "application/zip",
};

/** The MIME type for a filename, by extension. */
export function mimeTypeFor(filename) {
  return MIME_TYPES[extname(filename).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Read one workspace file. Throws with a message meant for the model when the
 * path escapes the workspace (symlinks included), is missing, is not a regular
 * file, or is larger than `maxBytes`.
 */
export async function readWorkspaceFile(workspace, filePath, maxBytes) {
  const root = await realpath(workspace);
  let full;
  try {
    full = await realpath(resolve(root, filePath));
  } catch {
    throw new Error(`File not found: ${filePath}`);
  }
  const rel = relative(root, full);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`File must be inside your working directory: ${filePath}`);
  }
  const info = await stat(full);
  if (!info.isFile()) throw new Error(`Not a file: ${filePath}`);
  if (maxBytes !== undefined && info.size > maxBytes) {
    throw new Error(`File is ${info.size} bytes; the limit is ${maxBytes}.`);
  }
  return { filename: basename(full), size: info.size, data: await readFile(full) };
}
