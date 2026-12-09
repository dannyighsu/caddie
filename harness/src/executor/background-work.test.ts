/**
 * Detecting background work a turn walked away from.
 *
 * The fixtures here are the shapes Claude Code actually writes — a background
 * `Bash` launch recording `backgroundTaskId` / `backgroundOutputPath` on the
 * entry's `toolUseResult`, and a completion arriving as a `queued_command`
 * attachment holding a `<task-notification>` block. They were taken from a real
 * transcript rather than imagined, because the whole mechanism rests on those
 * field names and a test built on guesses would pass while the runner saw
 * nothing.
 *
 * What matters in both directions: a turn that stranded its suite is caught,
 * and a turn that collected it is left alone. The second is the one that costs
 * money if it regresses — every false positive is a model turn.
 */
import { describe, it, expect } from "vitest";
import {
  backgroundWorkNudge,
  describeUnfinishedBackgroundWork,
  NUDGE_HEADER,
  pendingBackgroundWork,
  subagentFinished,
} from "./background-work.js";

function toolUse(
  id: string,
  name: string,
  input: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    ...extra,
  });
}

function toolResult(
  toolUseId: string,
  content: string,
  toolUseResult?: Record<string, unknown>,
  extra: Record<string, unknown> = {}
): string {
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
    },
    ...(toolUseResult ? { toolUseResult } : {}),
    ...extra,
  });
}

function notification(taskId: string, status = "completed"): string {
  return JSON.stringify({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      prompt:
        `<task-notification>\n<task-id>${taskId}</task-id>\n` +
        `<status>${status}</status>\n<summary>Background command done</summary>\n` +
        `</task-notification>`,
    },
  });
}

const OUTPUT_PATH = "/tmp/claude-0/-workspace/sess-1/tasks/bx6rfsfef.output";

/** A turn that launched the matilda suite in the background. */
function launchedSuite(extraResultFields: Record<string, unknown> = {}): string[] {
  return [
    toolUse("toolu_1", "Bash", {
      command: "pnpm test --filter matilda",
      description: "Run the matilda suite",
      run_in_background: true,
    }),
    toolResult(
      "toolu_1",
      "Command running in background with ID: bx6rfsfef. Output is being written to: " +
        `${OUTPUT_PATH}.`,
      {
        stdout: "",
        stderr: "",
        interrupted: false,
        backgroundTaskId: "bx6rfsfef",
        backgroundOutputPath: OUTPUT_PATH,
        ...extraResultFields,
      }
    ),
  ];
}

