/**
 * Tests for how the webhook learns which session a pull request belongs to:
 * the session marker in a PR body (`sessionPrMarker`), how it is classified on
 * every `pull_request` event, and the checks `recordSessionClaim` makes before
 * recording the pair.
 *
 * These are the 2026-12-09 failures as cases: a session whose opening turn was
 * orphaned by a redeploy never recorded its branch (MAT-188's merge of
 * MatildaAI/matilda#786 found nobody), and a session's follow-up PR in a second
 * repo was never recorded at all (MAT-187, MatildaAI/matilda#785).
 *
 * Run: node --test --experimental-strip-types lib/github-session-refs.test.ts
 */

import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";

import {
  classifyEvent,
  sessionFromPrBody,
  sessionPrMarker,
  type SessionClaim,
} from "./github-webhook.ts";
import { recordSessionClaim } from "./github-handler.ts";
import { primeTeamRoster } from "./team.ts";

beforeEach(() => {
  primeTeamRoster([
    { id: "danny", name: "Danny", emails: ["d@example.com"], githubLogin: "dannyighsu", isOwner: true },
  ]);
});

const CONV = "0b6f6c2e-6a3e-4d55-9a4b-6f0c1d2e3f40";
const OTHER = "9a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d";
const MATILDA = "MatildaAI/matilda";

function prPayload(action: string, body: string | null, prOver: Record<string, unknown> = {}) {
  return {
    action,
    repository: { full_name: MATILDA },
    sender: { login: "dannyighsu" },
    pull_request: {
      number: 786,
      title: "Recover from a malformed tool call",
      html_url: `https://github.com/${MATILDA}/pull/786`,
      body,
      user: { login: "DannyIghsu", type: "User" },
      merged: action === "closed",
      head: { ref: "mat-188-malformed-tool-call-recovery", sha: "abc", repo: { full_name: MATILDA } },
      base: { ref: "main" },
      ...prOver,
    },
  };
}

const withMarker = `Fixes the recovery path.\n\n${sessionPrMarker(CONV)}\n`;

// --- The marker ---

test("the marker round-trips, and is not the comment marker", () => {
  assert.equal(sessionFromPrBody(withMarker), CONV);
  // GitHub doesn't touch the body, but a person editing it might upper-case it.
  assert.equal(sessionFromPrBody(sessionPrMarker(CONV.toUpperCase())), CONV);
  assert.equal(sessionFromPrBody("<!-- caddie-session -->"), undefined);
  assert.equal(sessionFromPrBody(null), undefined);
  assert.equal(sessionFromPrBody("no marker"), undefined);
});

test("a quoted marker names nobody, and neither do two different ones", () => {
  assert.equal(sessionFromPrBody(`> ${sessionPrMarker(CONV)}`), undefined);
  assert.equal(sessionFromPrBody(`${sessionPrMarker(CONV)}\n${sessionPrMarker(OTHER)}`), undefined);
  // The same marker twice — the agent's and the runner's — is still one.
  assert.equal(sessionFromPrBody(`${sessionPrMarker(CONV)}\n\n${sessionPrMarker(CONV)}`), CONV);
});

// --- Classification ---

const expectedClaim: SessionClaim = {
  conversationId: CONV,
  repo: MATILDA,
  branch: "mat-188-malformed-tool-call-recovery",
  prRepo: MATILDA,
  prNumber: 786,
  author: "dannyighsu",
};

test("a merge whose body carries the marker claims its branch as well as closing", () => {
  // The case that matters most: the opening was missed (the turn that opened
  // the PR was orphaned), and the merge itself is the first thing heard.
  const c = classifyEvent("pull_request", prPayload("closed", withMarker));
  assert.equal(c.kind, "closed");
  assert.deepEqual("claim" in c && c.claim, expectedClaim);
});

for (const action of ["opened", "reopened", "synchronize"]) {
  test(`pull_request ${action} with the marker is a mergeability check that also claims`, () => {
    const c = classifyEvent("pull_request", prPayload(action, withMarker));
    assert.equal(c.kind, "check");
    assert.deepEqual("claim" in c && c.claim, expectedClaim);
  });
}

test("an edited body with the marker — the runner's stamp — is a claim on its own", () => {
  const c = classifyEvent(
    "pull_request",
    prPayload("edited", withMarker),
  );
  assert.deepEqual(c, { kind: "claim", claim: expectedClaim });
});

test("without the marker nothing is claimed, and nothing else changes", () => {
  const opened = classifyEvent("pull_request", prPayload("opened", "A person's PR"));
  assert.equal(opened.kind, "check");
  assert.equal("claim" in opened && opened.claim, false);
  assert.equal(classifyEvent("pull_request", prPayload("edited", "A person's PR")).kind, "ignored");
});

test("a fork's PR claims the fork's branch, which is where the session pushed", () => {
  const c = classifyEvent(
    "pull_request",
    prPayload("opened", withMarker, {
      head: { ref: "fix", sha: "abc", repo: { full_name: "dannyighsu/matilda" } },
    }),
  );
  assert.equal("claim" in c && c.claim?.repo, "dannyighsu/matilda");
  assert.equal("claim" in c && c.claim?.prRepo, MATILDA);
});

// --- Recording ---

function recorder(conversation: { external_id: string | null } | null = { external_id: "slack:C0MAT188" }) {
  const recorded: [string, string, string][] = [];
  return {
    recorded,
    deps: {
      lookup: async () => conversation,
      record: async (id: string, repo: string, branch: string) => {
        recorded.push([id, repo, branch]);
      },
    },
  };
}

test("a team member's PR naming a session records its pair — in whichever repo it is", async () => {
  const { deps, recorded } = recorder();
  assert.equal(await recordSessionClaim(expectedClaim, deps), true);
  assert.deepEqual(recorded, [[CONV, MATILDA, "mat-188-malformed-tool-call-recovery"]]);
});

test("a stranger who copied the marker into their own PR records nothing", async () => {
  // On a public repo the marker is readable in any session PR's body.
  const { deps, recorded } = recorder();
  assert.equal(await recordSessionClaim({ ...expectedClaim, author: "someone-else" }, deps), false);
  assert.equal(await recordSessionClaim({ ...expectedClaim, author: undefined }, deps), false);
  assert.deepEqual(recorded, []);
});

test("a marker naming no session, or a conversation that isn't one, records nothing", async () => {
  for (const conversation of [null, { external_id: "slack:C1:1700000000.1" }, { external_id: null }]) {
    const { deps, recorded } = recorder(conversation);
    assert.equal(await recordSessionClaim(expectedClaim, deps), false);
    assert.deepEqual(recorded, []);
  }
});

test("a write that fails is logged, not thrown at the webhook", async () => {
  const { deps } = recorder();
  const failing = {
    ...deps,
    record: async () => {
      throw new Error("insert or update on table violates foreign key constraint");
    },
  };
  assert.equal(await recordSessionClaim(expectedClaim, failing), false);
});
