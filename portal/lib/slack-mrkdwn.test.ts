/**
 * Markdown on its way into Slack.
 *
 * The bug this covers is what a person sees: an agent's answer arriving with
 * `## What I built`, `**bold**` and `[PR](url)` printed as their own source,
 * because Slack's `text` is `mrkdwn` and not Markdown. So the cases below are
 * mostly "this construct no longer shows its markup", plus the two properties
 * that let the translation sit at the transport instead of at every caller:
 * that it is idempotent, and that it leaves text already written as `mrkdwn`
 * exactly as it is.
 *
 * Run: node --test --experimental-strip-types lib/slack-mrkdwn.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { toMrkdwn } from "./slack-mrkdwn.ts";

// --- Emphasis ---

test("bold becomes Slack's single asterisk", () => {
  assert.equal(toMrkdwn("the **important** part"), "the *important* part");
  assert.equal(toMrkdwn("the __important__ part"), "the *important* part");
});

test("bold italic keeps both", () => {
  assert.equal(toMrkdwn("***very***"), "*_very_*");
  assert.equal(toMrkdwn("___very___"), "*_very_*");
});

test("strikethrough loses the doubled tilde", () => {
  assert.equal(toMrkdwn("~~gone~~"), "~gone~");
});

test("single-asterisk bold and single-underscore italic are already mrkdwn", () => {
  // This is the property that makes the translation safe at the transport: the
  // control API's `*[from]*` attribution shares this function with agent prose.
  assert.equal(toMrkdwn("*[Caddie]* on it"), "*[Caddie]* on it");
  assert.equal(toMrkdwn("_maybe_"), "_maybe_");
});

test("a lone asterisk is not emphasis and is left alone", () => {
  assert.equal(toMrkdwn("2 ** 8 is 256"), "2 ** 8 is 256");
});

// --- Links ---

test("a Markdown link becomes a Slack link", () => {
  assert.equal(
    toMrkdwn("see [PR #53](https://github.com/o/r/pull/53) for the diff"),
    "see <https://github.com/o/r/pull/53|PR #53> for the diff",
  );
});

test("a link title is dropped, and an image reads as its alt text", () => {
  assert.equal(toMrkdwn('[PR](https://x/y "hover")'), "<https://x/y|PR>");
  assert.equal(toMrkdwn("![a chart](https://x/c.png)"), "<https://x/c.png|a chart>");
});

test("a bold label survives inside the link", () => {
  assert.equal(toMrkdwn("[**PR**](https://x/y)"), "<https://x/y|*PR*>");
});

test("an existing Slack link or mention is not touched", () => {
  assert.equal(toMrkdwn("<https://x/y|View trace>"), "<https://x/y|View trace>");
  assert.equal(toMrkdwn("thanks <@U123>"), "thanks <@U123>");
});

test("a bare URL is wrapped, so Slack's autolinker cannot overreach", () => {
  assert.equal(toMrkdwn("https://example.com/a_b_c"), "<https://example.com/a_b_c>");
});

test("bold that ends on a link keeps the marker out of the address", () => {
  assert.equal(
    toMrkdwn("**PR is open: https://github.com/o/r/pull/59**"),
    "*PR is open: <https://github.com/o/r/pull/59>*",
  );
  assert.equal(toMrkdwn("_see https://x/y_"), "_see <https://x/y>_");
});

test("sentence punctuation after a link stays in the sentence", () => {
  assert.equal(toMrkdwn("see https://x/y."), "see <https://x/y>.");
  assert.equal(toMrkdwn("(see https://x/y)"), "(see <https://x/y>)");
  assert.equal(
    toMrkdwn("https://en.wikipedia.org/wiki/Caddie_(golf)"),
    "<https://en.wikipedia.org/wiki/Caddie_(golf)>",
  );
});

test("a URL in a code span or an existing link is not wrapped again", () => {
  assert.equal(toMrkdwn("run `curl https://x/y`"), "run `curl https://x/y`");
  assert.equal(toMrkdwn("[PR](https://x/y)"), "<https://x/y|PR>");
  assert.equal(toMrkdwn("<https://x/y|View trace>"), "<https://x/y|View trace>");
});

// --- Headings and lists ---

test("a heading becomes a bold line, because Slack has none", () => {
  assert.equal(toMrkdwn("## What I built"), "*What I built*");
  assert.equal(toMrkdwn("### Verification ###"), "*Verification*");
});

test("a hash that isn't a heading stays a hash", () => {
  assert.equal(toMrkdwn("#hashtag"), "#hashtag");
  assert.equal(toMrkdwn("fixes #53"), "fixes #53");
});

test("bullets become real bullets, nested ones a sub-marker", () => {
  assert.equal(
    toMrkdwn("- first\n* second\n  - nested"),
    "• first\n• second\n  ◦ nested",
  );
});

test("a numbered list is already legible and is left alone", () => {
  assert.equal(toMrkdwn("1. first\n2. second"), "1. first\n2. second");
});

test("a blockquote is already mrkdwn", () => {
  assert.equal(toMrkdwn("> quoted"), "> quoted");
});

// --- Code ---

test("inline code is verbatim, markup and all", () => {
  assert.equal(toMrkdwn("run `pnpm -C portal test`"), "run `pnpm -C portal test`");
  assert.equal(toMrkdwn("`**not bold**`"), "`**not bold**`");
});

test("a fenced block passes through untranslated", () => {
  const input = "before\n```ts\nconst a = **x**;\n// [not](a-link)\n```\nafter **bold**";
  assert.equal(
    toMrkdwn(input),
    "before\n```ts\nconst a = **x**;\n// [not](a-link)\n```\nafter *bold*",
  );
});

test("a tilde fence is rewritten to the backtick fence Slack renders", () => {
  assert.equal(toMrkdwn("~~~\nraw\n~~~"), "```\nraw\n```");
});

test("an unterminated fence swallows the rest, as Slack does", () => {
  assert.equal(toMrkdwn("text **bold**\n```\nnot **translated**"),
    "text *bold*\n```\nnot **translated**");
});

// --- Tables ---

test("a pipe table becomes aligned columns in a code block", () => {
  const input = [
    "| Situation | What it does |",
    "| --- | --- |",
    "| Fix is here | Opens a PR |",
    "| It isn't | Asks |",
  ].join("\n");
  assert.equal(
    toMrkdwn(input),
    [
      "```",
      "Situation    What it does",
      "-----------  ------------",
      "Fix is here  Opens a PR",
      "It isn't     Asks",
      "```",
    ].join("\n"),
  );
});

test("a table cell's markup is flattened, since a code block is verbatim", () => {
  const input = "| What |\n| --- |\n| the **[PR](https://x/y)** |";
  assert.equal(
    toMrkdwn(input),
    ["```", "What", "--------------------", "the PR (https://x/y)", "```"].join("\n"),
  );
});

test("a sentence with a pipe in it is not a table", () => {
  const line = "piped it through | grep -c foo";
  assert.equal(toMrkdwn(line), line);
});

test("prose around a table is still translated", () => {
  assert.equal(
    toMrkdwn("**Routes:**\n| A |\n| - |\n| b |\nand **after**"),
    "*Routes:*\n```\nA\n-\nb\n```\nand *after*",
  );
});

// --- The properties the transport relies on ---

test("translating twice changes nothing the second time", () => {
  const input = [
    "## What I built",
    "",
    "The **branch** now lives on the conversation — see [PR #53](https://x/53).",
    "",
    "- `branch` on the record",
    "  - out to the container",
    "- ~~pinned~~ last-write-wins",
    "",
    "| Field | Where |",
    "| --- | --- |",
    "| branch | conversations |",
    "",
    "```sh",
    "pnpm -C portal test",
    "```",
    "",
    "*[Caddie]* <https://x/trace|View trace>",
    "",
    "**Open: https://github.com/o/r/pull/59**",
  ].join("\n");

  const once = toMrkdwn(input);
  assert.equal(toMrkdwn(once), once, "a second pass must be a no-op");
  assert.ok(!once.includes("**"), "no doubled asterisks survive");
  assert.ok(!once.includes("## "), "no heading markup survives");
  assert.ok(!once.includes("](" ), "no Markdown link survives");
  assert.ok(once.includes("<https://x/53|PR #53>"), "the link became a Slack link");
  assert.ok(once.includes("<https://x/trace|View trace>"), "the trace link is intact");
});

test("empty and whitespace input come back unharmed", () => {
  assert.equal(toMrkdwn(""), "");
  assert.equal(toMrkdwn("\n\n"), "\n\n");
});
