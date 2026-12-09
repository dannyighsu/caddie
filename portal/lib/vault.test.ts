/**
 * Tests for vault (pure logic): where a vault secret lands, and how a pull
 * merges into an env file without losing what's already there.
 *
 * Run: node --test --experimental-strip-types lib/vault.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { documentedNames, mergeEnv, parseEnvText, routeOf } from "./vault.ts";

test("routes each kind of vault name to its destination", () => {
  assert.deepEqual(routeOf("TELEGRAM_BOT_TOKEN"), { kind: "portal-env", name: "TELEGRAM_BOT_TOKEN" });
  // The harness reads GITHUB_TOKEN too, so unlike the webhook secret it stays in the environment.
  assert.deepEqual(routeOf("GITHUB_TOKEN"), { kind: "portal-env", name: "GITHUB_TOKEN" });
  assert.deepEqual(routeOf("SLACK_BOT_TOKEN"), { kind: "setting", key: "slack_config", field: "botToken" });
  assert.deepEqual(routeOf("GITHUB_WEBHOOK_SECRET"), {
    kind: "setting",
    key: "github_config",
    field: "webhookSecret",
  });
  assert.deepEqual(routeOf("AGENT__GH_TOKEN"), { kind: "agent-env", name: "GH_TOKEN" });
  assert.deepEqual(routeOf("ARTIFACTS_R2_ACCOUNT_ID"), {
    kind: "setting",
    key: "artifacts_config",
    field: "accountId",
  });
  assert.deepEqual(routeOf("LINEAR_CLIENT_SECRET"), {
    kind: "setting",
    key: "linear_config",
    field: "clientSecret",
  });
  assert.equal(routeOf("PERSONA_MD").kind, "file");
  assert.deepEqual(routeOf("SECRETS_LOCAL_JSON"), {
    kind: "file",
    path: "harness/secrets.local.json",
    mode: 0o644,
  });
  assert.deepEqual(routeOf("POSTGRES_URL"), { kind: "per-machine", name: "POSTGRES_URL" });
});

test("refuses names that can't be an env variable", () => {
  assert.deepEqual(routeOf("slack token"), { kind: "invalid" });
  assert.deepEqual(routeOf("AGENT__lower"), { kind: "invalid" });
});

test("documentedNames reads set and commented-out variables, not the retired list", () => {
  const example = [
    "POSTGRES_URL=postgresql://user:password@localhost:5432/caddie",
    "# NOTION_INTERNAL_TOKEN=ntn_...",
    "#   RESEND_API_KEY, RESEND_WEBHOOK_SECRET",
  ].join("\n");
  assert.deepEqual([...documentedNames(example)].sort(), ["NOTION_INTERNAL_TOKEN", "POSTGRES_URL"]);
});

test("parseEnvText strips matching quotes and lets the last assignment win", () => {
  const env = parseEnvText(`A="one"\nB='two'\nA=three\n# C=4`);
  assert.equal(env.get("A"), "three");
  assert.equal(env.get("B"), "two");
  assert.equal(env.has("C"), false);
});

test("mergeEnv fills commented-out lines in place and appends the rest", () => {
  const text = "# --- Notion\n# NOTION_INTERNAL_TOKEN=ntn_...\nREDIS_URL=redis://localhost:6379\n";
  const r = mergeEnv(text, new Map([["NOTION_INTERNAL_TOKEN", "ntn_real"], ["SLACK_BOT_TOKEN", "xoxb"]]), false);
  assert.equal(
    r.text,
    "# --- Notion\nNOTION_INTERNAL_TOKEN=ntn_real\nREDIS_URL=redis://localhost:6379\n\nSLACK_BOT_TOKEN=xoxb\n",
  );
  assert.deepEqual(r.added.sort(), ["NOTION_INTERNAL_TOKEN", "SLACK_BOT_TOKEN"]);
  assert.deepEqual(r.conflicts, []);
});

test("mergeEnv keeps a differing local value unless forced, and fills an empty one", () => {
  const text = "GOOGLE_CLIENT_ID=local\nGOOGLE_CLIENT_SECRET=\n";
  const incoming = new Map([["GOOGLE_CLIENT_ID", "vault"], ["GOOGLE_CLIENT_SECRET", "s3cret"]]);

  const kept = mergeEnv(text, incoming, false);
  assert.equal(kept.text, "GOOGLE_CLIENT_ID=local\nGOOGLE_CLIENT_SECRET=s3cret\n");
  assert.deepEqual(kept.conflicts, ["GOOGLE_CLIENT_ID"]);
  assert.deepEqual(kept.added, ["GOOGLE_CLIENT_SECRET"]);

  const forced = mergeEnv(text, incoming, true);
  assert.equal(forced.text, "GOOGLE_CLIENT_ID=vault\nGOOGLE_CLIENT_SECRET=s3cret\n");
  assert.deepEqual(forced.changed, ["GOOGLE_CLIENT_ID"]);
});

test("mergeEnv overwrites a value still at the template's placeholder", () => {
  const text = "GOOGLE_CLIENT_ID=xxxxxxxx.apps.googleusercontent.com\n";
  const placeholders = new Map([["GOOGLE_CLIENT_ID", "xxxxxxxx.apps.googleusercontent.com"]]);
  const r = mergeEnv(text, new Map([["GOOGLE_CLIENT_ID", "123.apps.googleusercontent.com"]]), false, placeholders);
  assert.equal(r.text, "GOOGLE_CLIENT_ID=123.apps.googleusercontent.com\n");
  assert.deepEqual(r.added, ["GOOGLE_CLIENT_ID"]);
});

test("mergeEnv is a no-op when the values already match", () => {
  const text = "A=1\n";
  const r = mergeEnv(text, new Map([["A", "1"]]), false);
  assert.equal(r.text, text);
  assert.deepEqual([r.added, r.changed, r.conflicts], [[], [], []]);
});
