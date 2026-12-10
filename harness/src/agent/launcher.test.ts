import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLauncher, resolveProfileCapabilities, DEFAULT_MAX_TURNS } from "./launcher.js";
import type { AgentRuntime, AgentRuntimeOutput } from "../runtime/types.js";
import * as fs from "fs/promises";
import { resolveCapabilities } from "../capability/mcp-resolver.js";
import { filterCapabilitiesByPolicy, isAllowed, resolveGrant } from "../policy/permissions.js";
import {
  journalConfig,
  watchJournal,
  detectConfigDrift,
  describeConfigDrift,
} from "./config-journal.js";
import { repoOwnedPaths } from "../executor/seeded-paths.js";
import { preflightHostedServers } from "../capability/mcp-preflight.js";

vi.mock("fs/promises");
vi.mock("../capability/mcp-resolver.js", () => ({
  resolveCapabilities: vi.fn().mockResolvedValue({
    servers: {},
    flags: [],
    disallowedTools: [],
    warnings: [],
    skipped: [],
  }),
}));
// The preflight dials hosted servers for real; a test must never reach the
// network. Every test gets "all connected" unless it says otherwise, and the
// pure helpers stay real so the wording under test is the shipped wording.
vi.mock("../capability/mcp-preflight.js", async (actual) => ({
  ...((await actual()) as object),
  preflightHostedServers: vi.fn().mockResolvedValue([]),
}));
vi.mock("../policy/permissions.js", () => ({
  loadPermissions: vi.fn().mockResolvedValue({ team: {}, guest: {} }),
  isAllowed: vi.fn().mockReturnValue(true),
  filterCapabilitiesByPolicy: vi.fn((names: string[]) => ({
    kept: names,
    dropped: [],
  })),
  // Mirrors the real clamp: an admin grant only survives on team trust.
  resolveGrant: vi.fn((declared?: string, tier?: string) =>
    tier === "team" ? (declared ?? "user") : "user"
  ),
  BASE_TOOLS_KEY: "base-tools",
}));
vi.mock("../resolver/runner.js", () => ({
  runResolvers: vi.fn().mockResolvedValue({}),
}));
// The journal does real filesystem work; fs is mocked here, so stub it out and
// drive it per test. The launcher tolerates undefined returns from these (a
// backup must never take down a run), which is what a restored mock gives back.
// Real `git` in a mocked-fs test would answer about whatever directory the
// suite happens to run in. The launcher's behaviour given an answer is the
// thing under test here; `repoOwnedPaths` itself is tested against real git in
// executor/worktree.test.ts.
vi.mock("../executor/seeded-paths.js", async (actual) => ({
  ...((await actual()) as object),
  repoOwnedPaths: vi.fn().mockResolvedValue(new Set<string>()),
}));
vi.mock("./config-journal.js", () => ({
  journalConfig: vi.fn().mockResolvedValue([]),
  watchJournal: vi.fn().mockResolvedValue(async () => {}),
  detectConfigDrift: vi.fn().mockResolvedValue([]),
  describeConfigDrift: vi.fn().mockReturnValue(""),
}));

const mockFs = vi.mocked(fs);

function mockRuntime(output?: Partial<AgentRuntimeOutput>): AgentRuntime {
  return {
    name: "mock",
    execute: vi.fn().mockResolvedValue({
      output: null,
      sessionId: "sess-1",
      rawText: "done",
      ...output,
    }),
  };
}

/**
 * A runtime that can hold a session open. `gate` controls when the turn in
 * flight completes, so a test can send a second message while the first is
 * still running — which is the whole behaviour under test.
 */
function mockSessionRuntime() {
  const sent: string[] = [];
  let busy = false;
  let waiting: Array<() => void> = [];
  const session = {
    sessionId: "sess-1",
    get busy() {
      return busy;
    },
    closed: false,
    send: vi.fn(async (prompt: string) => {
      sent.push(prompt);
      busy = true;
      await new Promise<void>((r) => waiting.push(r));
      return { output: null, sessionId: "sess-1", rawText: "done" };
    }),
    close: vi.fn(async () => {}),
  };
  const runtime: AgentRuntime = {
    name: "mock",
    execute: vi.fn(),
    openSession: vi.fn().mockResolvedValue(session),
  };
  return {
    runtime,
    session,
    sent,
    /** Complete the turn in flight, settling everyone waiting on it. */
    finish() {
      const waiters = waiting;
      waiting = [];
      busy = false;
      for (const w of waiters) w();
    },
    openSessionInput: () => (runtime.openSession as any).mock.calls[0][0],
  };
}

const baseAgentConfig = {
  capabilities: [],
};

const ID = {
  trustTier: "team" as const,
  senderIdentity: "test",
  originChannel: "test",
};

