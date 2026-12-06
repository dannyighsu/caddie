import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execSync } from "child_process";
import { writeFileSync, mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

const SCRIPT = join(__dirname, "turn-limit-warning.sh");

/**
 * Run the hook with a deliberately bare environment.
 *
 * `process.env` is not safe to inherit here: when the suite runs inside a live
 * agent session it carries that session's own `HARNESS_*` values, which used to
 * make every threshold test silently pass with no output. A hook test has to
 * see only what it sets.
 */
function runHook(transcriptPath: string, maxTurns?: number): string {
  const input = JSON.stringify({ transcript_path: transcriptPath });
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: process.env.HOME ?? tmpdir(),
  };
  if (maxTurns !== undefined) env.HARNESS_MAX_TURNS = String(maxTurns);
  try {
    return execSync(`echo '${input}' | bash "${SCRIPT}"`, { env, encoding: "utf-8" }).trim();
  } catch (e: any) {
    return e.stdout?.trim() ?? "";
  }
}

interface TranscriptShape {
  /** Assistant entries in the turn currently being worked on. */
  assistantTurns: number;
  /** Completed earlier turns, as a resumed conversation has. */
  previousTurns?: number;
  /** Interleave a tool-result user entry after each assistant entry. */
  withToolResults?: boolean;
  /** Add this many subagent (sidechain) assistant entries to the current turn. */
  sidechainTurns?: number;
}

/**
 * A transcript in the shape Claude Code actually writes: `type`-keyed entries,
 * tool results recorded as user entries, subagent work flagged `isSidechain`.
 */
