/**
 * Tests for buildMimeMessage — in particular that an attachment handed over as
 * base64 survives into the MIME body Gmail is given.
 *
 * Run: node --test --experimental-strip-types lib/gmail/mime.test.ts
 * (also wired as `pnpm test` in package.json)
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { buildMimeMessage } from "./mime.ts";

const BASE = { from: "me@example.com", to: "them@example.com", subject: "Hi", text: "body" };

test("a message with no attachments stays a simple body", async () => {
  const mime = (await buildMimeMessage(BASE)).toString();
  assert.match(mime, /body/);
  assert.doesNotMatch(mime, /Content-Disposition: attachment/);
});

test("an attachment lands in the MIME with its filename and type", async () => {
  const mime = (
    await buildMimeMessage({
      ...BASE,
      attachments: [
        {
          filename: "photo.jpeg",
          mimeType: "image/jpeg",
          contentBase64: Buffer.from("the-bytes").toString("base64"),
        },
      ],
    })
  ).toString();

  assert.match(mime, /Content-Type: image\/jpeg; name=photo.jpeg/);
  assert.match(mime, /Content-Disposition: attachment; filename=photo.jpeg/);
  assert.match(mime, /Content-Transfer-Encoding: base64/);
  // The bytes are carried through verbatim, not re-encoded or decoded en route.
  assert.match(mime, new RegExp(Buffer.from("the-bytes").toString("base64")));
  // The body is still there alongside it.
  assert.match(mime, /body/);
});

test("several attachments all land", async () => {
  const mime = (
    await buildMimeMessage({
      ...BASE,
      attachments: [
        { filename: "a.pdf", mimeType: "application/pdf", contentBase64: "AAA=" },
        { filename: "b.png", mimeType: "image/png", contentBase64: "BBB=" },
      ],
    })
  ).toString();

  assert.match(mime, /filename=a.pdf/);
  assert.match(mime, /filename=b.png/);
});

test("attachments ride alongside an HTML alternative", async () => {
  const mime = (
    await buildMimeMessage({
      ...BASE,
      html: "<p>body</p>",
      attachments: [{ filename: "a.csv", mimeType: "text/csv", contentBase64: "QSxC" }],
    })
  ).toString();

  assert.match(mime, /multipart\/alternative/);
  assert.match(mime, /filename=a.csv/);
});
