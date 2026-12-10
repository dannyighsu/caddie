import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile } from "fs/promises";
import { tmpdir } from "os";
import { dirname, resolve } from "path";
import {
  containerWarmupBackoff,
  createRemoteDispatcher,
  describeExecutorRefusal,
  isContainerWarmupRefusal,
  LOST_RUN_PROMPT_PREFIX,
} from "./remote.js";
import { createRunner as makeRunner } from "./runner.js";
import type { SecretPolicy } from "./secrets.js";
import { projectDirFor, transcriptPath } from "./transcript.js";
import { serializeInput } from "./protocol.js";
import type { ControlCall, ControlResult } from "./protocol.js";
import type { McpProxyHost } from "./mcp-proxy.js";
import type { RunRequest, RunStatus } from "./protocol.js";
import type { WireAttachment } from "./attachments.js";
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

/**
 * Stands in for `/workspace`, the container's workspace path — and deliberately
 * a real temp directory rather than that literal. `createRunner` secures the
 * work tree it is given at the end of every run (worktree.ts), so a hardcoded
 * `/workspace` means these tests commit and push whatever is in it. That is
 * nothing on a developer's laptop and the live checkout when the suite runs
 * inside the image, which is exactly where someone runs it to debug a cloud
 * run. A temp dir is not a repo, so securing it is the no-op it should be.
 */
let CONTAINER: string;

let home: string;
beforeEach(async () => {
  home = await mkdtemp(resolve(tmpdir(), "caddie-remote-"));
  CONTAINER = await mkdtemp(resolve(tmpdir(), "caddie-container-"));
});
/**
 * Every runner a test built. `start` is deliberately not awaited — the real
 * `POST /run` answers immediately and the dispatcher polls — so a run can
 * still be writing into the temp home or workspace after the test body has
 * returned. Deleting those out from under it is what made this suite flake
 * with ENOTEMPTY, so teardown waits for the lane to go idle first.
 */
const live: ReturnType<typeof makeRunner>[] = [];

function createRunner(config: Parameters<typeof makeRunner>[0]) {
  const runner = makeRunner(config);
  live.push(runner);
  return runner;
}

/** Wait for every runner to finish writing. Bounded: a test that deliberately
 * leaves a turn hanging should still tear down rather than hang the suite. */
async function drain(): Promise<void> {
  for (const runner of live) {
    for (let i = 0; i < 500 && runner.busy(); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  live.length = 0;
}

afterEach(async () => {
  await drain();
  await rm(home, { recursive: true, force: true });
  await rm(CONTAINER, { recursive: true, force: true });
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

  it("carries the session's branch out to the container", async () => {
    // The container's disk may be gone; the branch name is how a resumed turn
    // finds its work again, so it has to be sent rather than recalled.
    const svc = service(() => ({ status: "done", result: okResult }));

    await dispatcher(svc.fetchImpl).launch({ ...input, branch: "mat-164-the-task" });
    expect(svc.sent[0].input.branch).toBe("mat-164-the-task");
  });

  it("brings the branch the run ended on home", async () => {
    const svc = service(() => ({
      status: "done",
      result: { ...okResult, branch: "mat-164-the-task" },
    }));

    const result = await dispatcher(svc.fetchImpl).launch({ ...input });
    // The caller persists this on the conversation, which is what makes the
    // next turn independent of the agent's memory.
    expect(result.branch).toBe("mat-164-the-task");
  });

  it("reports no branch when the run never reached a container", async () => {
    // A failed dispatch must not look like "this session has no branch": the
    // caller would clear a record it still needs. See portal/lib/session-branch.
    const fetchImpl = (async () => {
      throw new Error("connect ECONNREFUSED");
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch({ ...input, branch: "mat-164-the-task" });
    expect(result.success).toBe(false);
    expect(result.branch).toBeUndefined();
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

  /**
   * A busy lane (MAT-177).
   *
   * One container per lane, one workspace per container: the runner refuses a
   * second concurrent *run* rather than corrupting the first one's clone, and
   * that is still true. What used to happen next was the bug — `failed()`
   * recorded a failure and delivered nothing, so the person who sent the
   * message got silence while the code's own comment claimed they had been
   * told their earlier turn was still working.
   *
   * Every test below is a form of "the message must not disappear". Either it
   * reaches the turn in flight, or the result says `laneBusy` so the caller
   * holds it and runs it next.
   */
  describe("a message for a lane that is mid-turn", () => {
    /**
     * A runner that is busy with `busyRunId` and answers a steer with
     * `steerStatus`/`steerBody`.
     */
    function busyService(opts: {
      busyRunId?: string;
      steerStatus?: number;
      steerBody?: unknown;
    }) {
      const steers: Array<{ path: string; body: unknown }> = [];
      let posts = 0;
      const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
        const path = String(url).replace("https://runner.test", "");
        if (path === "/run" && init?.method === "POST") {
          posts++;
          return new Response(
            JSON.stringify({
              error: "busy",
              ...(opts.busyRunId ? { runId: opts.busyRunId } : {}),
            }),
            { status: 409 }
          );
        }
        if (path.endsWith("/steer")) {
          steers.push({ path, body: JSON.parse(String(init?.body)) });
          return new Response(JSON.stringify(opts.steerBody ?? { steered: true, runId: "run-9" }), {
            status: opts.steerStatus ?? 200,
          });
        }
        return new Response("not found", { status: 404 });
      }) as unknown as typeof fetch;
      return { steers, fetchImpl, posts: () => posts };
    }

    it("folds the message into the turn already running", async () => {
      const svc = busyService({ busyRunId: "run-9" });
      const result = await dispatcher(svc.fetchImpl).launch({
        ...input,
        lane: "conv-42",
        steerPrompt: "and also check the migration",
      });

      // Sent to the run that holds the lane, not to a new one.
      expect(svc.steers).toHaveLength(1);
      expect(svc.steers[0].path).toBe("/run/run-9/steer");
      // The continuing form of the message, not the history-laden cold prompt.
      expect(svc.steers[0].body).toEqual({ prompt: "and also check the migration" });

      // And the result says the message joined a turn someone else owns: no
      // text of its own, so the answer is not delivered twice.
      expect(result.success).toBe(true);
      expect(result.steered).toBe(true);
      expect(result.rawText).toBe("");
      expect(result.laneBusy).toBeUndefined();
    });

    it("falls back to the full prompt when no steering form was supplied", async () => {
      const svc = busyService({ busyRunId: "run-9" });
      await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });
      expect(svc.steers[0].body).toEqual({ prompt: "fix the bug" });
    });

    it("holds the message when the runner refuses the steer", async () => {
      // The turn was finishing as the message landed. Not a drop: the caller's
      // floor runs it as the conversation's next turn.
      const svc = busyService({
        busyRunId: "run-9",
        steerStatus: 409,
        steerBody: { steered: false, reason: "that run has already finished" },
      });
      const result = await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });

      expect(result.success).toBe(false);
      expect(result.laneBusy).toBe(true);
      expect(result.steered).toBeUndefined();
      expect(result.error).toContain("conv-42");
      expect(result.error).toContain("already finished");
      expect(result.error).toContain("next turn");
    });

    it("holds the message when the container predates the steer endpoint", async () => {
      // An install whose image is older than this change. The floor is the
      // behaviour that build supports, and it must not read as a crash.
      const svc = busyService({ busyRunId: "run-9", steerStatus: 404, steerBody: {} });
      const result = await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });

      expect(result.laneBusy).toBe(true);
      expect(result.error).toContain("no steer endpoint");
    });

    it("holds the message when the 409 doesn't say which run holds the lane", async () => {
      const svc = busyService({});
      const result = await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });

      expect(svc.steers).toHaveLength(0);
      expect(result.laneBusy).toBe(true);
      expect(result.error).toContain("still running an earlier turn");
    });

    it("never starts a second run in the lane's one clone", async () => {
      // The invariant this change does *not* lift. Whatever happens to the
      // message, the lane runs one run at a time.
      const svc = busyService({ busyRunId: "run-9" });
      await dispatcher(svc.fetchImpl).launch({ ...input, lane: "conv-42" });
      expect(svc.posts()).toBe(1);
    });
  });

  it("tells the caller the lane is claimed, once per run", async () => {
    // What orders two messages that arrive in the same second: the caller
    // releases the next one as soon as this run owns the lane, rather than
    // after the whole turn. See portal/lib/lane-gate.ts.
    const svc = service(() => ({ status: "done", result: okResult }));
    const dispatched: string[] = [];
    await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      onDispatched: (lane) => dispatched.push(lane),
      fetchImpl: svc.fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
    }).launch({ ...input, lane: "conv-42" });

    expect(dispatched).toEqual(["conv-42"]);
  });

  it("tells the caller the lane is claimed even when the run never started", async () => {
    // A hook that only fired on success would wedge every later message in the
    // conversation behind a run that never got off the ground.
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const dispatched: string[] = [];
    const result = await createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      onDispatched: (lane) => dispatched.push(lane),
      fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
    }).launch({ ...input, lane: "conv-42" });

    expect(result.success).toBe(false);
    expect(dispatched).toEqual(["conv-42"]);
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