describe("createLauncher", () => {
  beforeEach(() => {
    vi.restoreAllMocks();

    // Default mocks: agent.json, PERSONA.md and SYSTEM.md
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify(baseAgentConfig);
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) {
        return "You are {{role}}. Today is {{date}}.";
      }
      throw new Error(`Unmocked readFile: ${path}`);
    });

    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT")); // no existing symlinks
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any); // no config/team by default
  });

  it("launches an agent and returns success result", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    const result = await launcher.launch({
      identity: ID,
      prompt: "Do something",
    });

    expect(result.success).toBe(true);
    expect(result.sessionId).toBe("sess-1");
    expect(result.rawText).toBe("done");
  });

  it("interpolates persona template variables from context", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "hello",
      context: { role: "assistant", date: "2025-01-01" },
    });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.prompt).toContain("You are assistant. Today is 2025-01-01.");
  });

  it("preserves unresolved template vars", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "hello",
      context: { role: "bot" }, // date is not provided
    });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.prompt).toContain("You are bot.");
    expect(call.prompt).toContain("Today is {{date}}.");
  });

  describe("a profile may replace the system prompt", () => {
    /** agent.json with one profile, plus the files a run reads. */
    function mockAgent(profile: Record<string, unknown>, files: Record<string, string> = {}) {
      mockFs.readFile.mockImplementation(async (path: any) => {
        const p = String(path);
        if (p.endsWith("agent.json")) {
          return JSON.stringify({ capabilities: [], profiles: { sub: profile } });
        }
        for (const [name, body] of Object.entries(files)) {
          if (p.endsWith(name)) return body;
        }
        if (/PERSONA\.md$/.test(p)) return "You are the assistant to a household.";
        if (/SYSTEM\.md$/.test(p)) return "How the assistant works: reply, email, calendar.";
        throw new Error(`Unmocked readFile: ${p}`);
      });
    }

    it("uses the named file instead of PERSONA + SYSTEM", async () => {
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "You are a coding agent." });
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

      await launcher.launch({ identity: ID, profile: "sub", prompt: "fix the bug" });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).toContain("You are a coding agent.");
      expect(prompt).not.toContain("assistant to a household");
      expect(prompt).not.toContain("reply, email, calendar");
    });

    it("still interpolates template variables", async () => {
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "Repo: {{repo}}." });
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

      await launcher.launch({
        identity: ID,
        profile: "sub",
        prompt: "go",
        context: { repo: "MatildaAI/matilda" },
      });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).toContain("Repo: MatildaAI/matilda.");
    });

    it("withholds the persona-shaped run context from a sub-agent", async () => {
      // A run that isn't the agent has no business holding the agent's roster
      // or instructions addressed to the agent.
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "You are a coding agent." });
      mockFs.readdir.mockResolvedValue([] as any);
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
        team: () => [{ name: "Someone", emails: ["someone@example.com"] }],
      });

      await launcher.launch({ identity: ID, profile: "sub", prompt: "fix the bug" });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).not.toContain("Team directory");
      expect(prompt).not.toContain("someone@example.com");
      // Mechanism still travels: the run has to know where it is and who asked.
      expect(prompt).toContain("Trust tier: team");
      expect(prompt).toContain("Run record path:");
    });

    it("tells a coding run which branch its session's work is on", async () => {
      // The out half of MAT-164. A resumed turn's working tree may be gone, and
      // the agent's memory of the branch name is the thing that cannot be
      // trusted — so the name has to arrive in the run context.
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "You are a coding agent." });
      mockFs.readdir.mockResolvedValue([] as any);
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
        team: () => [],
      });

      await launcher.launch({
        identity: ID,
        profile: "sub",
        prompt: "carry on",
        branch: "mat-164-the-task",
      });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).toContain("Session branch: mat-164-the-task");
    });

    it("says nothing about a branch on a session's first turn", async () => {
      // No branch exists yet; the agent names it. A placeholder line here would
      // be an instruction to check out something that isn't there.
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "You are a coding agent." });
      mockFs.readdir.mockResolvedValue([] as any);
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
        team: () => [],
      });

      await launcher.launch({ identity: ID, profile: "sub", prompt: "start" });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).not.toContain("Session branch:");
      expect(prompt).not.toContain("Session marker:");
    });

    it("hands a session its pull request marker, from its first turn on", async () => {
      // The marker is how GitHub's own events say whose a pull request is, so
      // it has to be there before the first PR is opened — on turn one, when
      // there is no branch yet.
      mockAgent({ systemPrompt: "CODING.md" }, { "CODING.md": "You are a coding agent." });
      mockFs.readdir.mockResolvedValue([] as any);
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
        team: () => [],
      });

      const marker = "<!-- caddie-session:0b6f6c2e-6a3e-4d55-9a4b-6f0c1d2e3f40 -->";
      await launcher.launch({ identity: ID, profile: "sub", prompt: "start", sessionMarker: marker });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).toContain(`Session marker: ${marker}`);
    });

    it("keeps the team directory for a run that is the agent", async () => {
      // The same launcher, same identity, no systemPrompt — the control case,
      // so the test above can't pass for the wrong reason.
      mockAgent({ grant: "user" });
      mockFs.readdir.mockResolvedValue([] as any);
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
        team: () => [{ name: "Someone", emails: ["someone@example.com"] }],
      });

      await launcher.launch({ identity: ID, profile: "sub", prompt: "hello" });

      const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
      expect(prompt).toContain("Team directory");
      expect(prompt).toContain("someone@example.com");
    });

    it("fails the run when the named file is missing", async () => {
      // Same strictness as a missing PERSONA: launching an agent with no
      // instructions is worse than not launching it.
      mockAgent({ systemPrompt: "MISSING.md" });
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

      // Throws rather than returning a failed result, exactly as a missing
      // PERSONA.md does — the run never reaches the runtime either way.
      await expect(
        launcher.launch({ identity: ID, profile: "sub", prompt: "go" })
      ).rejects.toThrow("MISSING.md");
      expect(runtime.execute).not.toHaveBeenCalled();
    });

    it("cannot read outside the agent directory", async () => {
      // A profile is config; config does not get to name an arbitrary path.
      const reads: string[] = [];
      mockFs.readFile.mockImplementation(async (path: any) => {
        const p = String(path);
        reads.push(p);
        if (p.endsWith("agent.json")) {
          return JSON.stringify({
            capabilities: [],
            profiles: { sub: { systemPrompt: "../../etc/passwd" } },
          });
        }
        if (p.endsWith("passwd")) return "root:x:0:0";
        throw new Error(`Unmocked readFile: ${p}`);
      });
      const runtime = mockRuntime();
      const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

      await launcher.launch({ identity: ID, profile: "sub", prompt: "go" });

      expect(reads.some((p) => p === "/agent/passwd")).toBe(true);
      expect(reads.some((p) => p.includes("etc/passwd"))).toBe(false);
    });
  });

  it("combines persona and prompt with separator", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "Do the task",
    });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.prompt).toContain("---");
    expect(call.prompt).toContain("Do the task");
  });

  it("puts the install's persona before the shared system prompt", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (p.endsWith("PERSONA.md")) return "You are {{role}}.";
      if (p.endsWith("SYSTEM.md")) return "How you work.";
      throw new Error(`Unmocked readFile: ${path}`);
    });
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({ identity: ID, prompt: "go", context: { role: "Ada" } });

    const { prompt } = (runtime.execute as any).mock.calls[0][0];
    expect(prompt.startsWith("You are Ada.\n\nHow you work.")).toBe(true);
  });

  it("refuses to run without a PERSONA.md", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (p.endsWith("SYSTEM.md")) return "How you work.";
      throw new Error("ENOENT");
    });
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await expect(launcher.launch({ identity: ID, prompt: "go" })).rejects.toThrow(
      /Copy PERSONA\.example\.md/
    );
    expect(runtime.execute).not.toHaveBeenCalled();
  });

  it("orders the prompt static-first: persona, then run context (identity), then time, then user message", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: { trustTier: "team", senderIdentity: "Danny (owner)", originChannel: "portal" },
      prompt: "PROMPT_MARKER",
      context: { currentTime: "2025-01-01 10:00" },
    });

    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    const iPersona = prompt.indexOf("You are"); // static persona (mock)
    const iIdentity = prompt.indexOf("Origin channel: portal");
    const iTime = prompt.indexOf("[Current time: 2025-01-01 10:00]");
    const iUser = prompt.indexOf("PROMPT_MARKER");

    // Static persona first, then run-context identity, then volatile time, then the message.
    expect(iPersona).toBeGreaterThanOrEqual(0);
    expect(iIdentity).toBeGreaterThan(iPersona);
    expect(prompt).toContain("Sender: Danny (owner)");
    expect(prompt).toContain("Trust tier: team");
    expect(iTime).toBeGreaterThan(iIdentity);
    expect(iUser).toBeGreaterThan(iTime);
  });

  it("derives the run-record path from an injected clock", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "go",
      now: new Date("2026-09-22T19:03:00Z"),
    });

    // A replayed run must not show the real date anywhere in its context.
    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).toContain("Run record path: runs/2026-09/22_tuesday/run-record-2026-09-22T19-03-00.jsonl");
  });

  it("skips persona prefix on session resume", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "continue working",
      sessionId: "sess-existing",
    });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.prompt).toBe("continue working");
    expect(call.sessionId).toBe("sess-existing");
  });

  it("returns error result when runtime fails", async () => {
    const runtime = mockRuntime({ error: "timeout" });
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    const result = await launcher.launch({
      identity: ID,
      prompt: "test",
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe("timeout");
  });

  it("applies profile overrides, adjusting capabilities rather than replacing them", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({
          ...baseAgentConfig,
          capabilities: ["reply", "browser", "notion"],
          maxTurns: 10,
          profiles: {
            heavy: {
              addCapabilities: ["web-search"],
              removeCapabilities: ["notion"],
              maxTurns: 50,
            },
          },
        });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) {
        return "persona";
      }
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: ID,
      prompt: "go",
      profile: "heavy",
    });

    expect((runtime.execute as any).mock.calls[0][0].maxTurns).toBe(50);

    const [names] = vi.mocked(filterCapabilitiesByPolicy).mock.calls[0];
    expect(names).toContain("web-search");
    expect(names).not.toContain("notion");
    // The load-bearing assertion: a profile can't drop what it never mentioned.
    expect(names).toContain("reply");
    expect(names).toContain("browser");
  });

  describe("the profile's MCP proxy declaration", () => {
    /** agent.json with one profile, plus the capability declarations placement reads. */
    function mockAgent(profile: Record<string, unknown>) {
      mockFs.readFile.mockImplementation(async (path: any) => {
        const p = String(path);
        if (p.endsWith("agent.json")) {
          return JSON.stringify({
            ...baseAgentConfig,
            capabilities: ["reply"],
            profiles: { cloud: { executor: "ephemeral", ...profile } },
          });
        }
        if (p.endsWith("reply.json")) {
          return JSON.stringify({ name: "reply", requirements: ["brokered-control"] });
        }
        if (p.endsWith("mcp-proxy.json")) {
          return JSON.stringify({
            name: "mcp-proxy",
            requirements: ["brokered-mcp"],
            server: { command: "node", args: ["mcp-proxy-mcp.mjs"] },
          });
        }
        if (p.endsWith("linear.json")) {
          return JSON.stringify({ name: "linear", server: { command: "bunx", args: [] } });
        }
        if (p.endsWith("purge.json")) {
          return JSON.stringify({
            name: "purge",
            requirements: ["control-api"],
            server: { command: "node", args: [] },
          });
        }
        if (p.endsWith("secrets.json")) {
          return JSON.stringify({ exportable: {}, conflicts: {}, harnessProvided: [] });
        }
        if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
        throw new Error(`Unmocked: ${path}`);
      });
    }

    it("mounts no proxy stub for a profile that declares nothing", async () => {
      // Default deny, as the absence of a capability rather than a check
      // inside one: the run is handed no proxy tool to call.
      mockAgent({});
      const launcher = createLauncher(mockRuntime(), {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
      });

      const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });
      expect(result.success).toBe(true);
      const [names] = vi.mocked(filterCapabilitiesByPolicy).mock.calls.at(-1)!;
      expect(names).not.toContain("mcp-proxy");
    });

    it("mounts the stub for a profile that declares something", async () => {
      mockAgent({ proxyCapabilities: ["linear"] });
      const launcher = createLauncher(mockRuntime(), {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
      });

      const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });
      expect(result.success, result.error).toBe(true);
      const [names] = vi.mocked(filterCapabilitiesByPolicy).mock.calls.at(-1)!;
      expect(names).toContain("mcp-proxy");
      // And not the proxied capability itself: its server runs on the
      // orchestrator, and mounting it here would need the credential.
      expect(names).not.toContain("linear");
    });

    it("refuses the run when a declared capability cannot be proxied", async () => {
      // Silent absence is the bug: a capability that fails to mount must not
      // be indistinguishable from one never configured.
      mockAgent({ proxyCapabilities: ["purge"] });
      const launcher = createLauncher(mockRuntime(), {
        agentDir: "/agent",
        capabilitiesDir: "/caps",
      });

      const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });
      expect(result.success).toBe(false);
      expect(result.error).toContain("proxyCapabilities");
      expect(result.error).toContain('"purge"');
    });
  });

  it("gives capability servers the agent's workspace, trust tier and disallowed tools", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["local-rag"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });
    vi.mocked(resolveCapabilities).mockResolvedValueOnce({
      servers: { "local-rag": { command: "node", args: ["rag.js"], env: { DB_PATH: "/x" } } },
      flags: [],
      disallowedTools: ["mcp__local-rag__delete_file"],
      warnings: [],
      skipped: [],
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/ws",
    });

    await launcher.launch({
      identity: { ...ID, trustTier: "guest" },
      prompt: "go",
    });

    // Capability JSON can reference the workspace (a per-agent DB path).
    const provided = vi.mocked(resolveCapabilities).mock.calls.at(-1)![2];
    expect(provided).toMatchObject({ CADDIE_WORKSPACE: "/ws" });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.mcpServers["local-rag"].env).toMatchObject({
      DB_PATH: "/x",
      CADDIE_WORKSPACE: "/ws",
      CADDIE_TRUST_TIER: "guest",
    });
    expect(call.disallowedTools).toEqual(["mcp__local-rag__delete_file"]);
  });

  it("passes a hosted capability server through untouched, with no environment to fill", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["linear"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });
    vi.mocked(resolveCapabilities).mockResolvedValueOnce({
      servers: {
        linear: {
          transport: "http",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: "Bearer tok" },
        },
      },
      flags: [],
      disallowedTools: [],
      warnings: [],
      skipped: [],
    } as any);

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/ws",
    });
    await launcher.launch({ identity: ID, prompt: "go" });

    // The workspace path, trust tier and roster go in a server's environment.
    // A hosted server is someone else's process on someone else's machine; it
    // has no environment here, and inventing one would put the roster in a
    // config field the endpoint never reads.
    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.mcpServers.linear).toEqual({
      transport: "http",
      url: "https://mcp.linear.app/mcp",
      headers: { Authorization: "Bearer tok" },
    });
  });

  it("resolves capability references from the portal's settings", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["artifacts"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/ws",
      capabilityVars: async () => ({ ARTIFACTS_PASSWORD: "pw", CADDIE_WORKSPACE: "/elsewhere" }),
    });
    await launcher.launch({ identity: ID, prompt: "go" });

    const provided = vi.mocked(resolveCapabilities).mock.calls.at(-1)![2];
    // Settings can't override what the harness computes.
    expect(provided).toMatchObject({ ARTIFACTS_PASSWORD: "pw", CADDIE_WORKSPACE: "/ws" });
  });

  it("still runs when the capability settings can't be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["artifacts"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/ws",
      capabilityVars: async () => {
        throw new Error("database down");
      },
    });
    const result = await launcher.launch({ identity: ID, prompt: "go" });

    expect(result.success).toBe(true);
    const provided = vi.mocked(resolveCapabilities).mock.calls.at(-1)![2];
    expect(provided).not.toHaveProperty("ARTIFACTS_PASSWORD");
  });

  it("warns and falls back to base config when the profile name is unknown", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({
          ...baseAgentConfig,
          capabilities: ["reply"],
          maxTurns: 10,
          profiles: { extended: { maxTurns: 300 } },
        });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    // "feed-scan" is a skill, not a profile — the mistake the scheduling tool
    // used to invite. It must not pass silently.
    await launcher.launch({
      identity: ID,
      prompt: "go",
      profile: "feed-scan",
    });

    expect((runtime.execute as any).mock.calls[0][0].maxTurns).toBe(10);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Unknown profile "feed-scan"')
    );
  });

  it("passes a profile's timeoutMs to the runtime, and nothing when unset", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({
          ...baseAgentConfig,
          profiles: { long: { timeoutMs: 7_200_000 } },
        });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) {
        return "persona";
      }
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({ identity: ID, prompt: "go", profile: "long" });
    expect((runtime.execute as any).mock.calls[0][0].timeoutMs).toBe(7_200_000);

    await launcher.launch({ identity: ID, prompt: "go" });
    expect((runtime.execute as any).mock.calls[1][0].timeoutMs).toBeUndefined();
  });

  it("uses default maxTurns when not specified", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({ identity: ID, prompt: "test" });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.maxTurns).toBe(150);
  });

  it("passes the identity's trust tier (guest) to the capability filter", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["calendar", "web-search"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: { trustTier: "guest", senderIdentity: "g", originChannel: "g" },
      prompt: "go",
    });

    expect(filterCapabilitiesByPolicy).toHaveBeenCalledWith(
      ["calendar", "web-search"],
      expect.anything(),
      "guest",
      "user",
    );
  });

  it("passes trustTier through to the capability filter", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["calendar"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: { trustTier: "team", senderIdentity: "h", originChannel: "h" },
      prompt: "go",
    });

    expect(filterCapabilitiesByPolicy).toHaveBeenCalledWith(
      ["calendar"],
      expect.anything(),
      "team",
      "user",
    );
  });

  it("only resolves capabilities that survived the trust filter", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["calendar", "web-search"] });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });

    vi.mocked(filterCapabilitiesByPolicy).mockReturnValueOnce({
      kept: ["web-search"],
      dropped: ["calendar"],
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({
      identity: { trustTier: "guest", senderIdentity: "g", originChannel: "g" },
      prompt: "go",
    });

    // ...LastCalledWith, not ...CalledWith: this module mock accumulates calls
    // across tests, so a plain "was called with" can match an earlier test's.
    // The third argument holds paths the launcher computes rather than reads
    // from the environment.
    expect(resolveCapabilities).toHaveBeenLastCalledWith(
      ["web-search"],
      "/caps",
      expect.objectContaining({ HARNESS_ROOT: "/" })
    );
  });

  it("injects the job's state file when a stateKey is provided", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p.endsWith("state/golf-tee-times.md")) {
        return "## Directives\n- Only check Saturday. (expires: 2099-01-01)\n\n## State\npaused_until: none";
      }
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({
      identity: ID,
      prompt: "PROMPT_MARKER",
      stateKey: "golf-tee-times",
    });

    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).toContain("Job state (state/golf-tee-times.md):");
    expect(prompt).toContain("Only check Saturday. (expires: 2099-01-01)");
    // State is run context, so it lands before the user message.
    expect(prompt.indexOf("Job state")).toBeLessThan(prompt.indexOf("PROMPT_MARKER"));
  });

  it("injects the job's instructions file, before the state, when a stateKey is provided", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p.endsWith("jobs/golf-tee-times.md")) return "PROCEDURE: check GolfNow";
      if (p.endsWith("state/golf-tee-times.md")) return "## State\npaused_until: none";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({
      identity: ID,
      prompt: "PROMPT_MARKER",
      stateKey: "golf-tee-times",
    });

    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).toContain("Job instructions (jobs/golf-tee-times.md):");
    expect(prompt).toContain("PROCEDURE: check GolfNow");
    // Instructions (the stable procedure) land before the current state,
    // and both land in run context before the user message.
    expect(prompt.indexOf("Job instructions")).toBeLessThan(prompt.indexOf("Job state"));
    expect(prompt.indexOf("Job state")).toBeLessThan(prompt.indexOf("PROMPT_MARKER"));
  });

  it("still injects state when the job has instructions but no state file, and vice versa", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p.endsWith("jobs/golf-tee-times.md")) return "PROCEDURE";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({
      identity: ID,
      prompt: "go",
      stateKey: "golf-tee-times",
    });

    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).toContain("Job instructions (jobs/golf-tee-times.md):");
    expect(prompt).not.toContain("Job state");
  });

  it("does not inject anything when the job has no state file yet", async () => {
    // Default mock throws for state/*.md (unmocked) — the read is swallowed.
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({
      identity: ID,
      prompt: "hello",
      stateKey: "golf-tee-times",
    });

    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).not.toContain("Job state");
    expect(prompt).not.toContain("Job instructions");
  });

  it("sanitizes the stateKey so the read cannot escape the state/ directory", async () => {
    const seen: string[] = [];
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p.includes("/state/")) { seen.push(p); throw new Error("ENOENT"); }
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({
      identity: ID,
      prompt: "go",
      stateKey: "../../config/preferences",
    });

    // Slashes are stripped, so the resolved path stays a direct child of state/.
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("/state/");
    expect(seen[0]).not.toContain("config/preferences");
    expect(seen[0].endsWith("/state/....configpreferences.md")).toBe(true);
  });

  it("injects team member files on a team turn, but not on a guest turn", async () => {
    mockFs.readdir.mockImplementation(async (path: any) => {
      if (String(path).endsWith("config/team")) return ["betty.md", "danny.md"] as any;
      return [] as any;
    });
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p.endsWith("team/danny.md")) return "# Danny\n- Founder of Deep Agents";
      if (p.endsWith("team/betty.md")) return "# Betty\n- PM at Peregrine";
      throw new Error(`Unmocked: ${path}`);
    });

    // Team turn: both member files injected.
    const runtime = mockRuntime();
    const hh = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await hh.launch({
      identity: { trustTier: "team", senderIdentity: "Danny", originChannel: "email" },
      prompt: "go",
    });
    const hhPrompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(hhPrompt).toContain("Team member — danny:");
    expect(hhPrompt).toContain("Founder of Deep Agents");
    expect(hhPrompt).toContain("Team member — betty:");

    // Guest turn: member files must NOT be injected.
    const guestRt = mockRuntime();
    const guest = createLauncher(guestRt, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await guest.launch({
      identity: { trustTier: "guest", senderIdentity: "stranger", originChannel: "email" },
      prompt: "go",
    });
    const guestPrompt: string = (guestRt.execute as any).mock.calls[0][0].prompt;
    expect(guestPrompt).not.toContain("Team member —");
    expect(guestPrompt).not.toContain("Founder of Deep Agents");
  });

  it("injects the team directory from the roster on a team turn only", async () => {
    const team = () => [
      {
        id: "danny",
        name: "Danny",
        emails: ["danny@example.com", "danny@alt.example.com"],
        isOwner: true,
      },
      { id: "veronica", name: "Veronica", emails: ["veronica@example.com"], isOwner: false },
    ];

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps", team });
    await launcher.launch({ identity: ID, prompt: "go" });
    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;

    expect(prompt).toContain("Team directory");
    expect(prompt).toContain("- Danny: danny@example.com (also: danny@alt.example.com)");
    // The roster is the only source of names — no hardcoded pair survives.
    expect(prompt).toContain("- Veronica: veronica@example.com");

    // A guest run must never see private addresses.
    const guestRt = mockRuntime();
    const guest = createLauncher(guestRt, { agentDir: "/agent", capabilitiesDir: "/caps", team });
    await guest.launch({
      identity: { trustTier: "guest", senderIdentity: "stranger", originChannel: "email" },
      prompt: "go",
    });
    const guestPrompt: string = (guestRt.execute as any).mock.calls[0][0].prompt;
    expect(guestPrompt).not.toContain("Team directory");
    expect(guestPrompt).not.toContain("veronica@example.com");
  });

  it("puts the agent's secrets in a team run's env, by name only in the prompt, and never in a guest run", async () => {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      if (p === "/agent/.env") return "# comment\nWEATHER_API_TOKEN=tok-123\nOTHER=\"quoted\"\n";
      throw new Error(`Unmocked: ${path}`);
    });

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await launcher.launch({ identity: ID, prompt: "go", additionalEnv: { OTHER: "caller" } });
    const call = (runtime.execute as any).mock.calls[0][0];
    // The caller's env wins over the file.
    expect(call.additionalEnv).toEqual({ WEATHER_API_TOKEN: "tok-123", OTHER: "caller" });
    expect(call.prompt).toContain("Secrets in your environment");
    expect(call.prompt).toContain("OTHER, WEATHER_API_TOKEN");
    expect(call.prompt).not.toContain("tok-123");

    const guestRt = mockRuntime();
    const guest = createLauncher(guestRt, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await guest.launch({
      identity: { trustTier: "guest", senderIdentity: "stranger", originChannel: "email" },
      prompt: "go",
    });
    const guestCall = (guestRt.execute as any).mock.calls[0][0];
    expect(guestCall.additionalEnv).toEqual({});
    expect(guestCall.prompt).not.toContain("WEATHER_API_TOKEN");
  });

  it("injects the session's channel for post_update from the run's record, over anything the caller passed", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await launcher.launch({
      identity: ID,
      prompt: "go",
      sessionChannel: "C-MINE",
      additionalEnv: { CADDIE_SESSION_CHANNEL: "C-SOMEONE-ELSES" },
    });
    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.additionalEnv.CADDIE_SESSION_CHANNEL).toBe("C-MINE");

    const plainRt = mockRuntime();
    await createLauncher(plainRt, { agentDir: "/agent", capabilitiesDir: "/caps" }).launch({
      identity: ID,
      prompt: "go",
    });
    expect((plainRt.execute as any).mock.calls[0][0].additionalEnv).not.toHaveProperty(
      "CADDIE_SESSION_CHANNEL"
    );
  });

  it("omits the team directory when the roster is empty", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await launcher.launch({ identity: ID, prompt: "go" });
    const prompt: string = (runtime.execute as any).mock.calls[0][0].prompt;
    expect(prompt).not.toContain("Team directory");
  });

  it("passes harnessRoot to runtime", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    await launcher.launch({ identity: ID, prompt: "test" });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.harnessRoot).toBe("/");
  });
});

