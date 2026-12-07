/**
 * Tests for rendering forwarded/shared Slack messages into message text.
 *
 * Run: node --test --experimental-strip-types lib/slack-forwards.test.ts
 * (also wired as `pnpm test` in package.json)
 *
 * The attachment bodies follow Slack's message-unfurl payload: a forward's
 * content arrives here, not in the event's `text`.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attachmentFiles,
  messageText,
  renderAttachments,
  type SlackAttachment,
} from "./slack-forwards.ts";

/** A forward of Jane's #general message, as Slack sends it. */
const forward = (over: Partial<SlackAttachment> = {}): SlackAttachment => ({
  is_msg_unfurl: true,
  is_share: true,
  author_name: "Jane Doe",
  channel_name: "general",
  channel_id: "C024BE91L",
  ts: "1580000000.000400",
  text: "The venue got back to us, Friday at 12 works.",
  fallback: "[January 26th, 2020] jane: The venue got back to us, Friday at 12 works.",
  from_url: "https://team.slack.com/archives/C024BE91L/p1580000000000400",
  ...over,
});

test("a bare forward becomes the message text, with attribution", () => {
  const text = messageText("", [forward()]);
  assert.equal(
    text,
    "[forwarded Slack message from Jane Doe in #general on 2020-01-26]\n" +
      "The venue got back to us, Friday at 12 works.\n" +
      "https://team.slack.com/archives/C024BE91L/p1580000000000400",
  );
});

test("a comment typed with the forward comes first", () => {
  const text = messageText("  can you confirm this?  ", [forward()]);
  assert.match(text, /^can you confirm this\?\n\n\[forwarded Slack message/);
});

test("the fallback stands in when Slack sends no text", () => {
  const text = renderAttachments([forward({ text: undefined })]);
  assert.match(text, /\[January 26th, 2020\] jane:/);
});

test("missing attribution fields are left out rather than rendered empty", () => {
  const text = renderAttachments([
    { is_msg_unfurl: true, text: "no author, no channel, no ts" },
  ]);
  assert.equal(text, "[forwarded Slack message]\nno author, no channel, no ts");
});

test("an unparseable timestamp is dropped, not rendered as a bad date", () => {
  for (const ts of ["", "not-a-ts", "0"]) {
    const text = renderAttachments([forward({ ts })]);
    assert.equal(text.includes("on "), false, ts);
    assert.match(text, /from Jane Doe in #general\]/, ts);
  }
});

test("several forwards in one message each get their own block", () => {
  const text = renderAttachments([
    forward({ text: "first" }),
    forward({ author_name: "Bob", text: "second" }),
  ]);
  assert.equal(text.split("[forwarded Slack message").length - 1, 2);
  assert.match(text, /first/);
  assert.match(text, /second/);
});

test("an attachment that isn't a message share is labelled as an attachment", () => {
  const text = renderAttachments([
    { title: "Azuridge Hotel", title_link: "https://azuridgehotel.com", text: "Calgary venue" },
  ]);
  assert.equal(text, "[attached: Azuridge Hotel]\nCalgary venue\nhttps://azuridgehotel.com");
});

test("an attachment with nothing in it renders nothing", () => {
  assert.equal(renderAttachments([{ is_msg_unfurl: true }]), "");
  assert.equal(renderAttachments([{}, { text: "   " }]), "");
  assert.equal(renderAttachments([]), "");
  assert.equal(renderAttachments(undefined), "");
});

test("the sender's words survive when the attachments render to nothing", () => {
  assert.equal(messageText("what's on today?", [{ is_msg_unfurl: true }]), "what's on today?");
  assert.equal(messageText("what's on today?", undefined), "what's on today?");
});

test("files on a forwarded message are collected for download, and named in the text", () => {
  const file = { id: "F1", name: "quote.pdf" };
  const attachments = [forward({ files: [file] })];
  assert.deepEqual(attachmentFiles(attachments), [file]);
  assert.match(renderAttachments(attachments), /\(file: quote\.pdf\)/);
});

test("a forward of nothing but a file still has content to hand over", () => {
  const attachments = [forward({ text: undefined, fallback: undefined, files: [{ name: "a.png" }] })];
  assert.match(renderAttachments(attachments), /\(file: a\.png\)/);
  assert.equal(attachmentFiles(attachments).length, 1);
});

test("no attachments means no files", () => {
  assert.deepEqual(attachmentFiles(undefined), []);
  assert.deepEqual(attachmentFiles([forward()]), []);
});