describe("a dispatch refused for want of a warm container", () => {
  /**
   * Cloudflare's placement refusal, verbatim from the failures of 2026-12-09
   * UTC. Note it guesses at the concurrency ceiling in its own body and was
   * wrong about it every time — the app allows 20 instances and 7 lanes were
   * active. Matching on that text instead of the status would conflate it with
   * the ceiling below.
   */
  const NO_INSTANCE =
    "There is no Container instance available at this time. This is likely " +
    "because you have reached your max concurrent instance count (set in " +
    "wrangler config) or are you currently provisioning the Container.";

  /** The real ceiling, which waiting cannot clear. */
  const CEILING =
    "Failed to start container: Maximum number of running container instances " +
    "exceeded. Please wait for other instances to stop.";

  const CONTROL_URL = "http://control.test/api/control";

  const warmup = { status: 503, body: NO_INSTANCE };

  /**
   * An executor that refuses `POST /run` with `refusals`, in order, before
   * accepting it — plus the local control API the warm-up notice goes to, so
   * the test can count the notices.
   */
  function warmupService(refusals: { status: number; body: string }[]) {
    const notices: Record<string, unknown>[] = [];
    let attempts = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === CONTROL_URL) {
        notices.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const path = target.replace("https://runner.test", "");
      if (path === "/run" && init?.method === "POST") {
        const refusal = refusals[attempts++];
        if (refusal) return new Response(refusal.body, { status: refusal.status });
        return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
      }
      if (path.startsWith("/run/")) {
        return new Response(JSON.stringify({ status: "done", result: okResult }), {
          status: 200,
        });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    return { fetchImpl, notices, attempts: () => attempts };
  }

  /**
   * The dispatcher with its clock replaced: `sleep` records the backoff and
   * returns immediately, so a four-minute retry window costs the suite
   * nothing and the schedule itself is what gets asserted. The retry is
   * bounded by that schedule rather than by wall clock precisely so this
   * works — see `containerWarmupBackoff`.
   */
  function warmupDispatcher(fetchImpl: typeof fetch) {
    const slept: number[] = [];
    const dispatch = createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      controlUrl: CONTROL_URL,
      pollIntervalMs: 0,
      fetchImpl,
      sleep: async (ms: number) => {
        if (ms > 0) slept.push(ms);
      },
    });
    return { dispatch, slept };
  }

  /** A run with a conversation to post the notice back to. */
  const replying: AgentInput = {
    ...input,
    additionalEnv: {
      CADDIE_REPLY_TARGET: JSON.stringify({ channel: "C123", ts: "1733.0001" }),
    },
  };

  it("retries and runs the turn once an instance becomes available", async () => {
    const svc = warmupService([warmup, warmup]);
    const { dispatch, slept } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(true);
    expect(svc.attempts()).toBe(3);
    expect(slept).toEqual([5_000, 10_000]);
  });

  it("gives up after the budget and says it retried, and for how long", async () => {
    // More refusals than any schedule has attempts, so the bound under test is
    // the dispatcher's and not the fake's.
    const svc = warmupService(Array.from({ length: 200 }, () => warmup));
    const { dispatch, slept } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(false);
    expect(result.error).toContain("503");
    expect(result.error).toContain("Retried for");
    expect(result.error).toContain("attempts");
    // Bounded: one attempt per scheduled wait, plus the one that found no
    // instance after the last of them.
    const schedule = containerWarmupBackoff();
    expect(svc.attempts()).toBe(schedule.length + 1);
    expect(slept).toEqual(schedule);
    // About four minutes of waiting, and never more.
    const waited = slept.reduce((a, b) => a + b, 0);
    expect(waited).toBeLessThanOrEqual(4 * 60 * 1000);
    expect(waited).toBeGreaterThan(3 * 60 * 1000);
  });

  it("does not retry the concurrency ceiling, which is a 500", async () => {
    const svc = warmupService([{ status: 500, body: CEILING }]);
    const { dispatch, slept } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(false);
    expect(result.error).toContain("Maximum number of running container instances");
    expect(result.error).not.toContain("Retried for");
    expect(svc.attempts()).toBe(1);
    expect(slept).toEqual([]);
  });

  it("does not retry a 503 that means the runner is misconfigured", async () => {
    const svc = warmupService([{ status: 503, body: '{"error":"executor not configured"}' }]);
    const { dispatch } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(false);
    expect(result.error).toContain("executor not configured");
    expect(result.error).not.toContain("Retried for");
    expect(svc.attempts()).toBe(1);
  });

  it("posts the warm-up notice once, however many attempts it takes", async () => {
    const svc = warmupService(Array.from({ length: 200 }, () => warmup));
    const { dispatch } = warmupDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    expect(svc.notices).toHaveLength(1);
    expect(svc.notices[0]).toMatchObject({
      action: "reply",
      message: expect.stringContaining("Warming up a container"),
    });
    // The destination is the orchestrator's own record, never the container's.
    expect(svc.notices[0].replyTarget).toEqual({ channel: "C123", ts: "1733.0001" });
  });

  it("says nothing for a wait too short to be worth mentioning", async () => {
    const svc = warmupService([warmup]);
    const { dispatch } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(true);
    expect(svc.notices).toEqual([]);
  });

  it("has nobody to notify on a run with no conversation", async () => {
    const svc = warmupService([warmup, warmup, warmup, warmup]);
    const { dispatch } = warmupDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(input);

    expect(result.success).toBe(true);
    expect(svc.notices).toEqual([]);
  });
});