describe("launchSession", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (p.endsWith("PERSONA.md")) return "You are Bogtrotter.";
      if (p.endsWith("SYSTEM.md")) return "How you work.";
      throw new Error(`Unmocked readFile: ${path}`);
    });
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);
  });

  it("sends the system prompt and run context on the first turn only", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    const session = await launcher.launchSession({ identity: ID });

    const first = session.send("FIRST");
    mock.finish();
    await first;
    const second = session.send("SECOND");
    mock.finish();
    await second;

    expect(mock.sent[0]).toContain("You are Bogtrotter.");
    expect(mock.sent[0]).toContain("Trust tier: team");
    expect(mock.sent[0]).toContain("FIRST");
    // The engine still holds all of that; re-sending it would waste the cache
    // prefix and re-assert a context that may have moved on.
    expect(mock.sent[1]).not.toContain("You are Bogtrotter.");
    expect(mock.sent[1]).not.toContain("Trust tier: team");
    expect(mock.sent[1]).toContain("SECOND");
  });

  it("treats even the first turn as continuing when resuming a prior session", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    const session = await launcher.launchSession({ identity: ID, sessionId: "old-session" });

    const turn = session.send("CONTINUE");
    mock.finish();
    await turn;

    expect(mock.openSessionInput().sessionId).toBe("old-session");
    expect(mock.sent[0]).not.toContain("You are Bogtrotter.");
    expect(mock.sent[0]).toContain("CONTINUE");
  });

  it("prepends per-turn context, for the facts that change between messages", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    const session = await launcher.launchSession({ identity: ID });

    const first = session.send("FIRST");
    mock.finish();
    await first;
    const second = session.send("SECOND", {
      turnContext: "ENVELOPE: to bogtrotter, cc veronica",
      currentTime: "2026-12-06 11:00",
    });
    mock.finish();
    await second;

    const turn = mock.sent[1];
    expect(turn.indexOf("ENVELOPE")).toBeLessThan(turn.indexOf("[Current time:"));
    expect(turn.indexOf("[Current time: 2026-12-06 11:00]")).toBeLessThan(turn.indexOf("SECOND"));
  });

  it("reports a message that joined the turn in flight as a steer", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    const session = await launcher.launchSession({ identity: ID });

    const first = session.send("do the long thing");
    const steer = session.send("actually, stop");
    mock.finish();
    const [a, b] = await Promise.all([first, steer]);

    // Both settle on the same turn, and only one of them owns it — otherwise
    // the caller delivers one answer twice.
    expect(a.steered).toBe(false);
    expect(b.steered).toBe(true);
    expect(mock.sent).toHaveLength(2);
  });

  it("gives the session the same capability, permission and secret setup as a run", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await launcher.launchSession({ identity: ID }, { idleTimeoutMs: 1234 });

    const input = mock.openSessionInput();
    expect(input.commandPolicy).toBeDefined();
    expect(input.maxTurns).toBe(DEFAULT_MAX_TURNS);
    expect(input.idleTimeoutMs).toBe(1234);
    expect(input.workingDirectory).toBeTruthy();
  });

  it("refuses when the runtime cannot hold a session open", async () => {
    const runtime = mockRuntime(); // no openSession
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await expect(launcher.launchSession({ identity: ID })).rejects.toThrow(
      /cannot hold a session open/
    );
  });

  it("closes the session when asked", async () => {
    const mock = mockSessionRuntime();
    const launcher = createLauncher(mock.runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    const session = await launcher.launchSession({ identity: ID });
    await session.close();
    expect(mock.session.close).toHaveBeenCalled();
  });
});

