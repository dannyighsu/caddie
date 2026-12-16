/**
 * Tests for github: where the webhook's GitHub client finds its token.
 *
 * Run: node --test --experimental-strip-types lib/github.test.ts
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { githubToken } from "./github.ts";

async function agentDirWith(envFile: string | undefined): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "github-token-"));
  if (envFile !== undefined) await writeFile(join(dir, ".env"), envFile);
  return dir;
}

test("reads GH_TOKEN from the portal's own environment first", async () => {
  const dir = await agentDirWith("GH_TOKEN=from-agent\n");
  try {
    assert.equal(await githubToken({ GH_TOKEN: " from-portal " }, dir), "from-portal");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("falls through to the agent's .env, where an install keeps GH_TOKEN", async () => {
  const dir = await agentDirWith("OTHER=x\nGH_TOKEN=from-agent\n");
  try {
    assert.equal(await githubToken({}, dir), "from-agent");
    assert.equal(await githubToken({ GH_TOKEN: "  " }, dir), "from-agent");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ignores the retired GITHUB_TOKEN name in both places", async () => {
  const dir = await agentDirWith("GITHUB_TOKEN=old-agent\n");
  try {
    assert.equal(await githubToken({ GITHUB_TOKEN: "old-portal" }, dir), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("is undefined with no token and no agent .env", async () => {
  const dir = await agentDirWith(undefined);
  try {
    assert.equal(await githubToken({}, dir), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
