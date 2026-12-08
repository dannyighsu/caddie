import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import { createSandbox } from "./sandbox.ts";
import { FAKE_TEAM } from "./team.ts";

/** A config source that isn't there: the sandbox copies `config/` only if it exists. */
const NO_CONFIG = resolve(tmpdir(), "sandbox-test-no-such-config");

/**
 * The persona is the one thing in the agent definition the sandbox supplies
 * itself. Both halves matter: without it the launcher refuses to run on any
 * clone that has no install-local PERSONA.md (every cloud container), and with
 * the install's own the same case would grade differently per machine.
 */
describe("createSandbox: the agent identity", () => {
  let runDir: string;
  let persona: string;

  beforeAll(async () => {
    runDir = await mkdtemp(resolve(tmpdir(), "sandbox-test-"));
    // A `configDir` that does not exist, so the test never reads the machine's
    // live config — which would need the roster out of the portal's Postgres.
    const sandbox = await createSandbox({ runDir: resolve(runDir, "run"), configDir: NO_CONFIG });
    persona = await readFile(resolve(sandbox.agentDir, "PERSONA.md"), "utf-8");
  });

  afterAll(async () => {
    await rm(runDir, { recursive: true, force: true });
  });

  it("writes a PERSONA.md, so a clone without one can still launch", () => {
    expect(persona).toMatch(/# Persona: Buri/);
  });

  it("names the fake team the committed cases are written against", () => {
    for (const member of FAKE_TEAM) expect(persona).toContain(member.name);
  });

  it("prefers the fixture over an install's own persona, so grades are reproducible", async () => {
    // A machine that does have a live PERSONA.md: it is copied with the rest of
    // the agent definition, and must then be replaced rather than kept.
    const live = resolve(import.meta.dirname, "..", "..", "harness", "agent", "PERSONA.md");
    const had = await readFile(live, "utf-8").catch(() => null);
    await writeFile(live, "# Persona: Someone Else\n\nYou serve a different household.\n");
    try {
      const sandbox = await createSandbox({
        runDir: resolve(runDir, "with-live-persona"),
        configDir: NO_CONFIG,
      });
      const used = await readFile(resolve(sandbox.agentDir, "PERSONA.md"), "utf-8");
      expect(used).not.toContain("Someone Else");
      expect(used).toMatch(/# Persona: Buri/);
    } finally {
      if (had === null) await rm(live, { force: true });
      else await writeFile(live, had);
    }
  });
});