describe("resolveProfileCapabilities", () => {
  const base = ["reply", "browser", "notion"];

  it("returns the base set unchanged with no profile", () => {
    expect(resolveProfileCapabilities(base)).toEqual(base);
  });

  it("returns the base set unchanged for a profile that adjusts nothing", () => {
    expect(resolveProfileCapabilities(base, { maxTurns: 300 })).toEqual(base);
  });

  it("adds and removes relative to the base set", () => {
    const result = resolveProfileCapabilities(base, {
      addCapabilities: ["web-search"],
      removeCapabilities: ["browser"],
    });
    expect(result).toEqual(["reply", "notion", "web-search"]);
  });

  it("applies removals before adds, so a name in both survives", () => {
    const result = resolveProfileCapabilities(base, {
      addCapabilities: ["notion"],
      removeCapabilities: ["notion"],
    });
    expect(result).toContain("notion");
  });

  it("ignores removals for capabilities the agent doesn't have", () => {
    expect(
      resolveProfileCapabilities(base, { removeCapabilities: ["nonexistent"] })
    ).toEqual(base);
  });

  it("does not duplicate a capability the base set already has", () => {
    const result = resolveProfileCapabilities(base, { addCapabilities: ["reply"] });
    expect(result.filter((c) => c === "reply")).toHaveLength(1);
  });
});