function makeTranscript(shape: TranscriptShape | number): string {
  const {
    assistantTurns,
    previousTurns = 0,
    withToolResults = true,
    sidechainTurns = 0,
  } = typeof shape === "number" ? { assistantTurns: shape } : shape;

  const lines: string[] = [];
  const userTurn = (text: string) =>
    JSON.stringify({ type: "user", message: { role: "user", content: text } });
  const assistantTurn = (text: string, isSidechain = false) =>
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text }] },
      ...(isSidechain ? { isSidechain: true } : {}),
    });
  const toolResult = () =>
    JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
    });

  // Earlier turns of the same conversation — each one its own budget, already spent.
  for (let t = 0; t < previousTurns; t++) {
    lines.push(userTurn(`earlier message ${t}`));
    for (let i = 0; i < 140; i++) {
      lines.push(assistantTurn(`earlier turn ${t} step ${i}`));
      if (withToolResults) lines.push(toolResult());
    }
  }

  lines.push(userTurn("the message being handled now"));
  for (let i = 0; i < assistantTurns; i++) {
    lines.push(assistantTurn(`step ${i}`));
    if (withToolResults) lines.push(toolResult());
  }
  for (let i = 0; i < sidechainTurns; i++) {
    lines.push(assistantTurn(`subagent step ${i}`, true));
  }

  const dir = join(tmpdir(), `turn-limit-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "transcript.jsonl");
  writeFileSync(path, lines.join("\n"));
  return path;
}

let tmpPaths: string[] = [];

beforeEach(() => {
  tmpPaths = [];
});

afterEach(() => {
  for (const p of tmpPaths) rmSync(p, { recursive: true, force: true });
});

function tracked(path: string): string {
  tmpPaths.push(join(path, ".."));
  return path;
}

/** The warning text, or "" when the hook stayed quiet. */
function contextOf(output: string): string {
  if (output === "") return "";
  return JSON.parse(output).hookSpecificOutput.additionalContext as string;
}

describe("turn-limit-warning.sh", () => {
  it("emits no output when well below the limit", () => {
    expect(runHook(tracked(makeTranscript(50)), 150)).toBe("");
  });

  it("emits no output at 21 turns remaining", () => {
    expect(runHook(tracked(makeTranscript(129)), 150)).toBe("");
  });

  it("emits NOTICE at 20 turns remaining", () => {
    const output = runHook(tracked(makeTranscript(130)), 150);
    expect(output).not.toBe("");
    expect(JSON.parse(output).hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(contextOf(output)).toContain("TURN LIMIT NOTICE");
    expect(contextOf(output)).toContain("20 of 150 turns left");
  });

  it("emits WARNING at 10 turns remaining", () => {
    const output = runHook(tracked(makeTranscript(140)), 150);
    expect(contextOf(output)).toContain("TURN LIMIT WARNING");
    expect(contextOf(output)).toContain("10 turns left");
  });

  it("emits CRITICAL at 5 turns remaining", () => {
    const output = runHook(tracked(makeTranscript(145)), 150);
    expect(contextOf(output)).toContain("CRITICAL");
    expect(contextOf(output)).toContain("5 turns left");
  });

  it("emits CRITICAL at 0 turns remaining", () => {
    const output = runHook(tracked(makeTranscript(150)), 150);
    expect(contextOf(output)).toContain("CRITICAL");
    expect(contextOf(output)).toContain("0 turns left");
  });

  it("clamps remaining to 0 when over max", () => {
    expect(contextOf(runHook(tracked(makeTranscript(160)), 150))).toContain("0 turns left");
  });

  it("uses default max turns of 150 when the env var is not set", () => {
    expect(contextOf(runHook(tracked(makeTranscript(135))))).toContain("150");
  });

  describe("the budget is this turn's, not the conversation's", () => {
    it("ignores turns spent on earlier messages of a resumed conversation", () => {
      // The reason this hook exists in this form: a session is held open across
      // turns, so the transcript carries every earlier turn. Counting those
      // tells the agent to stop on its first tool call of a fresh message.
      const tp = tracked(makeTranscript({ assistantTurns: 3, previousTurns: 4 }));
      expect(runHook(tp, 150)).toBe("");
    });

    it("still warns when the current turn is the one that's long", () => {
      const tp = tracked(makeTranscript({ assistantTurns: 145, previousTurns: 2 }));
      expect(contextOf(runHook(tp, 150))).toContain("5 turns left");
    });

    it("does not let a tool result reset the count", () => {
      // Tool results are user-type entries. If they reset the budget, the
      // warning never fires at all — every assistant step is followed by one.
      const withResults = tracked(makeTranscript({ assistantTurns: 145, withToolResults: true }));
      const withoutResults = tracked(
        makeTranscript({ assistantTurns: 145, withToolResults: false })
      );
      expect(contextOf(runHook(withResults, 150))).toContain("5 turns left");
      expect(contextOf(runHook(withoutResults, 150))).toContain("5 turns left");
    });

    it("counts a response written as several content blocks once", () => {
      // The CLI writes thinking, text and each tool call as separate entries
      // sharing one message.id; --max-turns counts the response, not the blocks.
      const dir = join(tmpdir(), `turn-limit-blocks-${Date.now()}`);
      mkdirSync(dir, { recursive: true });
      tmpPaths.push(dir);
      const lines = [JSON.stringify({ type: "user", message: { role: "user", content: "go" } })];
      for (let i = 0; i < 100; i++) {
        for (const block of ["thinking", "text", "tool_use"]) {
          lines.push(
            JSON.stringify({
              type: "assistant",
              message: { id: `msg_${i}`, role: "assistant", content: [{ type: block }] },
            })
          );
        }
        lines.push(
          JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "tool_result", content: "ok" }] },
          })
        );
      }
      const path = join(dir, "transcript.jsonl");
      writeFileSync(path, lines.join("\n"));
      // 300 entries, but 100 responses: well inside a 150 budget.
      expect(runHook(path, 150)).toBe("");
      expect(contextOf(runHook(path, 105))).toContain("5 turns left");
    });

    it("does not charge a subagent's turns to the parent", () => {
      const tp = tracked(makeTranscript({ assistantTurns: 100, sidechainTurns: 60 }));
      expect(runHook(tp, 150)).toBe("");
    });
  });

  it("produces no output for a missing transcript", () => {
    expect(runHook("/nonexistent/path.jsonl", 150)).toBe("");
  });

  it("produces no output for empty input", () => {
    try {
      const result = execSync(`echo '{}' | bash "${SCRIPT}"`, {
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HARNESS_MAX_TURNS: "150" },
        encoding: "utf-8",
      }).trim();
      expect(result).toBe("");
    } catch (e: any) {
      expect(e.stdout?.trim() ?? "").toBe("");
    }
  });

  it("stays quiet rather than guessing when the transcript is unparseable", () => {
    const dir = join(tmpdir(), `turn-limit-garbage-${Date.now()}`);
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "transcript.jsonl");
    writeFileSync(path, "not json at all\n{partial\n");
    tmpPaths.push(dir);
    // Unreadable lines are skipped, so this is a zero-turn turn: no warning.
    expect(runHook(path, 150)).toBe("");
  });
});
