/**
 * Tests for integration-settings (pure logic) and the integrations it backs:
 * what the settings API reveals, how a form submission merges, and that the
 * vault routes onto real fields.
 *
 * Run: node --test --experimental-strip-types lib/integration-settings.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { applyUpdate, complete, viewOf, type Stored } from "./integration-settings.ts";
import { INTEGRATIONS, integrationByKey } from "./integrations.ts";
import { GITHUB } from "./github-settings.ts";
import { LANGFUSE } from "./langfuse-settings.ts";
import { SLACK } from "./slack-settings.ts";
import { SETTINGS } from "./vault.ts";

function ok<F extends string>(r: { settings: Stored<F> } | { error: string }): Stored<F> {
  assert.ok("settings" in r, "error" in r ? r.error : "");
  return r.settings;
}

function err(r: { settings: unknown } | { error: string }): string {
  assert.ok("error" in r, "expected an error");
  return r.error;
}

const SLACK_FULL = { botToken: "xoxb-1", appToken: "xapp-1", signingSecret: "sig", codeChannelProfile: "coding" };

test("the view never carries a secret, only whether it is set", () => {
  const v = viewOf(SLACK, SLACK_FULL);
  assert.deepEqual(v.values, { codeChannelProfile: "coding" });
  assert.deepEqual(v.secretsSet, { botToken: true, appToken: true, signingSecret: true });
  assert.equal(v.configured, true);
  assert.ok(!JSON.stringify(v).includes("xoxb-1"));
});

test("an unset integration is a blank, unconfigured view", () => {
  const v = viewOf(GITHUB, null);
  assert.deepEqual(v, { values: { webhookRepos: "", reviewerBots: "" }, secretsSet: { webhookSecret: false }, configured: false });
});

test("a blank secret keeps the stored one; a blank non-secret clears it", () => {
  const s = ok(applyUpdate(SLACK, SLACK_FULL, { botToken: "", appToken: " ", codeChannelProfile: "" }));
  assert.deepEqual(s, { botToken: "xoxb-1", appToken: "xapp-1", signingSecret: "sig" });
});

test("a new secret replaces the stored one", () => {
  assert.equal(ok(applyUpdate(SLACK, SLACK_FULL, { botToken: "xoxb-2" })).botToken, "xoxb-2");
});

test("required fields must end up set; optional ones needn't", () => {
  assert.match(err(applyUpdate(SLACK, null, { botToken: "xoxb-1" })), /Missing: App-level token/);
  assert.deepEqual(ok(applyUpdate(GITHUB, null, { webhookSecret: "s" })), { webhookSecret: "s" });
});

test("fields that aren't in the spec are dropped", () => {
  assert.deepEqual(ok(applyUpdate(GITHUB, null, { webhookSecret: "s", installation: "x" })), { webhookSecret: "s" });
});

test("tokens are checked for the prefix their console shows", () => {
  assert.match(err(applyUpdate(SLACK, null, { botToken: "xapp-1", appToken: "xapp-1" })), /Bot token: .*xoxb-/);
  assert.match(err(applyUpdate(LANGFUSE, null, { publicKey: "sk-lf-1", secretKey: "sk-lf-1" })), /pk-lf-/);
});

test("the Langfuse base URL must be a URL and loses its trailing slash", () => {
  const base = { publicKey: "pk-lf-1", secretKey: "sk-lf-1" };
  assert.equal(ok(applyUpdate(LANGFUSE, null, { ...base, baseUrl: "https://lf.example.com/" })).baseUrl, "https://lf.example.com");
  assert.match(err(applyUpdate(LANGFUSE, null, { ...base, baseUrl: "lf.example.com" })), /Base URL/);
});

test("GitHub repos normalize to the comma list repoAllowed reads", () => {
  const s = ok(applyUpdate(GITHUB, null, { webhookSecret: "s", webhookRepos: "MatildaAI/*,  owner/name\nother/x" }));
  assert.equal(s.webhookRepos, "MatildaAI/*,owner/name,other/x");
  assert.match(err(applyUpdate(GITHUB, null, { webhookSecret: "s", webhookRepos: "just-a-name" })), /owner\/name/);
});

test("GitHub reviewer bots normalize to the comma list reviewerBotAllowed reads", () => {
  const s = ok(
    applyUpdate(GITHUB, null, {
      webhookSecret: "s",
      reviewerBots: "github-actions[bot],  MatildaAI/matilda:reviewer[bot]\nowner/*:x[bot]",
    }),
  );
  assert.equal(s.reviewerBots, "github-actions[bot],MatildaAI/matilda:reviewer[bot],owner/*:x[bot]");
  assert.match(
    err(applyUpdate(GITHUB, null, { webhookSecret: "s", reviewerBots: "owner/name:" })),
    /bot login/,
  );
});

test("complete is null until every required field is set", () => {
  assert.equal(complete(LANGFUSE, { publicKey: "pk-lf-1" }), null);
  assert.ok(complete(LANGFUSE, { publicKey: "pk-lf-1", secretKey: "sk-lf-1" }));
});

test("every vault name for an integration lands on one of its fields, and every field has one", () => {
  for (const spec of Object.values(INTEGRATIONS)) {
    const routed = SETTINGS[spec.key];
    assert.ok(routed, `${spec.key} has no vault names`);
    assert.deepEqual(Object.values(routed).sort(), Object.keys(spec.fields).sort(), spec.key);
    assert.equal(integrationByKey(spec.key), spec);
  }
});