describe("skill mounting", () => {
  const AGENT_SKILLS = "/agent/.claude/skills";
  const CORE_SKILLS = "/skills/core";
  const DEST = "/workspace/.claude/skills";

  /** readdir that returns the given directory names for the given paths. */
  function dirs(byPath: Record<string, string[]>) {
    return async (path: any) => {
      const names = byPath[String(path)] ?? [];
      return names.map((name) => ({
        name,
        isDirectory: () => true,
        isSymbolicLink: () => false,
      })) as any;
    };
  }

  function launcher(runtime: any) {
    return createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/workspace",
      coreSkillsDir: CORE_SKILLS,
    });
  }

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) {
        return JSON.stringify({
          ...baseAgentConfig,
          capabilities: [],
          profiles: { scoped: { skills: ["feed-scan"] } },
        });
      }
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked: ${path}`);
    });
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.unlink.mockResolvedValue(undefined);
    mockFs.rm.mockResolvedValue(undefined);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.readlink.mockRejectedValue(new Error("ENOENT"));
    mockFs.readdir.mockImplementation(dirs({}));
    vi.mocked(repoOwnedPaths).mockResolvedValue(new Set<string>());
  });

  it("mounts core skills and the agent's own side by side", async () => {
    mockFs.readdir.mockImplementation(
      dirs({ [CORE_SKILLS]: ["manage-schedules"], [AGENT_SKILLS]: ["feed-scan"] })
    );
    mockFs.lstat.mockImplementation(async (p: any) =>
      String(p) === AGENT_SKILLS ? ({ isSymbolicLink: () => false } as any) : Promise.reject(new Error("ENOENT"))
    );

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    expect(mockFs.symlink).toHaveBeenCalledWith(
      `${CORE_SKILLS}/manage-schedules`, `${DEST}/manage-schedules`
    );
    expect(mockFs.symlink).toHaveBeenCalledWith(
      `${AGENT_SKILLS}/feed-scan`, `${DEST}/feed-scan`
    );
  });

  it("lets an agent skill override a core skill of the same name", async () => {
    mockFs.readdir.mockImplementation(
      dirs({ [CORE_SKILLS]: ["repo-mount"], [AGENT_SKILLS]: ["repo-mount"] })
    );

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    expect(mockFs.symlink).toHaveBeenCalledWith(
      `${AGENT_SKILLS}/repo-mount`, `${DEST}/repo-mount`
    );
    expect(mockFs.symlink).not.toHaveBeenCalledWith(
      `${CORE_SKILLS}/repo-mount`, `${DEST}/repo-mount`
    );
  });

  it("mounts only what a profile grants, across both sources", async () => {
    mockFs.readdir.mockImplementation(
      dirs({ [CORE_SKILLS]: ["manage-schedules"], [AGENT_SKILLS]: ["feed-scan", "checkin"] })
    );

    const runtime = mockRuntime();
    await launcher(runtime).launch({
      identity: ID, prompt: "go", profile: "scoped",
    });

    const linked = mockFs.symlink.mock.calls.map((c: any) => String(c[1]));
    expect(linked).toContain(`${DEST}/feed-scan`);
    expect(linked).not.toContain(`${DEST}/checkin`);
    expect(linked).not.toContain(`${DEST}/manage-schedules`);
  });

  it("unlinks (never recursively removes) a legacy whole-set symlink at the mount point", async () => {
    mockFs.readdir.mockImplementation(dirs({ [AGENT_SKILLS]: ["feed-scan"] }));
    mockFs.lstat.mockImplementation(async (p: any) =>
      String(p) === DEST
        ? ({ isSymbolicLink: () => true } as any)
        : Promise.reject(new Error("ENOENT"))
    );

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    // Recursing through that link would delete the agent's real skills.
    expect(mockFs.unlink).toHaveBeenCalledWith(DEST);
    expect(mockFs.rm).not.toHaveBeenCalledWith(DEST, expect.objectContaining({ recursive: true }));
  });

  it("sweeps a link this run doesn't want", async () => {
    mockFs.readdir.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p === AGENT_SKILLS) return [{ name: "feed-scan", isDirectory: () => true, isSymbolicLink: () => false }] as any;
      if (p === DEST) return [{ name: "metrics-check", isDirectory: () => false, isSymbolicLink: () => true }] as any;
      return [] as any;
    });

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });
    expect(mockFs.unlink).toHaveBeenCalledWith(`${DEST}/metrics-check`);
  });

  /**
   * A coding session clones its target repo *at* the workspace root, so the
   * mount point can be the checkout's own file. MatildaAI/matilda tracks
   * `.claude/skills` as a symlink to `../.agents/skills`; the mount unlinked it
   * every turn and the runner's rescue pushed the deletion to that repo's main.
   */
  describe("when the checkout owns the path", () => {
    const HOME = "/home/agent";
    const USER_SCOPE = `${HOME}/.claude/skills`;
    let savedHome: string | undefined;

    beforeEach(() => {
      savedHome = process.env.HOME;
      process.env.HOME = HOME;
    });

    afterEach(() => {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    });

    it("leaves a tracked .claude/skills alone, mounting at user scope instead", async () => {
      vi.mocked(repoOwnedPaths).mockResolvedValue(new Set([".claude/skills"]));
      mockFs.readdir.mockImplementation(dirs({ [CORE_SKILLS]: ["cloud-coding-session"] }));
      // A symlink at the mount point: exactly what matilda's checkout leaves,
      // and what the launcher used to unlink on sight.
      mockFs.lstat.mockImplementation(async (p: any) =>
        String(p) === DEST
          ? ({ isSymbolicLink: () => true } as any)
          : Promise.reject(new Error("ENOENT"))
      );

      const result = await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

      expect(result.success).toBe(true);
      expect(mockFs.unlink).not.toHaveBeenCalledWith(DEST);
      expect(mockFs.rm).not.toHaveBeenCalledWith(DEST, expect.anything());
      expect(mockFs.mkdir).not.toHaveBeenCalledWith(DEST, expect.anything());
      // The run still gets its skills — a coding session without
      // `cloud-coding-session` has no branch discipline at all.
      expect(mockFs.symlink).toHaveBeenCalledWith(
        `${CORE_SKILLS}/cloud-coding-session`,
        `${USER_SCOPE}/cloud-coding-session`
      );
    });

    it("sweeps only its own links out of user scope", async () => {
      vi.mocked(repoOwnedPaths).mockResolvedValue(new Set([".claude/skills"]));
      mockFs.readdir.mockImplementation(async (path: any) => {
        const p = String(path);
        if (p === CORE_SKILLS)
          return [
            { name: "cloud-coding-session", isDirectory: () => true, isSymbolicLink: () => false },
          ] as any;
        if (p === USER_SCOPE)
          return [
            { name: "stale", isDirectory: () => false, isSymbolicLink: () => true },
            { name: "somebody-elses", isDirectory: () => true, isSymbolicLink: () => false },
            { name: "not-ours", isDirectory: () => false, isSymbolicLink: () => true },
          ] as any;
        return [] as any;
      });
      mockFs.readlink.mockImplementation(async (p: any) =>
        String(p) === `${USER_SCOPE}/stale` ? `${CORE_SKILLS}/stale` : "/opt/elsewhere/not-ours"
      );

      await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

      // A link this launcher made and no longer wants: ours to remove.
      expect(mockFs.unlink).toHaveBeenCalledWith(`${USER_SCOPE}/stale`);
      // User scope is shared with whatever else lives there. The project mount
      // is rebuilt wholesale; this one is not.
      expect(mockFs.unlink).not.toHaveBeenCalledWith(`${USER_SCOPE}/somebody-elses`);
      expect(mockFs.rm).not.toHaveBeenCalledWith(`${USER_SCOPE}/somebody-elses`, expect.anything());
      expect(mockFs.unlink).not.toHaveBeenCalledWith(`${USER_SCOPE}/not-ours`);
    });

    it("mounts nothing rather than clobber, when there is nowhere else to go", async () => {
      delete process.env.HOME;
      vi.mocked(repoOwnedPaths).mockResolvedValue(new Set([".claude/skills"]));
      mockFs.readdir.mockImplementation(dirs({ [CORE_SKILLS]: ["cloud-coding-session"] }));

      const result = await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

      expect(result.success).toBe(true);
      expect(mockFs.unlink).not.toHaveBeenCalledWith(DEST);
      const linked = mockFs.symlink.mock.calls.map((c: any) => String(c[1]));
      expect(linked).not.toContain(`${DEST}/cloud-coding-session`);
    });

    it("leaves a tracked .claude/skills-src alone", async () => {
      const LINK = "/workspace/.claude/skills-src";
      vi.mocked(repoOwnedPaths).mockResolvedValue(new Set([".claude/skills-src"]));
      mockFs.lstat.mockImplementation(async (p: any) =>
        String(p) === LINK
          ? ({ isSymbolicLink: () => true } as any)
          : Promise.reject(new Error("ENOENT"))
      );
      mockFs.readlink.mockResolvedValue("../somewhere/in/the/repo" as any);

      await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

      expect(mockFs.unlink).not.toHaveBeenCalledWith(LINK);
      expect(mockFs.rm).not.toHaveBeenCalledWith(LINK, expect.anything());
      expect(mockFs.symlink).not.toHaveBeenCalledWith(AGENT_SKILLS, LINK);
    });

    it("leaves a tracked .claude/settings.json symlink alone", async () => {
      // The real-file case is covered below. A *symlink* the repo tracks reads
      // like a stale one of the harness's, and the reuse check would unlink it.
      const HARNESS = "/.claude/settings.json";
      const WORKSPACE = "/workspace/.claude/settings.json";
      vi.mocked(repoOwnedPaths).mockResolvedValue(new Set([".claude/settings.json"]));
      mockFs.lstat.mockImplementation(async (p: any) => {
        const path = String(p);
        if (path === HARNESS) return { isSymbolicLink: () => false } as any;
        if (path === WORKSPACE) return { isSymbolicLink: () => true } as any;
        throw new Error("ENOENT");
      });
      mockFs.readlink.mockResolvedValue("../.agents/settings.json" as any);

      await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

      expect(mockFs.unlink).not.toHaveBeenCalledWith(WORKSPACE);
      expect(mockFs.symlink).not.toHaveBeenCalledWith(HARNESS, WORKSPACE);
    });
  });

  it("links skills-src to the agent's own skills, so authoring persists", async () => {
    mockFs.readdir.mockImplementation(dirs({ [AGENT_SKILLS]: ["feed-scan"] }));
    mockFs.lstat.mockImplementation(async (p: any) =>
      String(p) === AGENT_SKILLS ? ({ isSymbolicLink: () => false } as any) : Promise.reject(new Error("ENOENT"))
    );

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    expect(mockFs.symlink).toHaveBeenCalledWith(
      AGENT_SKILLS, "/workspace/.claude/skills-src"
    );
  });

  it("creates the agent's skills directory on a fresh install, so skills-src has a target", async () => {
    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    expect(mockFs.mkdir).toHaveBeenCalledWith(AGENT_SKILLS, { recursive: true });
    expect(mockFs.symlink).toHaveBeenCalledWith(AGENT_SKILLS, "/workspace/.claude/skills-src");
  });

  it("relinks skills-src that still points at the repo's old path", async () => {
    const LINK = "/workspace/.claude/skills-src";
    mockFs.readdir.mockImplementation(dirs({ [AGENT_SKILLS]: ["feed-scan"] }));
    mockFs.lstat.mockImplementation(async (p: any) => {
      const path = String(p);
      if (path === AGENT_SKILLS) return { isSymbolicLink: () => false } as any;
      if (path === LINK) return { isSymbolicLink: () => true } as any;
      throw new Error("ENOENT");
    });
    mockFs.readlink.mockResolvedValue("/old-repo/agent/.claude/skills" as any);

    const runtime = mockRuntime();
    await launcher(runtime).launch({ identity: ID, prompt: "go" });

    // A link that exists but points elsewhere is dangling after a repo move.
    expect(mockFs.unlink).toHaveBeenCalledWith(LINK);
    expect(mockFs.symlink).toHaveBeenCalledWith(AGENT_SKILLS, LINK);
  });

  // agentDir is "/agent", so harnessRoot is "/" — see createLauncher above.
  const HARNESS_SETTINGS = "/.claude/settings.json";
  const WORKSPACE_SETTINGS = "/workspace/.claude/settings.json";

  it("symlinks the harness's settings into an empty workspace", async () => {
    mockFs.lstat.mockImplementation(async (p: any) =>
      String(p) === HARNESS_SETTINGS
        ? ({ isSymbolicLink: () => false } as any)
        : Promise.reject(new Error("ENOENT"))
    );

    await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

    expect(mockFs.symlink).toHaveBeenCalledWith(HARNESS_SETTINGS, WORKSPACE_SETTINGS);
  });

  it("leaves the checked-out repo's own settings.json alone, and still launches", async () => {
    // A coding container clones the repo *at* the workspace root, so a repo
    // that ships .claude/settings.json replaces the harness's symlink with a
    // real file. symlink() over it throws EEXIST, which used to take the whole
    // launch down on the first turn after the clone (MAT-146's session).
    mockFs.lstat.mockImplementation(async (p: any) => {
      const path = String(p);
      if (path === HARNESS_SETTINGS) return { isSymbolicLink: () => false } as any;
      if (path === WORKSPACE_SETTINGS) return { isSymbolicLink: () => false } as any;
      throw new Error("ENOENT");
    });
    mockFs.symlink.mockImplementation(async (_t: any, link: any) => {
      if (String(link) === WORKSPACE_SETTINGS) throw new Error("EEXIST");
    });

    const result = await launcher(mockRuntime()).launch({ identity: ID, prompt: "go" });

    expect(result.success).toBe(true);
    expect(mockFs.symlink).not.toHaveBeenCalledWith(HARNESS_SETTINGS, WORKSPACE_SETTINGS);
    // The repo's file is the repo's: never unlinked, never written through.
    expect(mockFs.unlink).not.toHaveBeenCalledWith(WORKSPACE_SETTINGS);
  });
});

describe("config journal", () => {
  const drift = [
    {
      relPath: "config/team/betty.md",
      snapshotPath: "/agent/config-history/team/betty.md.stamp",
      deleted: false,
      removedLines: ["- Sign outside mail as \"Buri H.\" (Betty, 2026-09-19)"],
    },
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(baseAgentConfig);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      throw new Error(`Unmocked readFile: ${path}`);
    });
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);

    // Module mocks accumulate calls across tests — clear before counting.
    vi.mocked(journalConfig).mockClear().mockResolvedValue([]);
    vi.mocked(detectConfigDrift).mockClear().mockResolvedValue([]);
    vi.mocked(describeConfigDrift).mockClear().mockReturnValue("");
    vi.mocked(watchJournal).mockClear().mockResolvedValue(async () => {});
  });

  it("snapshots config before and after the run", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps", workspace: "/workspace" });

    await launcher.launch({ identity: ID, prompt: "go" });

    // Both ends: the run-start snapshot preserves what was there, the run-end
    // one becomes the baseline the next run's drift check compares against.
    expect(journalConfig).toHaveBeenCalledTimes(2);
    expect(journalConfig).toHaveBeenCalledWith("/agent", "/workspace");
    // Detection runs before the snapshot, or the loss would be journaled as fact.
    expect(detectConfigDrift).toHaveBeenCalledBefore(vi.mocked(journalConfig));
  });

  it("snapshots config even when the run throws", async () => {
    const runtime = mockRuntime();
    (runtime.execute as any).mockRejectedValue(new Error("boom"));
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await expect(
      launcher.launch({ identity: ID, prompt: "go" })
    ).rejects.toThrow("boom");

    // A crashed run still edited files; a missed snapshot becomes phantom drift.
    expect(journalConfig).toHaveBeenCalledTimes(2);
  });

  it("injects the drift note on a team turn, but not on a guest turn", async () => {
    vi.mocked(detectConfigDrift).mockResolvedValue(drift);
    vi.mocked(describeConfigDrift).mockReturnValue("DRIFT_NOTE");

    const runtime = mockRuntime();
    const team = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await team.launch({
      identity: { trustTier: "team", senderIdentity: "Danny", originChannel: "email" },
      prompt: "go",
    });
    expect((runtime.execute as any).mock.calls[0][0].prompt).toContain("DRIFT_NOTE");

    // Guest turn: config content is team-private and never surfaces.
    const guestRt = mockRuntime();
    const guest = createLauncher(guestRt, { agentDir: "/agent", capabilitiesDir: "/caps" });
    await guest.launch({
      identity: { trustTier: "guest", senderIdentity: "stranger", originChannel: "email" },
      prompt: "go",
    });
    expect((guestRt.execute as any).mock.calls[0][0].prompt).not.toContain("DRIFT_NOTE");
  });

  it("is off entirely on an ephemeral workspace", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      workspace: "/workspace",
      ephemeralWorkspace: true,
    });

    await launcher.launch({ identity: ID, prompt: "go" });

    // Nothing to protect and nowhere durable to write: a container's workspace
    // is seeded from the image and dies with the instance.
    expect(journalConfig).not.toHaveBeenCalled();
    expect(watchJournal).not.toHaveBeenCalled();
    expect(detectConfigDrift).not.toHaveBeenCalled();
  });

  it("reports no drift on an ephemeral workspace, even carrying the install's journal", async () => {
    // The regression. The image carries harness/agent/ whole, so a container
    // had the install's snapshot history beside the seed config it bootstraps —
    // and every cloud run opened by announcing that real standing instructions
    // had been deleted. They hadn't.
    vi.mocked(detectConfigDrift).mockResolvedValue(drift);
    // Faithful to the real function, which says nothing about an empty list:
    // the point is that the launcher never asks for the drift in the first
    // place, not that it asks and discards the answer.
    vi.mocked(describeConfigDrift).mockImplementation((d) =>
      d.length ? "DRIFT_NOTE" : ""
    );

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      ephemeralWorkspace: true,
    });
    await launcher.launch({
      identity: { trustTier: "team", senderIdentity: "Danny", originChannel: "email" },
      prompt: "go",
    });

    expect((runtime.execute as any).mock.calls[0][0].prompt).not.toContain("DRIFT_NOTE");
  });

  it("runs the agent anyway when journaling fails", async () => {
    vi.mocked(detectConfigDrift).mockRejectedValue(new Error("disk full"));
    vi.mocked(journalConfig).mockRejectedValue(new Error("disk full"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    const result = await launcher.launch({ identity: ID, prompt: "go" });

    expect(result.success).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Config journal failed"));
  });
});

describe("per-profile runtime", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);
  });

  /** agent.json with the given profiles, plus the usual prompt files. */
  function mockAgent(config: Record<string, unknown>) {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) return JSON.stringify(config);
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked readFile: ${path}`);
    });
  }

  it("uses the default runtime when nothing names one", async () => {
    mockAgent({ capabilities: [] });
    const fallback = mockRuntime();
    const other = mockRuntime();
    const runtimeFor = vi.fn().mockReturnValue(other);

    const launcher = createLauncher(fallback, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      runtimeFor,
    });
    await launcher.launch({ identity: ID, prompt: "go" });

    expect(runtimeFor).not.toHaveBeenCalled();
    expect(fallback.execute).toHaveBeenCalled();
    expect(other.execute).not.toHaveBeenCalled();
  });

  it("builds the runtime a profile names, and runs on that one", async () => {
    mockAgent({
      capabilities: [],
      profiles: { compliant: { runtime: { type: "opencode", options: { model: "m" } } } },
    });
    const fallback = mockRuntime();
    const compliant = mockRuntime();
    const runtimeFor = vi.fn().mockReturnValue(compliant);

    const launcher = createLauncher(fallback, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      runtimeFor,
    });
    await launcher.launch({ identity: ID, prompt: "go", profile: "compliant" });

    expect(runtimeFor).toHaveBeenCalledWith({ type: "opencode", options: { model: "m" } });
    expect(compliant.execute).toHaveBeenCalled();
    expect(fallback.execute).not.toHaveBeenCalled();
  });

  it("a profile's runtime overrides the agent's", async () => {
    mockAgent({
      capabilities: [],
      runtime: { type: "claude-code" },
      profiles: { compliant: { runtime: { type: "opencode" } } },
    });
    const runtimeFor = vi.fn().mockReturnValue(mockRuntime());

    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
      runtimeFor,
    });
    await launcher.launch({ identity: ID, prompt: "go", profile: "compliant" });

    expect(runtimeFor).toHaveBeenCalledWith({ type: "opencode" });
  });

  it("falls back to the default runtime, loudly, when no factory was supplied", async () => {
    mockAgent({
      capabilities: [],
      profiles: { compliant: { runtime: { type: "opencode" } } },
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fallback = mockRuntime();

    const launcher = createLauncher(fallback, {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await launcher.launch({ identity: ID, prompt: "go", profile: "compliant" });

    expect(fallback.execute).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no runtimeFor factory"));
  });
});

describe("grant axis", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);
  });

  function mockAgent(config: Record<string, unknown>) {
    mockFs.readFile.mockImplementation(async (path: any) => {
      if (String(path).endsWith("agent.json")) return JSON.stringify(config);
      if (/(PERSONA|SYSTEM)\.md$/.test(String(path))) return "persona";
      throw new Error(`Unmocked readFile: ${path}`);
    });
  }

  it("applies the policy on both axes, defaulting the grant to user", async () => {
    mockAgent({ capabilities: ["notion"] });
    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await launcher.launch({ identity: ID, prompt: "go" });

    expect(filterCapabilitiesByPolicy).toHaveBeenCalledWith(
      ["notion"],
      expect.anything(),
      "team",
      "user"
    );
    expect(isAllowed).toHaveBeenCalledWith(expect.anything(), "team", "user", "base-tools");
  });

  it("passes a profile's declared grant through on a team run", async () => {
    mockAgent({ capabilities: ["notion"], profiles: { infra: { grant: "admin" } } });
    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await launcher.launch({ identity: ID, prompt: "go", profile: "infra" });

    expect(resolveGrant).toHaveBeenCalledWith("admin", "team");
    expect(filterCapabilitiesByPolicy).toHaveBeenCalledWith(
      ["notion"],
      expect.anything(),
      "team",
      "admin"
    );
  });

  it("clamps an admin profile down to user on a guest run", async () => {
    mockAgent({ capabilities: ["notion"], profiles: { infra: { grant: "admin" } } });
    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });
    await launcher.launch({
      identity: { ...ID, trustTier: "guest" },
      prompt: "go",
      profile: "infra",
    });

    expect(filterCapabilitiesByPolicy).toHaveBeenCalledWith(
      ["notion"],
      expect.anything(),
      "guest",
      "user"
    );
    expect(isAllowed).toHaveBeenCalledWith(expect.anything(), "guest", "user", "base-tools");
  });
});

