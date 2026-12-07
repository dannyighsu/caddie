import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "fs/promises";
import { tmpdir } from "os";
import { resolve } from "path";
import { createRemoteDispatcher, describeExecutorRefusal } from "./remote.js";
import { createRunner } from "./runner.js";
import type { SecretPolicy } from "./secrets.js";
import { projectDirFor, transcriptPath } from "./transcript.js";
import { serializeInput } from "./protocol.js";
import type { RunRequest, RunStatus } from "./protocol.js";
import type { AgentInput, AgentResult } from "../agent/types.js";

const policy: SecretPolicy = {
  exportable: { ANTHROPIC_API_KEY: "model credentials" },
  conflicts: {},
  harnessProvided: ["HARNESS_ROOT"],
};

const input: AgentInput = {
  prompt: "fix the bug",
  profile: "code",
  identity: { trustTier: "team", senderIdentity: "Owner", originChannel: "linear" },
};

const ORCHESTRATOR = "/home/agent/.caddie";
const CONTAINER = "/workspace";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(resolve(tmpdir(), "caddie-remote-"));
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/**
 * A fake executor service: records what it was sent, answers `POST /run` with
 * an id, and `GET /run/:id` with whatever `respond` returns.
 */
function service(respond: (request: RunRequest) => RunStatus | Promise<RunStatus>) {
  const sent: RunRequest[] = [];
  const headers: Record<string, string>[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace("https://runner.test", "");
    headers.push((init?.headers ?? {}) as Record<string, string>);
    if (path === "/run" && init?.method === "POST") {
      sent.push(JSON.parse(String(init.body)) as RunRequest);
      return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
    }
    if (path.startsWith("/run/")) {
      return new Response(JSON.stringify(await respond(sent[0])), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return { sent, headers, fetchImpl };
}

function dispatcher(
  fetchImpl: typeof fetch,
  secrets: Record<string, string> = { ANTHROPIC_API_KEY: "sk-x", NOTION_INTERNAL_TOKEN: "ntn-x" }
) {
  return createRemoteDispatcher({
    endpoint: "https://runner.test/",
    token: "tok",
    secrets: async () => secrets,
    policy: async () => policy,
    workspace: ORCHESTRATOR,
    home,
    pollIntervalMs: 0,
    fetchImpl,
    sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
  });
}

const okResult: AgentResult = {
  success: true,
  output: null,
  rawText: "done",
  sessionId: "sess-1",
};

describe("createRemoteDispatcher", () => {
  it("provisions only what the policy allows, and authenticates", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    const result = await dispatcher(svc.fetchImpl).launch(input);

    expect(result.success).toBe(true);
    expect(result.executor).toBe("ephemeral");
    expect(svc.sent[0].env).toEqual({ ANTHROPIC_API_KEY: "sk-x" });
    expect(svc.headers[0].authorization).toBe("Bearer tok");
  });

  it("includes per-run values the caller mints", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({}),
      policy: async () => policy,
      perRunEnv: async () => ({ ANTHROPIC_API_KEY: "sk-brokered", GH_TOKEN: "ghs-scoped" }),
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      fetchImpl: svc.fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
    }).launch(input);

    expect(svc.sent[0].env).toEqual({
      ANTHROPIC_API_KEY: "sk-brokered",
      GH_TOKEN: "ghs-scoped",
    });
  });

  it("carries the session transcript out when resuming", async () => {
    await mkdir(projectDirFor(ORCHESTRATOR, home), { recursive: true });
    await writeFile(
      transcriptPath("sess-1", { workspace: ORCHESTRATOR, home }),
      JSON.stringify({ type: "user", cwd: ORCHESTRATOR }) + "\n"
    );
    const svc = service(() => ({ status: "done", result: okResult }));

    await dispatcher(svc.fetchImpl).launch({ ...input, sessionId: "sess-1" });
    expect(svc.sent[0].transcript?.sessionId).toBe("sess-1");
  });

  it("still runs when there is no local transcript to resume from", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await dispatcher(svc.fetchImpl).launch({ ...input, sessionId: "gone" });
    expect(result.success).toBe(true);
    expect(svc.sent[0].transcript).toBeUndefined();
    expect(warn).toHaveBeenCalled();
  });

  it("writes the finished run's transcript back onto the orchestrator", async () => {
    // This is what makes a cloud run visible to introspect and resumable next
    // turn: without it, "what happened in that run?" has no answer here.
    const svc = service(() => ({
      status: "done",
      result: okResult,
      transcript: {
        sessionId: "sess-1",
        jsonl: JSON.stringify({ type: "assistant", cwd: CONTAINER }) + "\n",
      },
    }));

    await dispatcher(svc.fetchImpl).launch(input);
    const landed = await readFile(
      transcriptPath("sess-1", { workspace: ORCHESTRATOR, home }),
      "utf-8"
    );
    expect(JSON.parse(landed.trim()).cwd).toBe(ORCHESTRATOR);
  });

  it("polls until the run finishes", async () => {
    let polls = 0;
    const svc = service(() =>
      ++polls < 3 ? { status: "running" } : { status: "done", result: okResult }
    );

    const result = await dispatcher(svc.fetchImpl).launch(input);
    expect(result.rawText).toBe("done");
    expect(polls).toBe(3);
  });

  it("routes every request for a run to the conversation's lane", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });

    // The POST and every poll: a poll on the wrong lane reaches an instance
    // that never had the run, which reads as "the container slept mid-run".
    expect(svc.headers.length).toBeGreaterThan(1);
    for (const h of svc.headers) expect(h["x-caddie-lane"]).toBe("conv-42");
  });

  it("shares the default lane when the run has no conversation", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    await dispatcher(svc.fetchImpl).launch(input);
    expect(svc.headers[0]["x-caddie-lane"]).toBe("default");
  });

  it("sanitizes a lane that wouldn't survive an HTTP header", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    await dispatcher(svc.fetchImpl).launch({ ...input, lane: "slack/C123 \nts=9.9" });
    expect(svc.headers[0]["x-caddie-lane"]).toBe("slack-C123--ts-9.9");
  });

  it("reports a busy lane as a waiting turn, not as a crash", async () => {
    // One container per lane, one workspace per container: the runner refuses a
    // second concurrent run rather than corrupting the first one's clone.
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ error: "busy" }), { status: 409 })) as unknown as typeof fetch;
    const result = await dispatcher(fetchImpl).launch({ ...input, lane: "conv-42" });

    expect(result.success).toBe(false);
    expect(result.error).toContain("conv-42");
    expect(result.error).toContain("still running an earlier turn");
  });

  it("returns a failed result when the executor is unreachable", async () => {
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);
    expect(result.success).toBe(false);
    expect(result.error).toContain("ECONNREFUSED");
  });

  it("returns a failed result when the executor rejects the run", async () => {
    const fetchImpl = (async () =>
      new Response("unauthorized", { status: 401 })) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);
    expect(result.success).toBe(false);
    expect(result.error).toContain("401");
  });

  it("does not inline a CDN error page into the failure", async () => {
    // The commonest misconfiguration: EXECUTOR_ENDPOINT points somewhere with
    // no Worker behind it, so an HTML error page answers instead of the
    // protocol. Reporting it verbatim buried the status in kilobytes of markup.
    const page = `<!DOCTYPE html>\n<html><head><style>${"a{}".repeat(2000)}</style></head></html>`;
    const fetchImpl = (async () =>
      new Response(page, { status: 404 })) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);
    expect(result.success).toBe(false);
    expect(result.error).toContain("404");
    expect(result.error).toContain("HTML error page");
    expect(result.error).toContain("EXECUTOR_ENDPOINT");
    expect(result.error).not.toContain("DOCTYPE");
    expect(result.error!.length).toBeLessThan(300);
  });

  it("gives up when the executor forgets the run", async () => {
    // A container that slept takes its in-flight runs with it. Better a clear
    // failure than polling a 404 for half an hour.
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
      }
      return new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);
    expect(result.success).toBe(false);
    expect(result.error).toContain("lost run");
  });

  it("keeps polling through a transient server error", async () => {
    let polls = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
      }
      if (++polls === 1) return new Response("bad gateway", { status: 502 });
      return new Response(JSON.stringify({ status: "done", result: okResult }), { status: 200 });
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);
    expect(result.success).toBe(true);
  });

  it("gives up at the polling ceiling", async () => {
    const svc = service(() => ({ status: "running" }));
    const result = await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 1,
      runCeilingMs: 5,
      fetchImpl: svc.fetchImpl,
    }).launch(input);

    expect(result.success).toBe(false);
    expect(result.error).toContain("did not finish");
  });

  it("refuses before dispatch when the policy withheld the model credential", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    const result = await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      // The deny-all policy a missing initializer used to produce.
      policy: async () => ({ exportable: {}, conflicts: {}, harnessProvided: [] }),
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      fetchImpl: svc.fetchImpl,
    }).launch(input);

    expect(result.success).toBe(false);
    expect(result.error).toContain("ANTHROPIC_API_KEY");
    expect(result.error).toContain("export policy");
    // Nothing was posted: the run would only have failed inside the container.
    expect(svc.sent).toHaveLength(0);
  });

  it("refuses before dispatch when the install has no model credential at all", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    const result = await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ NOTION_INTERNAL_TOKEN: "ntn-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      fetchImpl: svc.fetchImpl,
    }).launch(input);

    expect(result.success).toBe(false);
    expect(result.error).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(svc.sent).toHaveLength(0);
  });

  it("reads the policy per run rather than once at construction", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    let reads = 0;
    const d = createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => {
        reads++;
        return policy;
      },
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      fetchImpl: svc.fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
    });
    expect(reads).toBe(0);
    await d.launch(input);
    expect(reads).toBe(1);
  });
});

