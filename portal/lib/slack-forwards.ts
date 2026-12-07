/**
 * Forwarded and shared Slack messages — turning them into text the agent reads.
 *
 * Pure: no API client, no filesystem.
 *
 * When someone uses Slack's "Forward message" (or pastes a Slack permalink),
 * the event's `text` holds only the comment they typed — which is usually
 * nothing at all — and the message being forwarded arrives as a *message
 * unfurl* in `attachments`, with its own author, channel, text and files.
 * Nothing in this codebase used to look at `attachments`, so a bare forward
 * reached the inbound filter as an empty message and was dropped with
 * `skipping message: empty text`: the agent never saw a word of it.
 *
 * So the attachments are rendered into the message text, after whatever the
 * sender typed, and any files hanging off a forwarded message are handed to the
 * download path alongside the message's own uploads.
 */

import type { SlackFile } from "./slack-files.ts";

/**
 * The fields of a Slack message attachment this path uses. Slack sends many
 * more, and the payload's shape is untrusted, so everything is optional.
 */
export interface SlackAttachment {
  /** Slack sets these on an attachment that *is* another Slack message. */
  is_msg_unfurl?: boolean;
  is_share?: boolean;
  author_name?: string;
  author_subname?: string;
  channel_name?: string;
  channel_id?: string;
  from_url?: string;
  /** Epoch seconds, as a string, of the message being forwarded. */
  ts?: string;
  text?: string;
  /** Plain-text rendering Slack supplies for clients that can't draw the rest. */
  fallback?: string;
  title?: string;
  title_link?: string;
  pretext?: string;
  service_name?: string;
  files?: SlackFile[];
}

/** An attachment with no words and no file in it has nothing to hand over. */
function isEmpty(attachment: SlackAttachment): boolean {
  const hasText = Boolean(
    attachment.text?.trim() ||
      attachment.fallback?.trim() ||
      attachment.title?.trim() ||
      attachment.pretext?.trim(),
  );
  return !hasText && (attachment.files ?? []).length === 0;
}

/** `1580000000.000400` -> `2020-01-26`. Anything unparseable yields nothing. */
function dateFromTs(ts: string | undefined): string | undefined {
  if (!ts) return undefined;
  const seconds = Number.parseFloat(ts);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().slice(0, 10);
}

/**
 * The attribution line: who wrote the forwarded message, where, and when.
 * Each part is omitted when Slack didn't send it, so a share with no author
 * still gets a header rather than a dangling "from".
 */
function header(attachment: SlackAttachment): string {
  const who = attachment.author_name?.trim() || attachment.author_subname?.trim();
  const where = attachment.channel_name?.trim();
  const when = dateFromTs(attachment.ts);

  if (attachment.is_msg_unfurl || attachment.is_share || (attachment.from_url && who)) {
    const parts = ["forwarded Slack message"];
    if (who) parts.push(`from ${who}`);
    if (where) parts.push(`in #${where}`);
    if (when) parts.push(`on ${when}`);
    return parts.join(" ");
  }

  // Not a message share: a link preview, or an attachment posted by an app.
  const title = attachment.title?.trim() || attachment.service_name?.trim();
  return title ? `attached: ${title}` : "attached";
}

/** The body of one attachment, preferring Slack's own text over its fallback. */
function body(attachment: SlackAttachment): string {
  const lines: string[] = [];
  const pretext = attachment.pretext?.trim();
  if (pretext) lines.push(pretext);

  const text = attachment.text?.trim();
  if (text) lines.push(text);
  else {
    const fallback = attachment.fallback?.trim();
    if (fallback) lines.push(fallback);
  }

  const link = attachment.from_url?.trim() || attachment.title_link?.trim();
  if (link) lines.push(link);

  const files = attachment.files ?? [];
  for (const file of files) {
    const name = file.name?.trim() || file.title?.trim();
    if (name) lines.push(`(file: ${name})`);
  }

  return lines.join("\n");
}

/** One rendered block per attachment that carries anything. */
export function renderAttachments(attachments: SlackAttachment[] | undefined): string {
  if (!attachments || attachments.length === 0) return "";
  return attachments
    .filter((attachment) => !isEmpty(attachment))
    .map((attachment) => `[${header(attachment)}]\n${body(attachment)}`.trim())
    .filter(Boolean)
    .join("\n\n");
}

/**
 * The sender's own words plus the rendered attachments, in that order — the
 * text the agent is given for the message.
 */
export function messageText(own: string, attachments: SlackAttachment[] | undefined): string {
  const rendered = renderAttachments(attachments);
  return [own.trim(), rendered].filter(Boolean).join("\n\n");
}

/**
 * Files carried by forwarded messages, so a forwarded screenshot is downloaded
 * like one uploaded directly. Order follows the attachments.
 */
export function attachmentFiles(attachments: SlackAttachment[] | undefined): SlackFile[] {
  if (!attachments || attachments.length === 0) return [];
  return attachments.flatMap((attachment) => attachment.files ?? []);
}
