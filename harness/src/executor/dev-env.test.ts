/**
 * `dev-env` (containers/dev-env/dev-env.mjs), run as the agent runs it: a real
 * process, in a real git checkout with a `.caddie/dev-env.json`. The manifests
 * here declare no services, so nothing but the env and secrets handling runs.
 * `DEV_ENV_STATE` keeps its state out of /var/lib.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { HARNESS_OWNED_FLOOR, harnessOwnedNames } from "./secrets.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const DEV_ENV = resolve(HERE, "../../../containers/dev-env/dev-env.mjs");
const HARNESS_ROOT = resolve(HERE, "../..");

const VALUES = {
  BEDROCK_ACCESS_KEY_ID: "AKIA-not-a-real-key-0001",
  BEDROCK_SECRET_ACCESS_KEY: "secret-access-value-0002",
};

let dir: string;
let repo: string;
let state: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "dev-env-test-"));
  repo = join(dir, "repo");
  state = join(dir, "state");
  await mkdir(join(repo, ".caddie"), { recursive: true });
  spawnSync("git", ["init", "-q"], { cwd: repo });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function manifest(body: object) {
  await writeFile(join(repo, ".caddie", "dev-env.json"), JSON.stringify(body));
}

function devEnv(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [DEV_ENV, ...args], {
    cwd: repo,
    encoding: "utf-8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      DEV_ENV_STATE: state,
      HARNESS_ROOT,
      ...env,
    },
  });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

async function stateFiles(): Promise<string> {
  const names = await readdir(state);
  const parts = await Promise.all(names.map((n) => readFile(join(state, n), "utf-8").catch(() => "")));
  return parts.join("\n");
}

describe("dev-env secrets", () => {
  it("passes a listed, exported secret to setup — and writes its name, never its value", async () => {
    await manifest({
      env: { REQUIRE_DB: "1" },
      secrets: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY"],
      setup: [{ name: "check", run: 'test "$BEDROCK_ACCESS_KEY_ID" = "AKIA-not-a-real-key-0001" && echo setup-saw-it' }],
    });
    const r = devEnv(["up"], VALUES);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("setup-saw-it");
    expect(r.out).toContain("secrets: passing BEDROCK_ACCESS_KEY_ID, BEDROCK_SECRET_ACCESS_KEY");

    const record = JSON.parse(await readFile(join(state, "secrets.json"), "utf-8"));
    expect(record).toEqual({
      listed: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY"],
      passed: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY"],
      unavailable: [],
    });

    // No value anywhere it wrote or said, env.sh included.
    const envSh = await readFile(join(state, "env.sh"), "utf-8");
    expect(envSh).toContain("export REQUIRE_DB='1'");
    for (const value of Object.values(VALUES)) {
      expect(r.out).not.toContain(value);
      expect(await stateFiles()).not.toContain(value);
    }

    const shown = devEnv(["env"], VALUES);
    expect(shown.out).toContain("values not shown: BEDROCK_ACCESS_KEY_ID BEDROCK_SECRET_ACCESS_KEY");
    for (const value of Object.values(VALUES)) expect(shown.out).not.toContain(value);
  });

  it("warns about a listed secret the run wasn't given, and carries on", async () => {
    await manifest({ secrets: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_REGION"] });
    const r = devEnv(["up"], { BEDROCK_ACCESS_KEY_ID: VALUES.BEDROCK_ACCESS_KEY_ID });
    expect(r.status, r.out).toBe(0);
    expect(r.out).toMatch(/warning: secret BEDROCK_REGION is unavailable/);
    const record = JSON.parse(await readFile(join(state, "secrets.json"), "utf-8"));
    expect(record.passed).toEqual(["BEDROCK_ACCESS_KEY_ID"]);
    expect(record.unavailable).toEqual(["BEDROCK_REGION"]);
  });

  it("records nothing for a secret the manifest doesn't list, exported or not", async () => {
    await manifest({ secrets: ["BEDROCK_REGION"] });
    const r = devEnv(["up"], { ...VALUES, BEDROCK_REGION: "us-west-2" });
    expect(r.status, r.out).toBe(0);
    const record = JSON.parse(await readFile(join(state, "secrets.json"), "utf-8"));
    expect(record.listed).toEqual(["BEDROCK_REGION"]);
    expect(record.passed).toEqual(["BEDROCK_REGION"]);
    expect(r.out).not.toContain("BEDROCK_ACCESS_KEY_ID");
  });

  it("writes an empty record for a manifest without secrets, so an old one doesn't linger", async () => {
    await manifest({ secrets: ["BEDROCK_REGION"] });
    expect(devEnv(["up"], { BEDROCK_REGION: "us-west-2" }).status).toBe(0);
    await manifest({ env: {} });
    expect(devEnv(["up"], { BEDROCK_REGION: "us-west-2" }).status).toBe(0);
    const record = JSON.parse(await readFile(join(state, "secrets.json"), "utf-8"));
    expect(record).toEqual({ listed: [], passed: [], unavailable: [] });
  });

  it.each(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "EXECUTOR_TOKEN", "ANTHROPIC_BASE_URL", "HOME"])(
    "refuses a manifest that lists the harness's own %s, and starts nothing",
    async (name) => {
      await manifest({ secrets: ["BEDROCK_ACCESS_KEY_ID", name], setup: [{ run: "echo should-not-run" }] });
      const r = devEnv(["up"], { ...VALUES, [name]: "harness-value-0003" });
      expect(r.status).toBe(1);
      expect(r.out).toContain(`secrets lists ${name}, which belongs to the harness`);
      expect(r.out).not.toContain("should-not-run");
      expect(r.out).not.toContain("harness-value-0003");
    }
  );

  it("refuses when the harness's names can't be read, rather than checking against nothing", async () => {
    await manifest({ secrets: ["BEDROCK_ACCESS_KEY_ID"] });
    const r = devEnv(["up"], { ...VALUES, HARNESS_ROOT: join(dir, "nowhere") });
    expect(r.status).toBe(1);
    expect(r.out).toContain("the harness's own names can't be read");
  });

  it.each([
    [{ secrets: "BEDROCK_REGION" }, "secrets must be a list of variable names"],
    [{ secrets: ["not-a-name"] }, '"not-a-name" is not a variable name'],
    [{ env: { BEDROCK_REGION: "x" }, secrets: ["BEDROCK_REGION"] }, "in both env and secrets"],
  ])("validates the names like env keys: %j", async (body, message) => {
    await manifest(body);
    const r = devEnv(["up"]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(message);
  });
});

describe("the harness-owned names", () => {
  it("dev-env's floor is the harness's floor, since it can't import it", async () => {
    const source = await readFile(DEV_ENV, "utf-8");
    const block = source.match(/const HARNESS_OWNED_FLOOR = \[([^\]]*)\]/)?.[1] ?? "";
    const names = [...block.matchAll(/"([A-Z_]+)"/g)].map((m) => m[1]);
    expect(names).toEqual([...HARNESS_OWNED_FLOOR]);
  });

  it("are the committed policy's exportable and harnessProvided plus the floor — not the install's overlay", async () => {
    const root = join(dir, "harness");
    await mkdir(root);
    await writeFile(
      join(root, "secrets.json"),
      JSON.stringify({ exportable: { MODEL_KEY: "why" }, harnessProvided: ["CADDIE_WORKSPACE"] })
    );
    await writeFile(join(root, "secrets.local.json"), JSON.stringify({ exportable: { BEDROCK_REGION: "staging" } }));
    const names = await harnessOwnedNames(root);
    expect(names.has("MODEL_KEY")).toBe(true);
    expect(names.has("CADDIE_WORKSPACE")).toBe(true);
    expect(names.has("GH_TOKEN")).toBe(true);
    expect(names.has("BEDROCK_REGION")).toBe(false);
  });
});

describe("dev-env stop", () => {
  it("needs no manifest and says when nothing was running", () => {
    const r = devEnv(["stop"]);
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("stopped: nothing was running");
  });
});