describe("describeExecutorRefusal", () => {
  const endpoint = "https://runner.test";

  it("uses the runner's own error field when it answered in the protocol", () => {
    const message = describeExecutorRefusal(400, '{"error":"a run needs input.prompt"}', endpoint);
    expect(message).toContain("400");
    expect(message).toContain("a run needs input.prompt");
    expect(message).not.toContain("{");
  });

  it("falls back to `message` when that is what the body carries", () => {
    expect(describeExecutorRefusal(500, '{"message":"boom"}', endpoint)).toContain("boom");
  });

  it("names the token when the executor rejects the bearer", () => {
    const message = describeExecutorRefusal(401, '{"error":"unauthorized"}', endpoint);
    expect(message).toContain("unauthorized");
    expect(message).toContain("EXECUTOR_TOKEN");
  });

  it("points at the endpoint when nothing is deployed behind it", () => {
    expect(describeExecutorRefusal(404, "", endpoint)).toContain(endpoint);
  });

  it("truncates an unrecognized body rather than carrying all of it", () => {
    const body = "x".repeat(5000);
    const message = describeExecutorRefusal(502, body, endpoint);
    expect(message.length).toBeLessThan(300);
    expect(message).toContain("\u2026");
  });

  it("says only the status when there is no body at all", () => {
    expect(describeExecutorRefusal(503, "   ", endpoint)).toBe("Executor refused the run: 503.");
  });

  it("keeps a short plain-text body as it is", () => {
    expect(describeExecutorRefusal(418, "teapot", endpoint)).toContain("teapot");
  });

  it("treats malformed JSON as text instead of throwing", () => {
    expect(describeExecutorRefusal(500, '{"error":', endpoint)).toContain('{"error":');
  });
});