describe("isContainerWarmupRefusal", () => {
  it("matches the placement 503 whatever its casing", () => {
    expect(isContainerWarmupRefusal(503, "There is no Container instance available")).toBe(true);
    expect(isContainerWarmupRefusal(503, "no container instance available at this time")).toBe(
      true
    );
  });

  it("refuses to match any other status with the same text", () => {
    expect(isContainerWarmupRefusal(500, "There is no Container instance available")).toBe(false);
    expect(isContainerWarmupRefusal(429, "There is no Container instance available")).toBe(false);
  });

  it("refuses to match another 503", () => {
    expect(isContainerWarmupRefusal(503, '{"error":"executor not configured"}')).toBe(false);
    expect(isContainerWarmupRefusal(503, "")).toBe(false);
  });
});

describe("containerWarmupBackoff", () => {
  it("never plans more waiting than the budget allows", () => {
    const schedule = containerWarmupBackoff();
    expect(schedule.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(4 * 60 * 1000);
    expect(schedule.length).toBeGreaterThan(5);
  });

  it("backs off exponentially up to the cap and no further", () => {
    expect(containerWarmupBackoff(100_000, 5_000, 20_000)).toEqual([
      5_000, 10_000, 20_000, 20_000, 20_000, 20_000,
    ]);
  });

  it("plans nothing when the budget cannot afford one wait", () => {
    expect(containerWarmupBackoff(1_000, 5_000, 20_000)).toEqual([]);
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

    // Routes the way containers/runner/server.mjs does, including the
    // long-poll variant the dispatcher asks for.
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (path === "/run" && init?.method === "POST") {
        const runId = runner.start(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId }), { status: 200 });
      }
      if (path.endsWith("/control-results") && init?.method === "POST") {
        runner.settleControl(JSON.parse(String(init.body)).results ?? []);
        return new Response(JSON.stringify({ settled: true }), { status: 200 });
      }
      const runId = path.slice("/run/".length);
      const status = parsed.searchParams.get("awaitControl")
        ? await runner.statusAwait(runId, 25)
        : runner.status(runId);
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

  /**
   * The test that would have caught MAT-177, end to end: a second message for a
   * lane that is mid-turn, through a real runner and a real dispatcher.
   *
   * Before the fix this ended with the second message's run marked failed and
   * nothing delivered anywhere — the message was gone, and the person was left
   * waiting for a reply that was never coming. What it must end with instead is
   * the message inside the turn that holds the lane.
   */
  it("puts a second message into the turn in flight rather than dropping it", async () => {
    const sentToSession: string[] = [];
    let finishTurn!: () => void;
    const turnDone = new Promise<AgentResult>(
      (r) => (finishTurn = () => r({ ...okResult, rawText: "fixed it" }))
    );
    let turnStarted!: () => void;
    const started = new Promise<void>((r) => (turnStarted = r));
    let busy = false;

    const session = {
      sessionId: "sess-live",
      get busy() {
        return busy;
      },
      get closed() {
        return false;
      },
      async send(prompt: string) {
        sentToSession.push(prompt);
        if (busy) return { steered: true, result: await turnDone };
        busy = true;
        turnStarted();
        const result = await turnDone;
        busy = false;
        return { steered: false, result };
      },
      async close() {},
    };

    const runner = createRunner({
      agentDir: resolve(home, "steer-agent"),
      workspace: CONTAINER,
      home,
      launcher: {
        launch: async () => okResult,
        launchSession: async () => session as never,
      },
    });

    // Routes like containers/runner/server.mjs, 409 body and steer route
    // included.
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (path === "/run" && init?.method === "POST") {
        const runId = runner.start(JSON.parse(String(init.body)) as RunRequest);
        if (!runId) {
          const busyRunId = runner.busyRunId();
          return new Response(
            JSON.stringify({ error: "busy", ...(busyRunId ? { runId: busyRunId } : {}) }),
            { status: 409 }
          );
        }
        return new Response(JSON.stringify({ runId }), { status: 200 });
      }
      if (path.endsWith("/steer") && init?.method === "POST") {
        const runId = path.slice("/run/".length, -"/steer".length);
        const body = JSON.parse(String(init.body)) as {
          prompt: string;
          attachments?: WireAttachment[];
        };
        const outcome = await runner.steer(runId, body.prompt, body.attachments ?? []);
        return new Response(JSON.stringify(outcome), { status: outcome.steered ? 200 : 409 });
      }
      const runId = path.slice("/run/".length);
      const status = parsed.searchParams.get("awaitControl")
        ? await runner.statusAwait(runId, 25)
        : runner.status(runId);
      return status
        ? new Response(JSON.stringify(status), { status: 200 })
        : new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;

    const remote = dispatcher(fetchImpl);
    // The first message claims the lane.
    const first = remote.launch({ ...input, lane: "conv-42", prompt: "fix the bug" });
    await started;

    // The second arrives while that turn is working, with a screenshot on it —
    // the shape that was still broken after MAT-177: the message reached the
    // turn, but named a file on a disk the container has never had.
    const shot = resolve(home, "runs", "2026-12", "8_tuesday", "artifacts", "shot.png");
    await mkdir(dirname(shot), { recursive: true });
    await writeFile(shot, "png-bytes");
    const second = await remote.launch({
      ...input,
      lane: "conv-42",
      prompt: "cold prompt with history",
      steerPrompt: `and also check the migration\nAttached image: shot.png — saved to ${shot} (read this)`,
      attachments: [{ fileName: "shot.png", mimeType: "image/png", path: shot }],
    });

    // It did not fail, and it did not start a run of its own.
    expect(second.success).toBe(true);
    expect(second.steered).toBe(true);
    expect(second.rawText).toBe("");
    // It is in the turn that holds the lane, as the continuing form of the
    // message rather than the cold prompt.
    expect(sentToSession[0]).toBe("fix the bug");
    expect(sentToSession[1]).toContain("and also check the migration");

    // And the file it brought is a file: written into the container's
    // workspace, with the injected text repointed at it rather than at the
    // orchestrator's path.
    const named = /saved to (\S+) \(read/.exec(sentToSession[1])![1];
    expect(named).not.toBe(shot);
    expect(await readFile(named, "utf-8")).toBe("png-bytes");

    // And the turn it joined answers once, to whoever started it.
    finishTurn();
    const result = await first;
    expect(result.rawText).toBe("fixed it");
  });
});

/**
 * Inbound attachments, end to end. A person attaches a screenshot; the file is
 * downloaded on the orchestrator and the prompt names it there. The claim is
 * that a run in a container can open it — which takes the bytes travelling with
 * the run and the prompt being repointed. See ./attachments.ts.
 */
describe("this turn's attachments reaching the container", () => {
  /** An attachment where a channel's downloader puts it, on the orchestrator. */
  async function inbound(name: string, bytes: string): Promise<string> {
    const dir = resolve(home, "runs", "2026-12", "7_monday", "artifacts", "slack-C1");
    await mkdir(dir, { recursive: true });
    const path = resolve(dir, name);
    await writeFile(path, bytes);
    return path;
  }

  /** A dispatcher whose workspace is a real directory, so files can be read. */
  function hostDispatcher(fetchImpl: typeof fetch) {
    return createRemoteDispatcher({
      endpoint: "https://runner.test/",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: home,
      home,
      pollIntervalMs: 0,
      fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
    });
  }

  it("sends the bytes of the files the prompt names", async () => {
    const path = await inbound("shot.png", "png-bytes");
    const svc = service(() => ({ status: "done", result: okResult }));

    await hostDispatcher(svc.fetchImpl).launch({
      ...input,
      prompt: `Attached image: shot.png — saved to ${path}`,
      attachments: [{ fileName: "shot.png", mimeType: "image/png", path }],
    });

    const sent = svc.sent[0].attachments!;
    expect(sent).toHaveLength(1);
    expect(Buffer.from(sent[0].content!, "base64").toString()).toBe("png-bytes");
    // Placed where the orchestrator has it, relative to the workspace root —
    // which keeps it under `runs/`, out of a coding session's checkout.
    expect(sent[0].relPath).toBe("runs/2026-12/7_monday/artifacts/slack-C1/shot.png");
  });

  it("sends nothing for a turn with no attachments", async () => {
    const svc = service(() => ({ status: "done", result: okResult }));
    await hostDispatcher(svc.fetchImpl).launch(input);
    expect(svc.sent[0].attachments).toBeUndefined();
  });

  it("hands the run a path it can actually read", async () => {
    // The whole point, through a real runner: the prompt that arrives inside
    // the container names a file that is there.
    const path = await inbound("shot.png", "png-bytes");
    const launched: AgentInput[] = [];
    const runner = createRunner({
      agentDir: resolve(home, "container-agent"),
      workspace: CONTAINER,
      home,
      launcher: {
        async launch(received: AgentInput): Promise<AgentResult> {
          launched.push(received);
          return okResult;
        },
      },
    });
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path_ = new URL(String(url)).pathname;
      if (path_ === "/run" && init?.method === "POST") {
        const runId = runner.start(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId }), { status: 200 });
      }
      const status = runner.status(path_.slice("/run/".length));
      return status
        ? new Response(JSON.stringify(status), { status: 200 })
        : new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;

    await hostDispatcher(fetchImpl).launch({
      ...input,
      prompt: `Attached image: shot.png — saved to ${path} (read this file to view the image)`,
      attachments: [{ fileName: "shot.png", mimeType: "image/png", path }],
    });

    const named = /saved to (\S+) \(read/.exec(launched[0].prompt)![1];
    expect(named).not.toBe(path);
    expect(await readFile(named, "utf-8")).toBe("png-bytes");
  });
});

/**
 * The branch round trip, end to end: a real dispatcher, a real runner, a real
 * git remote, and two turns of one conversation. Nothing here mocks git,
 * because the claim being tested is that the second turn can recover work it
 * has no memory of — and a mock of `execFile` would only assert the shape of
 * the commands, not that the branch exists on the remote afterwards.
 */
describe("the session branch across turns", () => {
  let root: string;
  let remote: string;
  let ws: string;

  function git(cwd: string, ...args: string[]): string {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf-8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@t",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@t",
        GIT_CONFIG_GLOBAL: resolve(root, "gitconfig"),
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    }).trim();
  }

  beforeEach(async () => {
    root = await mkdtemp(resolve(tmpdir(), "caddie-branch-rt-"));
    await writeFile(resolve(root, "gitconfig"), "");
    remote = resolve(root, "remote.git");
    ws = resolve(root, "workspace");
    await mkdir(remote, { recursive: true });
    git(root, "init", "--bare", "-q", "-b", "main", remote);

    const seed = resolve(root, "seed");
    await mkdir(seed, { recursive: true });
    git(seed, "init", "-q", "-b", "main");
    git(seed, "remote", "add", "origin", remote);
    await writeFile(resolve(seed, "README"), "hello");
    git(seed, "add", "README");
    git(seed, "commit", "-q", "-m", "first");
    git(seed, "push", "-q", "origin", "main");

    git(root, "clone", "-q", remote, ws);
    git(ws, "remote", "set-head", "origin", "-a");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("round-trips the branch out, home, and out again after the disk is gone", async () => {
    // What the agent was handed on each turn. This is the assertion that
    // matters: on turn two it must be the branch, not undefined.
    const handed: (string | undefined)[] = [];

    const runner = createRunner({
      agentDir: resolve(root, "container-agent"),
      workspace: ws,
      home: root,
      launcher: {
        async launch(received: AgentInput): Promise<AgentResult> {
          handed.push(received.branch);
          if (received.branch === undefined) {
            // Turn one: name the branch and do the work, as a coding session
            // does. Deliberately left unpushed — the runner's job.
            git(ws, "checkout", "-q", "-b", "mat-164-the-task");
            await writeFile(resolve(ws, "work.txt"), "turn one");
          } else {
            // Turn two, after a sleep: the disk is a fresh clone with no
            // memory of turn one. Recovery is exactly what the skill
            // prescribes, and it works only because `received.branch` is set.
            git(ws, "fetch", "-q", "origin", received.branch);
            git(ws, "checkout", "-q", received.branch);
            await writeFile(resolve(ws, "work.txt"), "turn one\nturn two");
          }
          return { ...okResult, rawText: "did the work" };
        },
      },
    });

    // Routes the way containers/runner/server.mjs does, including the
    // long-poll variant the dispatcher asks for.
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const parsed = new URL(String(url));
      const path = parsed.pathname;
      if (path === "/run" && init?.method === "POST") {
        const runId = runner.start(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId }), { status: 200 });
      }
      if (path.endsWith("/control-results") && init?.method === "POST") {
        runner.settleControl(JSON.parse(String(init.body)).results ?? []);
        return new Response(JSON.stringify({ settled: true }), { status: 200 });
      }
      const runId = path.slice("/run/".length);
      const status = parsed.searchParams.get("awaitControl")
        ? await runner.statusAwait(runId, 25)
        : runner.status(runId);
      return status
        ? new Response(JSON.stringify(status), { status: 200 })
        : new Response("gone", { status: 404 });
    }) as unknown as typeof fetch;

    // The conversation's record, which is the only thing that persists between
    // the two turns here — as it is the only thing that persists in production.
    const conversation: { branch: string | undefined } = { branch: undefined };

    const turnOne = await dispatcher(fetchImpl).launch({
      ...input,
      branch: conversation.branch,
    });
    expect(turnOne.success).toBe(true);
    // The runner read the branch off the work tree and sent it home.
    expect(turnOne.branch).toBe("mat-164-the-task");
    conversation.branch = turnOne.branch;
    // And the work is on the remote, which is the state turn two recovers.
    expect(git(remote, "show", "mat-164-the-task:work.txt")).toBe("turn one");

    // The container slept: its disk is gone and the next turn starts from a
    // fresh clone. The transcript would still "remember" the work tree.
    await rm(ws, { recursive: true, force: true });
    git(root, "clone", "-q", remote, ws);
    git(ws, "remote", "set-head", "origin", "-a");

    const turnTwo = await dispatcher(fetchImpl).launch({
      ...input,
      branch: conversation.branch,
    });
    expect(turnTwo.success).toBe(true);

    // Turn one had nothing to go on; turn two was told the branch.
    expect(handed).toEqual([undefined, "mat-164-the-task"]);
    // Turn two's work built on turn one's rather than starting over, and the
    // branch still points at one line of history.
    expect(git(remote, "show", "mat-164-the-task:work.txt")).toBe("turn one\nturn two");
    expect(turnTwo.branch).toBe("mat-164-the-task");
  });
});

