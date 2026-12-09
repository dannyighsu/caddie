/**
 * The two rules a self-closing session's report has to obey — MAT-182's design
 * decision, as code rather than as prompting:
 *
 *  - it is never empty and never silent about where the work stands;
 *  - an open pull request is allowed, and the consequence of closing anyway is
 *    *in the report*, not left to the agent remembering to write it.
 */

import { describe, expect, it } from "vitest";
// @ts-expect-error — a plain .mjs module with no type declarations.
import { composeReport, validate } from "./close-session-report.mjs";

const delivered = { summary: "Delivered on branch mat-182.", prState: "none" };

describe("what a closing report refuses to be", () => {
  it("refuses an empty report", () => {
    for (const summary of [undefined, "", "   "]) {
      expect(validate({ ...delivered, summary }), `summary ${JSON.stringify(summary)}`).toMatch(
        /needs a `summary`/
      );
    }
  });

  it("refuses to close without saying where the work stands", () => {
    expect(validate({ summary: "done" })).toMatch(/prState/);
    expect(validate({ summary: "done", prState: "maybe" })).toMatch(/prState/);
  });

  it("refuses an open or merged PR it cannot link", () => {
    for (const prState of ["open", "merged"]) {
      expect(validate({ summary: "done", prState }), prState).toMatch(/needs `pr`/);
      expect(validate({ summary: "done", prState, pr: "  " }), prState).toMatch(/needs `pr`/);
    }
  });

  it("accepts a session that produced no PR, with no PR named", () => {
    expect(validate(delivered)).toBeNull();
    expect(validate({ summary: "done", prState: "open", pr: "org/repo#1" })).toBeNull();
  });
});

describe("what the report says", () => {
  it("says an open PR is unmerged, and that review won't reach the channel", () => {
    const report = composeReport({
      summary: "Opened for review.",
      prState: "open",
      pr: "https://github.com/o/r/pull/9",
    });
    expect(report).toContain("Opened for review.");
    expect(report).toContain("https://github.com/o/r/pull/9 still open and unmerged");
    expect(report).toContain("will not reach this channel");
  });

  it("links a merged PR the agent didn't name, and doesn't repeat one it did", () => {
    const pr = "https://github.com/o/r/pull/9";
    expect(composeReport({ summary: "Merged.", prState: "merged", pr })).toContain(
      `Pull request: ${pr} (merged).`
    );
    const named = composeReport({ summary: `Merged in ${pr}.`, prState: "merged", pr });
    expect(named).toBe(`Merged in ${pr}.`);
  });

  it("adds nothing to a session that produced no PR", () => {
    expect(composeReport(delivered)).toBe("Delivered on branch mat-182.");
  });
});