describe("executor placement", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);
  });

  /** agent.json plus the capability declarations placement will read. */
  function mockAgent(
    config: Record<string, unknown>,
    caps: Record<string, unknown> = {}
  ) {
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) return JSON.stringify(config);
      if (/(PERSONA|SYSTEM)\.md$/.test(p)) return "persona";
      const name = p.split("/").pop()!.replace(/\.json$/, "");
      if (name in caps) return JSON.stringify(caps[name]);
      throw new Error(`Unmocked readFile: ${path}`);
    });
  }

  const browserCap = {
    name: "browser",
    requirements: ["persistent-profile", "stable-egress-ip"],
  };

  it("defaults to the persistent executor, where browser work is placeable", async () => {
    mockAgent({ capabilities: ["browser"] }, { browser: browserCap });
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go" });

    expect(result.success).toBe(true);
    expect(runtime.execute).toHaveBeenCalled();
  });

  it("refuses an ephemeral run that needs the browser profile, before the runtime starts", async () => {
    mockAgent(
      { capabilities: ["browser"], profiles: { cloud: { executor: "ephemeral" } } },
      { browser: browserCap }
    );
    const runtime = mockRuntime();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });

    // The point of the mechanism: no subprocess, and a reason that names the
    // capability — not a browser that mounts and degrades at first tool use.
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toContain('"browser"');
    expect(result.error).toContain("ephemeral");
    err.mockRestore();
  });

  it("places an ephemeral run whose profile dropped the capability that needed the host", async () => {
    mockAgent(
      {
        capabilities: ["browser", "notion"],
        profiles: {
          cloud: { executor: "ephemeral", removeCapabilities: ["browser"] },
        },
      },
      { browser: browserCap, notion: { name: "notion" } }
    );
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });

    expect(result.success).toBe(true);
    expect(runtime.execute).toHaveBeenCalled();
  });

  it("refuses an ephemeral run that enables chrome without listing the capability", async () => {
    mockAgent(
      {
        capabilities: [],
        enableChrome: true,
        profiles: { cloud: { executor: "ephemeral" } },
      },
      { chrome: { name: "chrome", requirements: ["host-browser"] } }
    );
    const runtime = mockRuntime();
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go", profile: "cloud" });

    expect(runtime.execute).not.toHaveBeenCalled();
    expect(result.error).toContain('"chrome"');
    err.mockRestore();
  });

  it("keeps a resumable session id on a refusal so the caller can still thread the failure", async () => {
    mockAgent(
      { capabilities: ["browser"], profiles: { cloud: { executor: "ephemeral" } } },
      { browser: browserCap }
    );
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const launcher = createLauncher(mockRuntime(), {
      agentDir: "/agent",
      capabilitiesDir: "/caps",
    });

    const result = await launcher.launch({
      identity: ID,
      prompt: "go",
      profile: "cloud",
      sessionId: "sess-prior",
    });

    expect(result.sessionId).toBe("sess-prior");
    err.mockRestore();
  });
});