describe("createRunner concurrency", () => {
  it("refuses a second run while one is in flight", async () => {
    // A container has one workspace and one Claude config dir. Parallelism is
    // the lane's job — two conversations are two containers — so the correct
    // answer here is "no", not "both at once in one clone".
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const runner = createRunner({
      agentDir: resolve(home, "agent"),
      workspace: CONTAINER,
      home,
      launcher: {
        async launch(): Promise<AgentResult> {
          await gate;
          return okResult;
        },
      },
    });

    const request = { input: serializeInput(input), env: {} } as RunRequest;
    const first = runner.start(request);
    expect(first).toBeTruthy();
    expect(runner.busy()).toBe(true);
    expect(runner.start(request)).toBeNull();

    release();
    // Let the finished run settle, then the lane is free again.
    await vi.waitFor(() => expect(runner.busy()).toBe(false));
    expect(runner.start(request)).toBeTruthy();
  });
});

describe("dispatcher and runner together", () => {
  it("round-trips a resumed conversation through a container", async () => {
    // The end-to-end claim of the ephemeral executor: the same Claude session
    // continues on a machine that has never seen it. The launcher is faked —
    // what's under test is the seam, not the agent.
    const containerAgentDir = resolve(home, "container-agent");
    const launched: AgentInput[] = [];
    const runner = createRunner({
      agentDir: containerAgentDir,
      workspace: CONTAINER,
      home,
      launcher: {
        async launch(received: AgentInput): Promise<AgentResult> {
          launched.push(received);
          // What the CLI would have written, in the container's own project dir.
          await mkdir(projectDirFor(CONTAINER, home), { recursive: true });
          const existing = await readFile(
            transcriptPath("sess-1", { workspace: CONTAINER, home }),
            "utf-8"
          ).catch(() => "");
          await writeFile(
            transcriptPath("sess-1", { workspace: CONTAINER, home }),
            existing + JSON.stringify({ type: "assistant", cwd: CONTAINER, turn: 2 }) + "\n"
          );
          return { ...okResult, rawText: "fixed it" };
        },
      },
    });

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://runner.test", "");
      if (path === "/run" && init?.method === "POST") {
        const runId = runner.start(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId }), { status: 200 });
      }
      const status = runner.status(path.slice("/run/".length));
      return status
        ? new Response(JSON.stringify(status), { status: 200 })
        : new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;

    // Turn one's transcript is on the orchestrator, as a previous cloud run
    // would have left it.
    await mkdir(projectDirFor(ORCHESTRATOR, home), { recursive: true });
    await writeFile(
      transcriptPath("sess-1", { workspace: ORCHESTRATOR, home }),
      JSON.stringify({ type: "user", cwd: ORCHESTRATOR, turn: 1 }) + "\n"
    );

    const result = await dispatcher(fetchImpl).launch({ ...input, sessionId: "sess-1" });

    expect(result.success).toBe(true);
    expect(result.rawText).toBe("fixed it");
    // The run inside the container asked to resume the same session...
    expect(launched[0].sessionId).toBe("sess-1");
    // ...it was handed turn one, rewritten to the container's own cwd...
    const inContainer = await readFile(
      transcriptPath("sess-1", { workspace: CONTAINER, home }),
      "utf-8"
    );
    expect(JSON.parse(inContainer.trim().split("\n")[0])).toMatchObject({
      turn: 1,
      cwd: CONTAINER,
    });
    // ...and both turns came home, addressed to the orchestrator's workspace.
    const landed = await readFile(
      transcriptPath("sess-1", { workspace: ORCHESTRATOR, home }),
      "utf-8"
    );
    const turns = landed.trim().split("\n").map((l) => JSON.parse(l));
    expect(turns.map((t) => t.turn)).toEqual([1, 2]);
    expect(turns.every((t) => t.cwd === ORCHESTRATOR)).toBe(true);
    // The provisioned environment landed as the agent's .env inside the container.
    expect(await readFile(resolve(containerAgentDir, ".env"), "utf-8")).toBe(
      'ANTHROPIC_API_KEY="sk-x"\n'
    );
  });
});
