/**
 * Tests for conversation-history (pure logic).
 *
 * Run: node --test --experimental-strip-types lib/conversation-history.test.ts
 * (also wired as `pnpm test` in package.json)
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { renderHistoryLines } from "./conversation-history.ts";
import { primeTeamRoster } from "./team.ts";
import type { Message } from "./db.ts";

function msg(role: "user" | "assistant", content: string): Message {
  return { role, content, timestamp: new Date().toISOString() };
}

test("renderHistoryLines keeps turns in chronological order", () => {
  const lines = renderHistoryLines([
    msg("user", "what type of event is it?"),
    msg("assistant", "a wedding"),
  ]);

  assert.equal(lines.length, 2);
  assert.match(lines[0], /what type of event/);
  assert.match(lines[1], /a wedding/);
});

test("renderHistoryLines does not truncate a long message that fits the budget", () => {
  // The old flat 1000-char cap beheaded exactly this: a long, detail-heavy
  // reply whose substance sits past the opening paragraph.
  const detail = "pricing tier ".repeat(500); // ~6.5k chars
  const lines = renderHistoryLines([msg("user", detail)]);

  assert.equal(lines.length, 1);
  assert.ok(lines[0].includes(detail), "full message survives into the prompt");
  assert.ok(!lines[0].includes("truncated"));
});

test("renderHistoryLines spends the budget newest-first", () => {
  const filler = "x".repeat(40_000);
  const lines = renderHistoryLines([
    msg("user", filler),
    msg("assistant", filler),
    msg("user", "the latest thing they asked"),
  ]);

  // Newest turn is intact; the oldest gives way once the budget is gone.
  assert.match(lines[lines.length - 1], /the latest thing they asked$/);
  assert.ok(!lines[lines.length - 1].includes("truncated"));
  assert.ok(lines.length < 3 || lines[0].includes("truncated"));
});

test("renderHistoryLines marks a message it had to cut", () => {
  const lines = renderHistoryLines([
    msg("user", "y".repeat(80_000)),
    msg("assistant", "ok"),
  ]);

  assert.match(lines[0], /truncated — \d+ more characters/);
});

test("renderHistoryLines labels each turn by speaker", () => {
  const lines = renderHistoryLines([msg("assistant", "hi"), msg("user", "hello")]);

  assert.match(lines[0], /^\[Assistant\]: /);
  assert.match(lines[1], /^\[User\]: /);
});

test("renderHistoryLines shows a purged message as a placeholder, never its text", () => {
  const purged: Message = {
    role: "user",
    content: "",
    timestamp: new Date().toISOString(),
    sender: { kind: "guest" },
    purged: { at: new Date().toISOString(), reason: "phishing", by: "agent" },
  };
  const lines = renderHistoryLines([msg("assistant", "sent the brochure"), purged, msg("assistant", "noted")]);
  assert.equal(lines.length, 3);
  assert.equal(lines[1], "[Guest]: [removed — suspected phishing]");
});

test("renderHistoryLines labels a team member by roster name, and a removed one by raw id", () => {
  primeTeamRoster([{ id: "alex", name: "Alex", emails: ["alex@team.example"], isOwner: true }]);
  const from = (userId: string): Message => ({
    ...msg("user", `hi from ${userId}`),
    sender: { kind: "authenticated", userId },
  });
  const lines = renderHistoryLines([from("alex"), from("someone-who-left")]);

  assert.match(lines[0], /Alex/);
  assert.match(lines[1], /someone-who-left/);
});

test("a message the orchestrator sent into a session is labelled as the orchestrator's, not the member's", () => {
  primeTeamRoster([{ id: "danny", name: "Danny", emails: [], isOwner: true }]);
  const lines = renderHistoryLines([
    { role: "user", content: "fix it", timestamp: "t1", sender: { kind: "authenticated", userId: "danny" } },
    {
      role: "user",
      content: "also add a test",
      timestamp: "t2",
      sender: { kind: "authenticated", userId: "danny", via: "orchestrator" },
    },
  ] satisfies Message[]);
  assert.deepEqual(lines, ["[Danny]: fix it", "[Orchestrator, on behalf of Danny]: also add a test"]);
});
