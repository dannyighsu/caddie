/**
 * RFC 2822 MIME builder for gmail.users.messages.send.
 *
 * Lifted from mcinteerj/openclaw-gmail (MIT) — builds a MIME buffer via
 * nodemailer's MailComposer, ready for base64url encoding.
 */

// Explicit file path rather than the directory: the plain `node --test` runner
// the portal suite uses will not resolve a CommonJS directory import under ESM.
import MailComposer from "nodemailer/lib/mail-composer/index.js";

/**
 * A file to attach, carried as base64 rather than a path: the portal does not
 * necessarily share a filesystem with the run that asked for the send (see
 * docs/EXECUTORS.md), and it never reads a caller-supplied path off disk.
 */
export interface OutboundAttachment {
  filename: string;
  mimeType: string;
  contentBase64: string;
}

export interface MimeMessageOpts {
  from: string;
  to: string;
  cc?: string;
  bcc?: string;
  subject: string;
  text: string;
  html?: string;
  inReplyTo?: string;
  references?: string;
  attachments?: OutboundAttachment[];
}

export function buildMimeMessage(opts: MimeMessageOpts): Promise<Buffer> {
  const mail = new MailComposer({
    from: opts.from,
    to: opts.to,
    cc: opts.cc,
    bcc: opts.bcc,
    subject: opts.subject,
    text: opts.text,
    html: opts.html,
    inReplyTo: opts.inReplyTo,
    references: opts.references,
    // MailComposer takes the bytes as a base64 string when told the encoding,
    // so nothing has to be decoded here just to be re-encoded into the MIME.
    attachments: opts.attachments?.map((a) => ({
      filename: a.filename,
      contentType: a.mimeType,
      content: a.contentBase64,
      encoding: "base64",
    })),
  });

  return new Promise((resolvePromise, reject) => {
    mail.compile().build((err: Error | null, message: Buffer) => {
      if (err) reject(err);
      else resolvePromise(message);
    });
  });
}