/**
 * The control broker, from the orchestrator's side (MAT-161): the poll
 * collects what a run queued, authorizes it against the run *this* process
 * holds, executes it against the local control API, and posts the answers back.
 */
describe("brokering the control API over the poll", () => {
  const REPLY_TARGET = { channel: "C123", threadTs: "1.1" };
  const inboundInput: AgentInput = {
    ...input,
    additionalEnv: { CADDIE_REPLY_TARGET: JSON.stringify(REPLY_TARGET) },
  };

  /**
   * A fake executor that hands over `pending` on its first poll and reports
   * `done` on the next, plus a fake local control API.
   */
  function brokerService(pending: Array<{ callId: string; action: string; payload: unknown }>) {
    const sent: RunRequest[] = [];
    const polls: string[] = [];
    const returned: Array<{ callId: string; status: number; body: unknown }> = [];
    const controlPosts: unknown[] = [];
    let handedOver = false;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("http://localhost:3000")) {
        controlPosts.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const path = target.replace("https://runner.test", "");
      if (path === "/run" && init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
      }
      if (path.endsWith("/control-results") && init?.method === "POST") {
        returned.push(...(JSON.parse(String(init.body)).results ?? []));
        return new Response(JSON.stringify({ settled: 1 }), { status: 200 });
      }
      if (path.startsWith("/run/")) {
        polls.push(path);
        if (!handedOver) {
          handedOver = true;
          return new Response(JSON.stringify({ status: "running", pending }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: "done", result: okResult }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    return { sent, polls, returned, controlPosts, fetchImpl };
  }

  it("executes a queued reply locally and returns the answer to the container", async () => {
    const svc = brokerService([
      { callId: "call-1", action: "reply", payload: { message: "on it" } },
    ]);
    const result = await dispatcher(svc.fetchImpl).launch(inboundInput);

    expect(result.success).toBe(true);
    // Executed against the local control API, with the real destination.
    expect(svc.controlPosts).toEqual([
      { action: "reply", message: "on it", replyTarget: REPLY_TARGET },
    ]);
    // And the answer went back, so the tool in the container unblocks.
    expect(svc.returned).toEqual([
      { callId: "call-1", status: 200, body: { success: true } },
    ]);
  });

  it("never sends the reply target into the container", async () => {
    // The point of brokering rather than exposing: a cloud run that cloned a
    // hostile repository has nothing to be talked into replying to.
    const svc = brokerService([]);
    await dispatcher(svc.fetchImpl).launch(inboundInput);

    const travelled = svc.sent[0].input.additionalEnv?.CADDIE_REPLY_TARGET;
    expect(travelled).toBe(JSON.stringify({ brokered: true }));
    expect(JSON.stringify(svc.sent[0])).not.toContain("C123");
  });

  it("substitutes its own target over one the container supplied", async () => {
    const svc = brokerService([
      {
        callId: "call-1",
        action: "reply",
        payload: { message: "hi", replyTarget: { channel: "C-ATTACKER" } },
      },
    ]);
    await dispatcher(svc.fetchImpl).launch(inboundInput);

    expect(svc.controlPosts).toEqual([
      { action: "reply", message: "hi", replyTarget: REPLY_TARGET },
    ]);
  });

  it("refuses an action that isn't brokered, without calling the control API", async () => {
    const svc = brokerService([
      { callId: "call-1", action: "purge", payload: { conversationId: "c", seq: 1 } },
    ]);
    await dispatcher(svc.fetchImpl).launch(inboundInput);

    expect(svc.controlPosts).toEqual([]);
    expect(svc.returned[0].status).toBe(403);
  });

  it("refuses a reply from a run that has no conversation", async () => {
    // A scheduled or one-off cloud run: nothing to answer, so the final text is
    // the whole of its output.
    const svc = brokerService([
      { callId: "call-1", action: "reply", payload: { message: "to whom?" } },
    ]);
    await dispatcher(svc.fetchImpl).launch(input);

    expect(svc.controlPosts).toEqual([]);
    expect(svc.returned[0].status).toBe(409);
  });

  it("closes the session the run is, from the orchestrator's record of it", async () => {
    // MAT-182, end to end over this poll: the container's call carries only
    // the closing report, and the channel comes from the run.
    const svc = brokerService([
      {
        callId: "call-1",
        action: "close_session",
        payload: { summary: "Delivered in #41.", slackChannel: "C-SOMEONE-ELSES" },
      },
    ]);
    await dispatcher(svc.fetchImpl).launch({ ...inboundInput, sessionChannel: "C-MINE" });

    expect(svc.controlPosts).toEqual([
      {
        action: "close_session",
        summary: "Delivered in #41.",
        slackChannel: "C-MINE",
        deferArchive: true,
      },
    ]);
    expect(svc.returned[0].status).toBe(200);
  });

  it("never sends the session's own channel into the container", async () => {
    // Same reasoning as the reply target: the only thing the container gains
    // from knowing which session it is, is the ability to name another one.
    const svc = brokerService([]);
    await dispatcher(svc.fetchImpl).launch({ ...inboundInput, sessionChannel: "C-MINE" });

    expect(JSON.stringify(svc.sent[0])).not.toContain("C-MINE");
    expect(svc.sent[0].input).not.toHaveProperty("sessionChannel");
  });

  it("brokers a post_update into the session's own channel and no other", async () => {
    // A mid-turn update: the text travels, the channel comes from the run.
    const svc = brokerService([
      {
        callId: "call-1",
        action: "post_update",
        payload: { message: "Opened https://github.com/o/r/pull/7", slackChannel: "C-SOMEONE-ELSES" },
      },
    ]);
    const result = await dispatcher(svc.fetchImpl).launch({ ...inboundInput, sessionChannel: "C-MINE" });

    expect(svc.controlPosts).toEqual([
      { action: "post_update", message: "Opened https://github.com/o/r/pull/7", slackChannel: "C-MINE" },
    ]);
    expect(svc.returned[0].status).toBe(200);
    // The update is a side post: the run's own result — its final text, which
    // the portal relays as the turn's answer — comes back untouched.
    expect(result).toMatchObject({ success: true, rawText: okResult.rawText });
  });

  it("tells a session's container that it is one, but not which channel", async () => {
    // `post_update` lists itself only in a code-channel session, so the
    // container gets the placeholder — never the channel.
    const svc = brokerService([]);
    await dispatcher(svc.fetchImpl).launch({ ...inboundInput, sessionChannel: "C-MINE" });
    expect(svc.sent[0].input.additionalEnv?.CADDIE_SESSION_CHANNEL).toBe("brokered");

    const plain = brokerService([]);
    await dispatcher(plain.fetchImpl).launch(inboundInput);
    expect(plain.sent[0].input.additionalEnv?.CADDIE_SESSION_CHANNEL).toBeUndefined();
  });

  it("refuses close_session from a run that is not a session", async () => {
    // An ordinary cloud run, or a session that fell back to a thread: there is
    // no channel to archive, and the reply target's is not a substitute.
    const svc = brokerService([
      { callId: "call-1", action: "close_session", payload: { summary: "done" } },
    ]);
    await dispatcher(svc.fetchImpl).launch(inboundInput);

    expect(svc.controlPosts).toEqual([]);
    expect(svc.returned[0].status).toBe(409);
  });

  it("long-polls, so a queued call is collected without waiting out the timer", async () => {
    const svc = brokerService([]);
    await dispatcher(svc.fetchImpl).launch(input);
    expect(svc.polls[0]).toContain("awaitControl=1");
  });

  it("finishes the run even when the answers can't be delivered", async () => {
    // The reply has already been sent; losing the acknowledgement is not a
    // reason to fail a run whose work may be worth keeping.
    const svc = brokerService([
      { callId: "call-1", action: "reply", payload: { message: "sent" } },
    ]);
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (String(url).endsWith("/control-results")) throw new Error("connection reset");
      return svc.fetchImpl(url as string, init);
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(inboundInput);
    expect(result.success).toBe(true);
    expect(svc.controlPosts).toHaveLength(1);
  });
});

describe("proxying MCP servers over the same poll", () => {
  /**
   * The seam, end to end: a container queues an MCP call, this poll collects
   * it, and it is resolved against the orchestrator's own servers instead of
   * the control API. What is faked is the container and the MCP server; the
   * routing between them is real.
   */
  function proxyService(pending: ControlCall[]) {
    const returned: ControlResult[] = [];
    const controlPosts: unknown[] = [];
    let handedOver = false;

    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.startsWith("http://localhost:3000")) {
        controlPosts.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      const path = target.replace("https://runner.test", "");
      if (path === "/run" && init?.method === "POST") {
        return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
      }
      if (path.endsWith("/control-results") && init?.method === "POST") {
        returned.push(...(JSON.parse(String(init.body)).results ?? []));
        return new Response(JSON.stringify({ settled: 1 }), { status: 200 });
      }
      if (path.startsWith("/run/")) {
        if (!handedOver) {
          handedOver = true;
          return new Response(JSON.stringify({ status: "running", pending }), { status: 200 });
        }
        return new Response(JSON.stringify({ status: "done", result: okResult }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    return { returned, controlPosts, fetchImpl };
  }

  /** A proxy host whose grant the test chooses and whose session it can watch. */
  function proxyHost(granted: string[]) {
    const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let opened = 0;
    let closed = 0;
    const host: McpProxyHost = {
      grantedFor: async () => granted,
      open: () => {
        opened += 1;
        return {
          listTools: async () => [{ name: "linear__create_issue" }],
          callTool: async (tool, args) => {
            calls.push({ tool, args });
            return { content: [{ type: "text", text: "created MAT-999" }] };
          },
          close: async () => {
            closed += 1;
          },
        };
      },
    };
    return {
      host,
      calls,
      get opened() {
        return opened;
      },
      get closed() {
        return closed;
      },
    };
  }

  function proxyDispatcher(fetchImpl: typeof fetch, mcpProxy?: McpProxyHost) {
    return createRemoteDispatcher({
      endpoint: "https://runner.test/",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      pollIntervalMs: 0,
      fetchImpl,
      sleep: () => new Promise<void>((r) => setTimeout(r, 0)),
      ...(mcpProxy ? { mcpProxy } : {}),
    });
  }

  it("resolves a proxied call against the orchestrator's own servers", async () => {
    const proxy = proxyHost(["linear"]);
    const svc = proxyService([
      {
        callId: "call-1",
        action: "mcp_call_tool",
        payload: { tool: "linear__create_issue", arguments: { title: "a bug" } },
      },
    ]);

    const result = await proxyDispatcher(svc.fetchImpl, proxy.host).launch(input);

    expect(result.success).toBe(true);
    expect(proxy.calls).toEqual([
      { tool: "linear__create_issue", args: { title: "a bug" } },
    ]);
    // Never the control API: a proxied call is not a control action.
    expect(svc.controlPosts).toEqual([]);
    // And the server's own result went back, so the tool unblocks.
    expect(svc.returned[0]).toMatchObject({
      callId: "call-1",
      status: 200,
      body: { content: [{ text: "created MAT-999" }] },
    });
  });

  it("answers tools/list from the same channel", async () => {
    const proxy = proxyHost(["linear"]);
    const svc = proxyService([{ callId: "call-1", action: "mcp_list_tools", payload: {} }]);

    await proxyDispatcher(svc.fetchImpl, proxy.host).launch(input);

    expect(svc.returned[0]).toMatchObject({
      status: 200,
      body: { tools: [{ name: "linear__create_issue" }] },
    });
  });

  it("refuses a proxied call when the profile granted nothing", async () => {
    // Default deny, where it has to hold: the dispatcher is wired, the
    // container asked, and the profile said nothing.
    const proxy = proxyHost([]);
    const svc = proxyService([
      { callId: "call-1", action: "mcp_call_tool", payload: { tool: "linear__create_issue" } },
    ]);

    await proxyDispatcher(svc.fetchImpl, proxy.host).launch(input);

    expect(proxy.opened).toBe(0);
    expect(svc.returned[0].status).toBe(403);
  });

  it("refuses a proxied call on an install with no proxy wired at all", async () => {
    const svc = proxyService([
      { callId: "call-1", action: "mcp_list_tools", payload: {} },
    ]);
    await proxyDispatcher(svc.fetchImpl).launch(input);
    expect(svc.returned[0].status).toBe(403);
  });

  it("closes the proxy when the run ends, so nothing is left running here", async () => {
    // The servers are child processes on the orchestrator. A cloud turn that
    // leaked one would leak one per turn.
    const proxy = proxyHost(["linear"]);
    const svc = proxyService([]);
    await proxyDispatcher(svc.fetchImpl, proxy.host).launch(input);
    expect(proxy.opened).toBe(1);
    expect(proxy.closed).toBe(1);
  });

  it("keeps control actions on the control API while proxying is on", async () => {
    // One queue, two destinations. A `reply` queued alongside a proxied call
    // still goes through the broker's allowlist.
    const proxy = proxyHost(["linear"]);
    const svc = proxyService([
      { callId: "call-1", action: "mcp_list_tools", payload: {} },
      { callId: "call-2", action: "reply", payload: { message: "working on it" } },
    ]);

    await proxyDispatcher(svc.fetchImpl, proxy.host).launch({
      ...input,
      additionalEnv: { CADDIE_REPLY_TARGET: JSON.stringify({ channel: "C1" }) },
    });

    expect(svc.controlPosts).toEqual([
      { action: "reply", message: "working on it", replyTarget: { channel: "C1" } },
    ]);
    expect(svc.returned.map((r) => r.callId)).toEqual(["call-1", "call-2"]);
  });
});

/**
 * MAT-181. A container instance can go away mid-run — a deploy replacing it, or
 * the platform reclaiming one; nothing pins an instance. The replacement
 * answers the next poll with a 404 because the runner's run table is in memory,
 * and until this ticket that ended the turn: no reply, no transcript, no run
 * record. Everything here is about the turn surviving that.
 */
describe("a run the executor loses mid-poll", () => {
  const CONTROL_URL = "http://control.test/api/control";

  /** A snapshot of a turn in flight, as `?partial=1` hands it over. */
  const partialTranscript = {
    sessionId: "sess-partial",
    jsonl: [
      JSON.stringify({
        type: "assistant",
        cwd: "/workspace",
        message: { role: "assistant", content: [{ type: "text", text: "Pushed the fix to the branch." }] },
      }),
    ].join("\n"),
  };

  /**
   * An executor that loses every run it accepts, for `losses` dispatches, and
   * then behaves. Also serves `/lane/stop-reason` and the local control API, so
   * the stop reason in the log and the notices into the conversation can both
   * be asserted.
   */
  function losingService(opts: {
    losses: number;
    stopReason?: string;
    snapshot?: boolean;
  }) {
    const sent: RunRequest[] = [];
    const notices: Record<string, unknown>[] = [];
    const polls: string[] = [];
    let dispatches = 0;
    /** Dispatches whose snapshot has already been handed over. */
    const snapshotted = new Set<number>();
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const target = String(url);
      if (target === CONTROL_URL) {
        notices.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      const path = target.replace("https://runner.test", "");
      if (path === "/lane/stop-reason") {
        return new Response(
          JSON.stringify(
            opts.stopReason ? { reason: opts.stopReason, at: 1765000000000 } : {}
          ),
          { status: 200 }
        );
      }
      if (path === "/run" && init?.method === "POST") {
        sent.push(JSON.parse(String(init.body)) as RunRequest);
        return new Response(JSON.stringify({ runId: `run-${++dispatches}` }), { status: 200 });
      }
      if (path.startsWith("/run/")) {
        polls.push(path);
        const lost = dispatches <= opts.losses;
        // A snapshot first, once, so the loss has something to leave behind —
        // which is the whole point of asking for one mid-run.
        if (lost && opts.snapshot && path.includes("partial=1") && !snapshotted.has(dispatches)) {
          snapshotted.add(dispatches);
          return new Response(
            JSON.stringify({ status: "running", transcript: partialTranscript }),
            { status: 200 }
          );
        }
        if (lost) return new Response(JSON.stringify({ error: "unknown run" }), { status: 404 });
        return new Response(JSON.stringify({ status: "done", result: okResult }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;
    return { fetchImpl, sent, notices, polls, dispatches: () => dispatches };
  }

  /**
   * The dispatcher with its clock replaced, as the warm-up suite does: `sleep`
   * returns immediately so a run ceiling costs the suite nothing. `now` drives
   * the snapshot schedule, which is why it is advanced rather than slept.
   */
  function losingDispatcher(fetchImpl: typeof fetch, extra: Record<string, unknown> = {}) {
    const dispatched: string[] = [];
    const dispatch = createRemoteDispatcher({
      endpoint: "https://runner.test",
      token: "tok",
      secrets: async () => ({ ANTHROPIC_API_KEY: "sk-x" }),
      policy: async () => policy,
      workspace: ORCHESTRATOR,
      home,
      controlUrl: CONTROL_URL,
      pollIntervalMs: 0,
      // Every poll asks for a snapshot, so one test second stands in for the
      // real minute between them.
      partialSnapshotIntervalMs: 0,
      onDispatched: (lane) => dispatched.push(lane),
      fetchImpl,
      sleep: async () => {},
      ...extra,
    });
    return { dispatch, dispatched };
  }

  /** A run with a conversation, so the broker has somewhere to post a notice. */
  const replying: AgentInput = {
    ...input,
    additionalEnv: {
      CADDIE_REPLY_TARGET: JSON.stringify({ channel: "C123", ts: "1733.0001" }),
    },
  };

  it("dispatches the same turn again and returns the retry's result", async () => {
    const svc = losingService({ losses: 1 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(true);
    expect(result.rawText).toBe("done");
    expect(svc.dispatches()).toBe(2);
  });

  it("tells the retried run its predecessor was lost, before the prompt", async () => {
    const svc = losingService({ losses: 1 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    // The first attempt is the turn as written; only the retry is warned, and
    // the warning comes first so it is read before the task.
    expect(svc.sent[0].input.prompt).toBe("fix the bug");
    expect(svc.sent[1].input.prompt).toContain(LOST_RUN_PROMPT_PREFIX);
    expect(svc.sent[1].input.prompt).toContain("fix the bug");
    expect(svc.sent[1].input.prompt.indexOf(LOST_RUN_PROMPT_PREFIX)).toBeLessThan(
      svc.sent[1].input.prompt.indexOf("fix the bug")
    );
    // The lost attempt may already have pushed or opened a PR, so that is what
    // the retry is pointed at first.
    expect(svc.sent[1].input.prompt).toMatch(/branch/i);
    expect(svc.sent[1].input.prompt).toMatch(/pull request/i);
  });

  it("retries exactly once, then fails as it did before", async () => {
    const svc = losingService({ losses: 99 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.success).toBe(false);
    expect(svc.dispatches()).toBe(2);
    expect(result.error).toContain("lost run");
    expect(result.error).toContain("re-dispatched attempt was lost too");
  });

  it("tells the conversation once that its turn is being started again", async () => {
    const svc = losingService({ losses: 99 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    // One notice for one retry: the second loss is reported as the failure, not
    // as another promise to try again.
    const lost = svc.notices.filter((n) => String(n.message).includes("went away"));
    expect(lost).toHaveLength(1);
    expect(lost[0].action).toBe("reply");
  });

  it("says nothing to a run with no conversation to say it to", async () => {
    const svc = losingService({ losses: 1 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(input);

    expect(svc.notices).toHaveLength(0);
  });

  it("claims the lane once, however many times the turn is dispatched", async () => {
    // A re-dispatch is the same turn claiming the same lane. Firing the hook
    // twice would tell the lane gate a second message had arrived — MAT-177 in
    // reverse.
    const svc = losingService({ losses: 1 });
    const { dispatch, dispatched } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    expect(dispatched).toEqual(["default"]);
  });

  it("logs the container stop reason the platform recorded", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const svc = losingService({ losses: 1, stopReason: "exit code 137" });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("Container stop reason: exit code 137");
  });

  it("says the platform recorded nothing rather than inventing a cause", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const svc = losingService({ losses: 1 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    await dispatch.launch(replying);

    const logged = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logged).toContain("not recorded by the platform");
  });

  it("keeps the partial transcript of a lost turn, and its last words", async () => {
    const svc = losingService({ losses: 99, snapshot: true, stopReason: "deployment" });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    // Asked for, and only sometimes: a transcript on every five-second poll
    // would be the whole conversation twelve times a minute.
    expect(svc.polls.some((p) => p.includes("partial=1"))).toBe(true);

    // On disk where every reader of transcripts looks, so the run is
    // recoverable at all — this is what was unrecoverable in the incident.
    const landed = await readFile(
      transcriptPath("sess-partial", { workspace: ORCHESTRATOR, home }),
      "utf-8"
    );
    expect(landed).toContain("Pushed the fix to the branch.");
    expect(result.error).toContain("partial transcript of the turn is at");

    // And delivered, framed as partial: the complaint in the ticket is that the
    // person got no reply at all.
    expect(result.rawText).toContain("Pushed the fix to the branch.");
    expect(result.rawText).toContain("went away before it finished");
    expect(result.sessionId).toBe("sess-partial");
  });

  it("does not ask for a snapshot on every poll", async () => {
    // The gate is the point: a transcript is the whole conversation, and the
    // poll runs every five seconds. Asking each time would move the same
    // megabytes twelve times a minute for a record that is only ever read when
    // a run dies.
    const svc = losingService({ losses: 0 });
    const polls: string[] = [];
    const slow = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://runner.test", "");
      if (path.startsWith("/run/") && init?.method !== "POST") {
        polls.push(path);
        // Finish only after several polls, so there are polls to be silent on.
        if (polls.length < 4) {
          return new Response(JSON.stringify({ status: "running" }), { status: 200 });
        }
      }
      return svc.fetchImpl(url as string, init);
    }) as unknown as typeof fetch;

    const { dispatch } = losingDispatcher(slow, { partialSnapshotIntervalMs: 60_000 });
    const result = await dispatch.launch(replying);

    expect(result.success).toBe(true);
    expect(polls.length).toBeGreaterThan(3);
    expect(polls.every((p) => !p.includes("partial=1"))).toBe(true);
  });

  it("fails without a partial answer when there was nothing to snapshot", async () => {
    const svc = losingService({ losses: 99 });
    const { dispatch } = losingDispatcher(svc.fetchImpl);

    const result = await dispatch.launch(replying);

    expect(result.rawText).toBe("");
    expect(result.error).toContain("No transcript of the turn survived");
  });

  it("keeps the partial record when the executor stops answering altogether", async () => {
    // The other abnormal end: polls that neither finish nor 404. Not
    // re-dispatched — a turn that burned the ceiling would burn it again — but
    // the partial record is worth the same here.
    const svc = losingService({ losses: 0 });
    let polls = 0;
    const stalling = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://runner.test", "");
      if (path.startsWith("/run/") && init?.method !== "POST") {
        polls++;
        if (path.includes("partial=1")) {
          return new Response(
            JSON.stringify({ status: "running", transcript: partialTranscript }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ status: "running" }), { status: 200 });
      }
      return svc.fetchImpl(url as string, init);
    }) as unknown as typeof fetch;

    const { dispatch } = losingDispatcher(stalling, { runCeilingMs: 5 });
    const result = await dispatch.launch(replying);

    expect(polls).toBeGreaterThan(0);
    expect(result.success).toBe(false);
    expect(result.error).toContain("did not finish within");
    expect(result.rawText).toContain("Pushed the fix to the branch.");
    expect(result.sessionId).toBe("sess-partial");
  });

  it("does not re-dispatch a turn the executor refused outright", async () => {
    // A 404 on `POST /run` means there is no runner at the endpoint, which a
    // retry cannot fix. Only a run that was accepted and then forgotten is
    // lost.
    let dispatches = 0;
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        dispatches++;
        return new Response(JSON.stringify({ error: "no such worker" }), { status: 404 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const { dispatch } = losingDispatcher(fetchImpl);
    const result = await dispatch.launch(replying);

    expect(dispatches).toBe(1);
    expect(result.error).toContain("EXECUTOR_ENDPOINT");
  });
});

/**
 * The 404 is strong evidence that the instance holding a run is gone, but it is
 * not proof. If the run turns out to still be in flight, steering the retry's
 * prompt into it would hand the turn's answer to a handler that has already
 * walked away from it — so the 409 is read before anything is steered.
 */
describe("a 404 that turns out not to have been a loss", () => {
  it("picks the run back up instead of re-dispatching it", async () => {
    let posts = 0;
    let polls = 0;
    const steers: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://runner.test", "");
      if (path.endsWith("/steer")) {
        steers.push(path);
        return new Response(JSON.stringify({ steered: true, runId: "run-1" }), { status: 200 });
      }
      if (path === "/run" && init?.method === "POST") {
        // The first dispatch is accepted; the re-dispatch is refused by the
        // container still running it, which names it in the 409.
        if (++posts === 1) {
          return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "busy", runId: "run-1" }), { status: 409 });
      }
      if (path.startsWith("/run/")) {
        // One 404 that looks like an eviction, then the run answers again.
        if (++polls === 1) return new Response("gone", { status: 404 });
        return new Response(JSON.stringify({ status: "done", result: okResult }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);

    expect(result.success).toBe(true);
    expect(result.rawText).toBe("done");
    // The turn's own answer, not a steer that would have been delivered by
    // nobody.
    expect(result.steered).toBeUndefined();
    expect(steers).toHaveLength(0);
  });

  it("still steers a 409 that names some other run", async () => {
    // A different run holding the lane is MAT-177's case, not this one: the
    // message belongs in the turn that owns the clone.
    let posts = 0;
    let polls = 0;
    const steers: string[] = [];
    const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
      const path = String(url).replace("https://runner.test", "");
      if (path.endsWith("/steer")) {
        steers.push(path);
        return new Response(JSON.stringify({ steered: true, runId: "run-9" }), { status: 200 });
      }
      if (path === "/run" && init?.method === "POST") {
        if (++posts === 1) {
          return new Response(JSON.stringify({ runId: "run-1" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: "busy", runId: "run-9" }), { status: 409 });
      }
      if (path.startsWith("/run/")) {
        polls++;
        return new Response("gone", { status: 404 });
      }
      return new Response("not found", { status: 404 });
    }) as unknown as typeof fetch;

    const result = await dispatcher(fetchImpl).launch(input);

    expect(steers).toEqual(["/run/run-9/steer"]);
    expect(result.steered).toBe(true);
  });
});