// MAT-169. A capability is in one of three states for a run: not configured
// (skipped by the resolver, nothing to say), configured and connected, or
// configured and *failed*. Only the third is new here, and it has to reach the
// agent — or it reads exactly like the first.
describe("capabilities that fail to connect", () => {
  const linearServer = {
    transport: "http" as const,
    url: "https://mcp.linear.app/mcp",
    headers: { Authorization: "Bearer tok" },
  };
  const timedOut = {
    name: "linear",
    reason: "connection timed out after 10s (https://mcp.linear.app/mcp)",
    detectedBy: "preflight" as const,
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    mockFs.readFile.mockImplementation(async (path: any) => {
      const p = String(path);
      if (p.endsWith("agent.json")) {
        return JSON.stringify({ ...baseAgentConfig, capabilities: ["linear", "reply"] });
      }
      if (p.endsWith("PERSONA.md")) return "You are Bogtrotter.";
      if (p.endsWith("SYSTEM.md")) return "How you work.";
      throw new Error(`Unmocked readFile: ${path}`);
    });
    mockFs.mkdir.mockResolvedValue(undefined as any);
    mockFs.lstat.mockRejectedValue(new Error("ENOENT"));
    mockFs.symlink.mockResolvedValue(undefined);
    mockFs.readdir.mockResolvedValue([] as any);
    vi.mocked(resolveCapabilities).mockResolvedValue({
      servers: {
        linear: linearServer,
        reply: { command: "node", args: ["reply-mcp.mjs"] },
      },
      flags: [],
      disallowedTools: [],
      warnings: [],
      skipped: [],
    } as any);
  });

  afterEach(() => {
    vi.mocked(resolveCapabilities).mockResolvedValue({
      servers: {},
      flags: [],
      disallowedTools: [],
      warnings: [],
      skipped: [],
    } as any);
    vi.mocked(preflightHostedServers).mockResolvedValue([]);
  });

  it("tells the agent in its run context, unmounts the server, and records the failure", async () => {
    vi.mocked(preflightHostedServers).mockResolvedValueOnce([timedOut]);
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "move MAT-1 to done" });

    const call = (runtime.execute as any).mock.calls[0][0];
    // What the agent is told and what it has are the same thing: the failed
    // server isn't handed to the engine to time out on a second time, and its
    // tools aren't allowed by name either.
    expect(Object.keys(call.mcpServers)).toEqual(["reply"]);
    expect(call.prompt).toContain(
      "Capability `linear` is configured but failed to connect: connection timed out after 10s"
    );
    // In the run context, ahead of the message it bears on.
    expect(call.prompt.indexOf("failed to connect")).toBeLessThan(
      call.prompt.indexOf("move MAT-1 to done")
    );
    // And on the result, for the caller to put on the trace.
    expect(result.capabilityFailures).toEqual([timedOut]);
  });

  it("tells a resumed run too, which gets no run-context preamble", async () => {
    vi.mocked(preflightHostedServers).mockResolvedValueOnce([timedOut]);
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    await launcher.launch({ identity: ID, prompt: "and now?", sessionId: "old" });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(call.prompt).not.toContain("You are Bogtrotter.");
    expect(call.prompt).toContain("Capability `linear` is configured but failed to connect");
  });

  it("says nothing when everything configured connected", async () => {
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go" });

    const call = (runtime.execute as any).mock.calls[0][0];
    expect(Object.keys(call.mcpServers).sort()).toEqual(["linear", "reply"]);
    expect(call.prompt).not.toContain("failed to connect");
    expect(result.capabilityFailures).toBeUndefined();
  });

  it("doesn't report a capability that was never configured as failed", async () => {
    // No token: the resolver skips linear, so it is never mounted or probed.
    vi.mocked(resolveCapabilities).mockResolvedValueOnce({
      servers: { reply: { command: "node", args: ["reply-mcp.mjs"] } },
      flags: [],
      disallowedTools: [],
      warnings: [],
      skipped: [{ name: "linear", missingVars: ["LINEAR_ACCESS_TOKEN"] }],
    } as any);
    const runtime = mockRuntime();
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go" });

    expect(vi.mocked(preflightHostedServers).mock.calls.at(-1)![0]).not.toHaveProperty("linear");
    expect((runtime.execute as any).mock.calls[0][0].prompt).not.toContain("failed to connect");
    expect(result.capabilityFailures).toBeUndefined();
  });

  it("records a failure the engine reports itself, for a server the preflight can't probe", async () => {
    const runtime = mockRuntime({ mcpFailures: [{ name: "reply", status: "failed" }] });
    const launcher = createLauncher(runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });

    const result = await launcher.launch({ identity: ID, prompt: "go" });

    expect(result.capabilityFailures).toEqual([
      {
        name: "reply",
        reason: 'the agent runtime reported it as "failed" when it started',
        detectedBy: "runtime",
      },
    ]);
  });

  it("in a live session, tells the next turn about a failure the engine reported, once", async () => {
    const mock = mockSessionRuntime();
    mock.session.send.mockImplementationOnce(async (prompt: string) => {
      mock.sent.push(prompt);
      return {
        output: null,
        sessionId: "sess-1",
        rawText: "done",
        mcpFailures: [{ name: "reply", status: "failed" }],
      };
    });
    mock.session.send.mockImplementation(async (prompt: string) => {
      mock.sent.push(prompt);
      return { output: null, sessionId: "sess-1", rawText: "done" };
    });
    const launcher = createLauncher(mock.runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    const session = await launcher.launchSession({ identity: ID });

    const first = await session.send("ONE");
    const second = await session.send("TWO");
    const third = await session.send("THREE");

    // The first turn's prompt was already sent when the engine reported it.
    expect(mock.sent[0]).not.toContain("failed to connect");
    expect(mock.sent[1]).toContain("Capability `reply` is configured but failed to connect");
    expect(mock.sent[2]).not.toContain("failed to connect");
    // Recorded on every turn's result from the moment it's known.
    expect(first.result.capabilityFailures).toHaveLength(1);
    expect(third.result.capabilityFailures).toHaveLength(1);
    expect(second.result.capabilityFailures![0].name).toBe("reply");
  });

  it("in a live session, puts a preflight failure in the first turn's run context only", async () => {
    vi.mocked(preflightHostedServers).mockResolvedValueOnce([timedOut]);
    const mock = mockSessionRuntime();
    mock.session.send.mockImplementation(async (prompt: string) => {
      mock.sent.push(prompt);
      return { output: null, sessionId: "sess-1", rawText: "done" };
    });
    const launcher = createLauncher(mock.runtime, { agentDir: "/agent", capabilitiesDir: "/caps" });
    const session = await launcher.launchSession({ identity: ID });

    expect(Object.keys(mock.openSessionInput().mcpServers)).toEqual(["reply"]);
    await session.send("ONE");
    await session.send("TWO");

    expect(mock.sent[0]).toContain("Capability `linear` is configured but failed to connect");
    expect(mock.sent[1]).not.toContain("failed to connect");
  });
});

