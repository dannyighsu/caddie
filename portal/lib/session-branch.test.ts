/**
 * The conversation's memory of a coding session's branch.
 *
 * What's under test is the rule a container cannot be trusted to supply: that
 * the branch name survives from one turn to the next on the orchestrator's
 * side, including across the turns that go wrong. The sequence test at the
 * bottom is the point of the whole field — it is a session whose container
 * slept, and the question is whether the next turn is still told where its work
 * is.
 *
 * Run: node --test --experimental-strip-types lib/session-branch.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { branchForTurn, branchAfterRun, refAfterRun } from "./session-branch.ts";

// --- Out to the container ---

test("a session's turn is handed the branch on its record", () => {
  assert.equal(branchForTurn({ branch: "mat-164-branch-name" }), "mat-164-branch-name");
});

test("a first turn is handed nothing, because no branch exists yet", () => {
  // Omitted rather than null: the agent names the branch on turn one, and the
  // result is what brings the name home.
  assert.equal(branchForTurn({ branch: null }), undefined);
});

// --- Home from the run ---

test("the branch the run reports becomes the record", () => {
  assert.equal(branchAfterRun({ branch: null }, { branch: "fix-the-bug" }), "fix-the-bug");
});

test("a turn that switched branches corrects the record", () => {
  // Observed from the work tree, so this is the turn saying where the code
  // actually is — not the orchestrator guessing it stayed put.
  assert.equal(
    branchAfterRun({ branch: "fix-the-bug" }, { branch: "fix-the-bug-take-2" }),
    "fix-the-bug-take-2"
  );
});

test("work rescued onto wip/ points the next turn at where the code is", () => {
  // The runner moves work left on the default branch to `wip/<lane>`. The next
  // turn has to recover from there, so that is what the record has to say.
  assert.equal(
    branchAfterRun({ branch: "main" }, { branch: "wip/conv-77" }),
    "wip/conv-77"
  );
});

test("an unchanged branch is not rewritten", () => {
  // The ordinary turn. Nothing to write, so nothing is written.
  assert.equal(branchAfterRun({ branch: "fix-the-bug" }, { branch: "fix-the-bug" }), null);
});

test("a run that reports no branch leaves the record alone", () => {
  // The failure this field exists to prevent: a dispatch that never reached a
  // container, or a turn that only read code, must not make the conversation
  // forget the branch at the same moment the disk did.
  assert.equal(branchAfterRun({ branch: "fix-the-bug" }, {}), null);
  assert.equal(branchAfterRun({ branch: "fix-the-bug" }, { branch: "" }), null);
});

test("a conversation that is not a coding session never acquires a branch", () => {
  assert.equal(branchAfterRun({ branch: null }, {}), null);
});

// --- Across turns ---

test("the branch survives a sleep, a failed dispatch and a read-only turn", () => {
  // A conversation record, as the portal would hold it.
  const conversation = { branch: null as string | null };
  const turn = (result: { branch?: string }) => {
    const handed = branchForTurn(conversation);
    const next = branchAfterRun(conversation, result);
    if (next) conversation.branch = next;
    return handed;
  };

  // Turn one: nothing to hand it. The agent names the branch and the runner
  // reports what it found in the work tree.
  assert.equal(turn({ branch: "mat-164-the-task" }), undefined);
  assert.equal(conversation.branch, "mat-164-the-task");

  // Turn two: the container is still awake, so this is the easy case.
  assert.equal(turn({ branch: "mat-164-the-task" }), "mat-164-the-task");

  // Turn three: the executor was unreachable, so the result carries no branch
  // at all. The record must not be cleared by a turn that never ran.
  assert.equal(turn({}), "mat-164-the-task");
  assert.equal(conversation.branch, "mat-164-the-task");

  // Turn four: the container slept and came back with an empty disk. This is
  // the turn the whole field is for — it is handed the name, so it can
  // re-clone and check the branch out instead of trusting its own memory.
  assert.equal(turn({ branch: "mat-164-the-task" }), "mat-164-the-task");

  // Turn five answers a question without touching the checkout; still no loss.
  assert.equal(turn({}), "mat-164-the-task");
  assert.equal(conversation.branch, "mat-164-the-task");
});

// --- The pair GitHub routes on ---

test("a finished turn's branch is recorded against the repo the session opened on", () => {
  assert.deepEqual(
    refAfterRun({ repo: "dannyighsu/caddie" }, { branch: "session-routing-durability" }),
    { repo: "dannyighsu/caddie", branch: "session-routing-durability" }
  );
});

test("a rescue branch routes; nothing is recorded without a repo or a branch", () => {
  assert.deepEqual(refAfterRun({ repo: "o/r" }, { branch: "wip/conv-77" }), {
    repo: "o/r",
    branch: "wip/conv-77",
  });
  assert.equal(refAfterRun({ repo: null }, { branch: "fix" }), null);
  assert.equal(refAfterRun({ repo: "o/r" }, {}), null);
});

test("a turn that ended on a shared branch doesn't claim it for routing", () => {
  // A read-only turn ends clean on `main`. Recording that pair would make
  // every failing CI run on main a turn of this session.
  for (const branch of ["main", "master", "develop", "trunk", "HEAD"]) {
    assert.equal(refAfterRun({ repo: "o/r" }, { branch }), null, branch);
  }
});
