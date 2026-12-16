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

async function withAgentDir(envFile: string | undefined, fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "github-token-"));
  try {
    if (envFile !== undefined) await writeFile(join(dir, ".env"), envFile);
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("reads GH_TOKEN from the agent's .env, where an install keeps it", async () => {
  await withAgentDir("OTHER=x\nGH_TOKEN= from-agent \n", async (dir) => {
    assert.equal(await githubToken(dir), "from-agent");
  });
});

test("ignores the portal's own environment: the agent's .env is the one place", async () => {
  const saved = process.env.GH_TOKEN;
  process.env.GH_TOKEN = "from-portal";
  try {
    await withAgentDir("GH_TOKEN=from-agent\n", async (dir) => {
      assert.equal(await githubToken(dir), "from-agent");
    });
    await withAgentDir(undefined, async (dir) => {
      assert.equal(await githubToken(dir), undefined);
    });
  } finally {
    if (saved === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = saved;
  }
});

test("ignores the retired GITHUB_TOKEN name", async () => {
  await withAgentDir("GITHUB_TOKEN=old\n", async (dir) => {
    assert.equal(await githubToken(dir), undefined);
  });
});

test("is undefined with no agent .env, or an empty value", async () => {
  await withAgentDir(undefined, async (dir) => assert.equal(await githubToken(dir), undefined));
  await withAgentDir("GH_TOKEN=\n", async (dir) => assert.equal(await githubToken(dir), undefined));
});