describe("pendingBackgroundWork", () => {
  it("catches the suite a turn started and never read", () => {
    const pending = pendingBackgroundWork(launchedSuite().join("\n"));

    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe("bx6rfsfef");
    expect(pending[0].tool).toBe("Bash");
    expect(pending[0].label).toContain("pnpm test --filter matilda");
    expect(pending[0].outputPath).toBe(OUTPUT_PATH);
    // The ordinary case: the engine is holding the shell, so it can still be
    // collected rather than re-run.
    expect(pending[0].diesWithTurn).toBe(false);
  });

  it("is quiet once BashOutput has read it to a terminal status", () => {
    const jsonl = [
      ...launchedSuite(),
      toolUse("toolu_2", "BashOutput", { bash_id: "bx6rfsfef" }),
      toolResult("toolu_2", "<status>completed</status>\n42 tests passed"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("is quiet once the engine delivered the completion into the conversation", () => {
    // The interactive loop working as designed: the notification re-invoked the
    // model, so the result was not stranded.
    const jsonl = [...launchedSuite(), notification("bx6rfsfef")].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("still reports a shell that was only polled mid-flight", () => {
    // A `BashOutput` on a running shell is partial output, not the result. This
    // is the case a laxer rule would wave through, and it is exactly the
    // original failure: the agent looked once, saw nothing, and ended the turn.
    const jsonl = [
      ...launchedSuite(),
      toolUse("toolu_2", "BashOutput", { bash_id: "bx6rfsfef" }),
      toolResult("toolu_2", "<status>running</status>\n(no output yet)"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toHaveLength(1);
  });

  it("counts reading the output file as collecting it", () => {
    const jsonl = [
      ...launchedSuite(),
      toolUse("toolu_2", "Read", { file_path: OUTPUT_PATH }),
      toolResult("toolu_2", "42 tests passed"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("counts the output path named inside a longer command", () => {
    // How it usually looks in practice: the path is one argument of a shell
    // command, not the whole value. An exact match misses this, which is a
    // near-miss observed on a real transcript rather than a hypothetical.
    const jsonl = [
      ...launchedSuite(),
      toolUse("toolu_2", "Bash", {
        command: `grep -q "tests passed" ${OUTPUT_PATH} && cat ${OUTPUT_PATH}`,
        description: "Check the suite output",
      }),
      toolResult("toolu_2", "42 tests passed"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("counts killing it as accounting for it", () => {
    const jsonl = [
      ...launchedSuite(),
      toolUse("toolu_2", "TaskStop", { task_id: "bx6rfsfef" }),
      toolResult("toolu_2", "stopped"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("ignores a foreground command, however long it took", () => {
    const jsonl = [
      toolUse("toolu_1", "Bash", { command: "pnpm test", description: "Run the suite" }),
      toolResult("toolu_1", "42 tests passed", { stdout: "42 tests passed", stderr: "" }),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("flags a shell the CLI will kill at the final response", () => {
    // `backgroundEndsWithFinalResponse` is the CLI's own signal that no
    // completion notification can follow. A continuation cannot read this one.
    const pending = pendingBackgroundWork(
      launchedSuite({ backgroundEndsWithFinalResponse: true }).join("\n")
    );

    expect(pending).toHaveLength(1);
    expect(pending[0].diesWithTurn).toBe(true);
  });

  it("leaves a subagent's own background work out of it", () => {
    // A sidechain is a subagent's transcript. Its shells die with it and are
    // not the main agent's to collect — counting them would nudge every turn
    // that ever used a subagent.
    const jsonl = launchedSuite()
      .map((line) => JSON.stringify({ ...JSON.parse(line), isSidechain: true }))
      .join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("catches a background subagent that was never collected", () => {
    const jsonl = [
      toolUse("toolu_1", "Agent", {
        description: "Review conventions",
        prompt: "Check the diff against AGENTS.md",
        run_in_background: true,
      }),
      toolResult("toolu_1", "Agent launched: convention-review", {
        agentId: "agent_01abc",
      }),
    ].join("\n");

    const pending = pendingBackgroundWork(jsonl);
    expect(pending).toHaveLength(1);
    expect(pending[0].tool).toBe("Agent");
    expect(pending[0].label).toContain("Review conventions");
  });

  it("is quiet when the subagent reported back", () => {
    const jsonl = [
      toolUse("toolu_1", "Agent", {
        description: "Review conventions",
        run_in_background: true,
      }),
      toolResult("toolu_1", "Agent launched: convention-review", { agentId: "agent_01abc" }),
      notification("agent_01abc"),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("catches a subagent call the turn ended in the middle of", () => {
    // Launched, no result at all: the engine was still holding it when the turn
    // ended, so nothing was ever collected.
    const jsonl = toolUse("toolu_1", "Agent", {
      description: "Review conventions",
      run_in_background: true,
    });

    expect(pendingBackgroundWork(jsonl)).toHaveLength(1);
  });

  it("ignores a synchronous subagent, which reported before the turn ended", () => {
    const jsonl = [
      toolUse("toolu_1", "Agent", {
        description: "Review conventions",
        run_in_background: false,
      }),
      toolResult("toolu_1", "Looks fine."),
    ].join("\n");

    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("carries on past a line it cannot parse", () => {
    // A transcript with one odd line is still a transcript; dropping the turn
    // around it would lose the very launch we are looking for.
    const jsonl = ["{not json at all", "", ...launchedSuite()].join("\n");

    expect(pendingBackgroundWork(jsonl)).toHaveLength(1);
  });

  it("reports nothing for an empty transcript", () => {
    expect(pendingBackgroundWork("")).toEqual([]);
  });
});

/**
 * A subagent that reports through `SubagentHandback` (MAT-186).
 *
 * Shapes from Claude Code's own schema: the `Agent` call's result says only
 * where the report went (`status: "completed"`, `handback: "send"`), and the
 * report arrives as a queued message opening `<agent-message from="<id>">`,
 * stamped with the sender's task id. No `<task-notification>` ever follows,
 * which is why a check that waited for one nudged every turn after.
 */
describe("a subagent that hands its report back", () => {
  const AGENT_ID = "a0123456789abcdef";

  function foregroundReview(): string[] {
    return [
      toolUse("toolu_r", "Agent", {
        description: "Convention review",
        prompt: "Check the diff against AGENTS.md",
        run_in_background: false,
      }),
      toolResult(
        "toolu_r",
        `The agent's report was delivered to you as a message from ${AGENT_ID} ` +
          `(its SubagentHandback call).`,
        { status: "completed", agentId: AGENT_ID, handback: "send" }
      ),
    ];
  }

  function handback(asAttachment = true): string {
    const prompt =
      `<agent-message from="${AGENT_ID}" from-name="convention-review">\n` +
      `  Two findings: ...\n</agent-message>`;
    const origin = { kind: "peer", senderTaskId: AGENT_ID, handback: true };
    return asAttachment
      ? JSON.stringify({
          type: "attachment",
          attachment: { type: "queued_command", prompt, origin },
        })
      : JSON.stringify({
          type: "user",
          isMeta: true,
          origin,
          message: { role: "user", content: [{ type: "text", text: prompt }] },
        });
  }

  it("is collected once the hand-back reaches the conversation", () => {
    expect(pendingBackgroundWork([...foregroundReview(), handback()].join("\n"))).toEqual([]);
  });

  it("is collected whether the hand-back is an attachment or a user message", () => {
    expect(pendingBackgroundWork([...foregroundReview(), handback(false)].join("\n"))).toEqual(
      []
    );
  });

  it("is still pending when the pointer came back and the report never did", () => {
    const pending = pendingBackgroundWork(foregroundReview().join("\n"));
    expect(pending).toHaveLength(1);
    expect(pending[0].id).toBe(AGENT_ID);
  });

  it("ignores a foreground subagent whose result was the report", () => {
    const jsonl = [
      toolUse("toolu_r", "Agent", { description: "Review", run_in_background: false }),
      toolResult("toolu_r", "Looks fine.", { status: "completed", agentId: AGENT_ID }),
    ].join("\n");
    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("ignores a hand-back that was withheld, since nothing will ever arrive", () => {
    const jsonl = [
      toolUse("toolu_r", "Agent", { description: "Review", run_in_background: false }),
      toolResult("toolu_r", "The report was withheld.", {
        status: "completed",
        agentId: AGENT_ID,
        handback: "withheld",
      }),
    ].join("\n");
    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("collects a background subagent by a hand-back from its id", () => {
    const jsonl = [
      toolUse("toolu_r", "Agent", { description: "Review", run_in_background: true }),
      toolResult("toolu_r", "Async agent launched.", {
        status: "async_launched",
        agentId: AGENT_ID,
        outputFile: "/tmp/tasks/a0123.output",
      }),
      handback(),
    ].join("\n");
    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("collects a background subagent whose output file was read", () => {
    const jsonl = [
      toolUse("toolu_r", "Agent", { description: "Review", run_in_background: true }),
      toolResult("toolu_r", "Async agent launched.", {
        status: "async_launched",
        agentId: AGENT_ID,
        outputFile: "/tmp/tasks/a0123.output",
      }),
      toolUse("toolu_read", "Read", { file_path: "/tmp/tasks/a0123.output" }),
    ].join("\n");
    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("drops it when the engine says the task is gone", () => {
    // The incident: `TaskStop` answered `No task found with ID`. The same
    // answer to any call naming the id means there is nothing left to read.
    const jsonl = [
      ...foregroundReview(),
      toolUse("toolu_out", "TaskOutput", { task_id: AGENT_ID }),
      toolResult("toolu_out", `No task found with ID: ${AGENT_ID}`),
    ].join("\n");
    expect(pendingBackgroundWork(jsonl)).toEqual([]);
  });

  it("drops it when the subagent's own transcript shows it finished", () => {
    const own = JSON.stringify({
      type: "assistant",
      isSidechain: true,
      agentId: AGENT_ID,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_h", name: "SubagentHandback", input: {} }],
      },
    });
    const jsonl = foregroundReview().join("\n");

    expect(
      pendingBackgroundWork(jsonl, { subagentTranscripts: new Map([[AGENT_ID, own]]) })
    ).toEqual([]);
    // The same entry inline in the main transcript counts too.
    expect(pendingBackgroundWork(`${jsonl}\n${own}`)).toEqual([]);
  });

  it("reads a subagent transcript that ended its turn as finished", () => {
    const ended = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", stop_reason: "end_turn", content: [] },
    });
    const working = JSON.stringify({
      type: "assistant",
      message: { role: "assistant", stop_reason: "tool_use", content: [] },
    });
    expect(subagentFinished(ended)).toBe(true);
    expect(subagentFinished(working)).toBe(false);
  });
});

describe("whose work, and how often", () => {
  function nudge(text: string): string {
    return JSON.stringify({
      type: "user",
      message: { role: "user", content: `${NUDGE_HEADER}\n\n${text}` },
    });
  }

  it("leaves out launches from before this turn began", () => {
    const earlier = launchedSuite();
    const jsonl = [...earlier, JSON.stringify({ type: "user", message: { content: "New question" } })];

    expect(pendingBackgroundWork(jsonl.join("\n"), { fromLine: earlier.length })).toEqual([]);
    // Without the boundary it is the old, whole-session answer.
    expect(pendingBackgroundWork(jsonl.join("\n"))).toHaveLength(1);
  });

  it("counts the nudges already sent about each piece of work", () => {
    const once = [...launchedSuite(), nudge("- Bash (id `bx6rfsfef`): pnpm test")];
    expect(pendingBackgroundWork(once.join("\n"))[0].nudges).toBe(1);

    const twice = [...once, nudge("- Bash (id `bx6rfsfef`): pnpm test")];
    expect(pendingBackgroundWork(twice.join("\n"))[0].nudges).toBe(2);
  });

  it("does not count a nudge about some other task", () => {
    const jsonl = [...launchedSuite(), nudge("- Bash (id `other`): pnpm lint")];
    expect(pendingBackgroundWork(jsonl.join("\n"))[0].nudges).toBe(0);
  });
});

describe("backgroundWorkNudge", () => {
  it("names the work and says to collect it now", () => {
    const nudge = backgroundWorkNudge(pendingBackgroundWork(launchedSuite().join("\n")));

    expect(nudge).toContain("bx6rfsfef");
    expect(nudge).toContain("pnpm test --filter matilda");
    expect(nudge).toContain("BashOutput");
    // The reason, not just the instruction: a turn that understands why it is
    // being asked again does the right thing on its own next time.
    expect(nudge).toContain("one-shot");
    expect(nudge).toContain("Do not end this turn waiting again.");
  });

  it("tells it to re-run the work when the shell is already gone", () => {
    const nudge = backgroundWorkNudge(
      pendingBackgroundWork(launchedSuite({ backgroundEndsWithFinalResponse: true }).join("\n"))
    );

    // Pointing a turn at BashOutput for a shell the CLI has killed would send
    // it after output that no longer exists.
    expect(nudge).toContain("foreground");
    expect(nudge).toContain("no output");
  });
});

describe("describeUnfinishedBackgroundWork", () => {
  const pending = pendingBackgroundWork(launchedSuite().join("\n"));

  it("says nothing when nothing is pending", () => {
    expect(describeUnfinishedBackgroundWork([], "cap")).toBe("");
  });

  it("tells the person the turn's account is incomplete, and why", () => {
    const capped = describeUnfinishedBackgroundWork(pending, "cap");
    expect(capped).toContain("pnpm test --filter matilda");
    expect(capped).toContain("still didn't");

    const timedOut = describeUnfinishedBackgroundWork(pending, "timeout");
    expect(timedOut).toContain("wall-clock budget");

    const oneShot = describeUnfinishedBackgroundWork(pending, "no-session");
    expect(oneShot).toContain("one-shot");
  });
});
