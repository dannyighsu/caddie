/**
 * Guards the *shipped* `harness/secrets.json` against the loader that reads it,
 * the way permissions.shipped.test.ts guards the permission grid.
 *
 * Both failure modes this covers are silent. A policy file the loader can't
 * read is deny-all, so a cloud run comes up with no model credential and fails
 * inside Claude Code rather than at parse time. And a file that exports both
 * model credentials without declaring the conflict produces a run that works
 * perfectly while billing the API instead of the subscription it was given.
 */

import { describe, expect, it } from "vitest";
import { readFile } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { provisionRunEnv, secretScope, type SecretPolicy } from "./secrets.js";

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function shippedPolicy(): Promise<SecretPolicy> {
  const raw = await readFile(resolve(HARNESS_ROOT, "secrets.json"), "utf-8");
  const parsed = JSON.parse(raw) as Partial<SecretPolicy>;
  return {
    exportable: parsed.exportable ?? {},
    conflicts: parsed.conflicts ?? {},
    harnessProvided: parsed.harnessProvided ?? [],
  };
}

describe("shipped secrets.json", () => {
  it("parses, and states a reason for every exportable name", async () => {
    const policy = await shippedPolicy();
    expect(Object.keys(policy.exportable).length).toBeGreaterThan(0);
    for (const [name, reason] of Object.entries(policy.exportable)) {
      expect(typeof reason, `${name} needs a stated reason`).toBe("string");
      expect(reason.length, `${name}'s reason is too short to be one`).toBeGreaterThan(20);
    }
  });

  it("lets a cloud run authenticate on the subscription", async () => {
    // A container has no Claude login and no keychain. If this name stops
    // travelling, every cloud run fails at the first model call.
    const policy = await shippedPolicy();
    expect(secretScope("CLAUDE_CODE_OAUTH_TOKEN", policy)).toBe("exportable");
  });

  it("never ships an API key alongside the subscription token", async () => {
    // Claude Code ranks ANTHROPIC_API_KEY above CLAUDE_CODE_OAUTH_TOKEN and in
    // -p mode uses the key whenever it is set.
    const policy = await shippedPolicy();
    const { env, withheld } = provisionRunEnv({
      executor: "ephemeral",
      secrets: { ANTHROPIC_API_KEY: "sk-ant-x", CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-x" },
      policy,
    });
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-x");
    expect(withheld).toContain("ANTHROPIC_API_KEY");
  });

  it("keeps the install's other credentials at home", async () => {
    const policy = await shippedPolicy();
    for (const name of [
      "NOTION_INTERNAL_TOKEN",
      "GOOGLE_CLIENT_SECRET",
      "AWS_SECRET_ACCESS_KEY",
      "LINEAR_ACCESS_TOKEN",
      "SLACK_BOT_TOKEN",
    ]) {
      expect(secretScope(name, policy), `${name} must stay host-only`).toBe("host");
    }
  });
});
