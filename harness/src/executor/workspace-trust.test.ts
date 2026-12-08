import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtemp, readFile, rm, writeFile, stat } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import { claudeConfigPath, trustWorkspace } from "./workspace-trust.js";

describe("trustWorkspace", () => {
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(resolve(tmpdir(), "caddie-trust-"));
  });

  afterEach(async () => {
    await rm(home, { recursive: true, force: true });
  });

  async function config(): Promise<Record<string, any>> {
    return JSON.parse(await readFile(claudeConfigPath(home), "utf-8"));
  }

  it("records trust for the workspace when there is no config at all", async () => {
    expect(await trustWorkspace({ workspace: "/workspace", home })).toBe(true);
    expect((await config()).projects["/workspace"].hasTrustDialogAccepted).toBe(true);
  });

  it("keeps the CLI's own state and other projects", async () => {
    await writeFile(
      claudeConfigPath(home),
      JSON.stringify({
        numStartups: 7,
        projects: { "/elsewhere": { allowedTools: [], hasTrustDialogAccepted: false } },
      })
    );

    await trustWorkspace({ workspace: "/workspace", home });

    const after = await config();
    // The reason this merges rather than writes a fresh file: clobbering it
    // would fix trust by breaking onboarding, cached flags and every other
    // project's record.
    expect(after.numStartups).toBe(7);
    expect(after.projects["/elsewhere"]).toEqual({
      allowedTools: [],
      hasTrustDialogAccepted: false,
    });
    expect(after.projects["/workspace"].hasTrustDialogAccepted).toBe(true);
  });

  it("preserves the workspace's other project fields", async () => {
    await writeFile(
      claudeConfigPath(home),
      JSON.stringify({
        projects: { "/workspace": { allowedTools: ["Bash"], hasTrustDialogAccepted: false } },
      })
    );

    expect(await trustWorkspace({ workspace: "/workspace", home })).toBe(true);

    const entry = (await config()).projects["/workspace"];
    expect(entry.allowedTools).toEqual(["Bash"]);
    expect(entry.hasTrustDialogAccepted).toBe(true);
  });

  it("is a no-op when the workspace is already trusted", async () => {
    await trustWorkspace({ workspace: "/workspace", home });
    const before = await stat(claudeConfigPath(home));

    // A container that stayed awake between turns calls this on every run.
    expect(await trustWorkspace({ workspace: "/workspace", home })).toBe(false);
    expect((await stat(claudeConfigPath(home))).mtimeMs).toBe(before.mtimeMs);
  });

  it("treats an unparseable config as absent rather than refusing", async () => {
    await writeFile(claudeConfigPath(home), "{ not json");

    expect(await trustWorkspace({ workspace: "/workspace", home })).toBe(true);
    expect((await config()).projects["/workspace"].hasTrustDialogAccepted).toBe(true);
  });

  it("writes the config private to the user", async () => {
    await trustWorkspace({ workspace: "/workspace", home });
    expect((await stat(claudeConfigPath(home))).mode & 0o777).toBe(0o600);
  });
});
