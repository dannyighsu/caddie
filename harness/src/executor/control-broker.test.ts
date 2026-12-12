import { describe, it, expect, vi } from "vitest";
import {
  authorizeControlCall,
  createControlBroker,
  executeControlCall,
  isBrokeredAction,
  BROKERED_ACTIONS,
} from "./control-broker.js";
import type { ControlCall } from "./protocol.js";

const call = (action: string, payload: Record<string, unknown> = {}): ControlCall => ({
  callId: "c1",
  action,
  payload,
});

describe("the queue inside the container", () => {
  it("hands a submitted call to the next drain, and answers the caller", async () => {
    const broker = createControlBroker();
    const pending = broker.submit("reply", { message: "hi" });

    const drained = broker.drain();
    expect(drained).toHaveLength(1);
    expect(drained[0].action).toBe("reply");
    expect(drained[0].payload).toEqual({ message: "hi" });

    broker.settle([{ callId: drained[0].callId, status: 200, body: { success: true } }]);
    await expect(pending).resolves.toEqual({
      callId: drained[0].callId,
      status: 200,
      body: { success: true },
    });
  });

  it("drains once — a second poll doesn't collect the same call twice", async () => {
    const broker = createControlBroker();
    void broker.submit("reply", { message: "hi" });
    expect(broker.drain()).toHaveLength(1);
    expect(broker.drain()).toHaveLength(0);
  });

  it("keeps two calls in the order they were made", async () => {
    // Two replies in one turn are two messages in a thread, and a thread has
    // an order.
    const broker = createControlBroker();
    void broker.submit("reply", { message: "first" });
    void broker.submit("reply", { message: "second" });
    expect(broker.drain().map((c) => c.payload.message)).toEqual(["first", "second"]);
  });

  it("waitForWork resolves as soon as a call arrives", async () => {
    const broker = createControlBroker();
    let woke = false;
    const waiting = broker.waitForWork(60_000).then(() => {
      woke = true;
    });
    expect(woke).toBe(false);
    void broker.submit("reply", { message: "hi" });
    await waiting;
    expect(woke).toBe(true);
  });

  it("waitForWork returns immediately when something is already queued", async () => {
    const broker = createControlBroker();
    void broker.submit("reply", {});
    // A 60s hold would be the bug: the poll must not park on work it has.
    await expect(broker.waitForWork(60_000)).resolves.toBeUndefined();
  });

  it("waitForWork gives up after the hold", async () => {
    vi.useFakeTimers();
    try {
      const broker = createControlBroker();
      const waiting = broker.waitForWork(25_000);
      vi.advanceTimersByTime(25_000);
      await expect(waiting).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails outstanding calls when the run ends, rather than hanging", async () => {
    // The run that would have authorized the call is gone, so no poll will
    // ever collect it. A tool blocked until the container sleeps is the worst
    // of the available outcomes.
    const broker = createControlBroker();
    const queued = broker.submit("reply", { message: "never collected" });
    const collected = broker.submit("reply", { message: "collected, never answered" });
    broker.drain();

    broker.abortAll("the run ended first");

    for (const pending of [queued, collected]) {
      const result = await pending;
      expect(result.status).toBe(503);
      expect((result.body as { error: string }).error).toContain("the run ended first");
    }
  });

  it("ignores a result for a call it doesn't know", () => {
    const broker = createControlBroker();
    expect(() => broker.settle([{ callId: "nope", status: 200, body: {} }])).not.toThrow();
  });
});

describe("authorization, which is the whole security model", () => {
  const scope = { replyTarget: { channel: "C123", thread: "1.1" } };

  it("allows only the brokered actions", () => {
    expect(BROKERED_ACTIONS).toEqual([
      "reply",
      "react",
      "email_team",
      "close_session",
      "post_update",
      "request_orchestrator_check",
    ]);
    for (const action of BROKERED_ACTIONS) expect(isBrokeredAction(action)).toBe(true);
  });

  it("refuses the actions that are not brokered", () => {
    // Content deletion and arbitrary agent execution from inside a container
    // that may be running someone else's repository. Placement should have
    // stopped the capability mounting at all; this is the second, independent
    // check, because the cost of the first one being wrong once is total.
    for (const action of ["purge", "schedule", "run", "trigger", "introspect", "notify"]) {
      const authorized = authorizeControlCall(call(action, {}), scope);
      expect("refused" in authorized, `${action} must not be brokered`).toBe(true);
      if ("refused" in authorized) expect(authorized.refused.status).toBe(403);
    }
  });

  it("supplies the reply target itself, discarding the container's", () => {
    const authorized = authorizeControlCall(
      call("reply", { message: "hello", replyTarget: { channel: "C-ATTACKER" } }),
      scope
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request.replyTarget).toEqual(scope.replyTarget);
    expect(authorized.request).toEqual({
      action: "reply",
      message: "hello",
      replyTarget: scope.replyTarget,
    });
  });

  it("supplies the reply target for a react too, and carries only the emoji", () => {
    const authorized = authorizeControlCall(
      call("react", { emoji: "eyes", replyTarget: { channel: "C-ATTACKER" }, message: "sneaky" }),
      scope
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "react",
      emoji: "eyes",
      replyTarget: scope.replyTarget,
    });
  });

  it("refuses a react when the run has no conversation", () => {
    const authorized = authorizeControlCall(call("react", { emoji: "eyes" }), {});
    expect("refused" in authorized).toBe(true);
    if ("refused" in authorized) expect(authorized.refused.status).toBe(409);
  });

  it("supplies the session a close_session closes, discarding the container's", () => {
    // The property MAT-182 turns on: a session can end itself and nothing
    // else. The channel is the orchestrator's, from the run's own record, and
    // a channel in the payload is not even a field this action carries.
    const authorized = authorizeControlCall(
      call("close_session", {
        summary: "Delivered in #41.",
        slackChannel: "C-SOMEONE-ELSES",
        channel: "C-SOMEONE-ELSES",
      }),
      { ...scope, sessionChannel: "C-MINE" }
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "close_session",
      summary: "Delivered in #41.",
      slackChannel: "C-MINE",
      // Posted now, archived once this turn's answer has been delivered into
      // the channel — otherwise the session loses the message that closed it.
      deferArchive: true,
    });
  });

  it("forwards close_session's force, still on the run's own channel", () => {
    // `force` is how a persistent (`[PERSISTENT]`) session is closed when a
    // person asks. It must reach the portal, and must not carry a channel.
    const authorized = authorizeControlCall(
      call("close_session", { summary: "Closing as asked.", force: true, slackChannel: "C-OTHER" }),
      { ...scope, sessionChannel: "C-MINE" }
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "close_session",
      summary: "Closing as asked.",
      force: true,
      slackChannel: "C-MINE",
      deferArchive: true,
    });
  });

  it("refuses close_session when the run is not a session with a channel", () => {
    // A thread-fallback session has nothing to archive, and an ordinary cloud
    // run is not a session at all. Refused with a reason rather than archiving
    // a guess — and in particular never falling back to the reply target's
    // channel, which for a thread session is somebody else's channel.
    const authorized = authorizeControlCall(call("close_session", { summary: "done" }), scope);
    expect("refused" in authorized).toBe(true);
    if (!("refused" in authorized)) return;
    expect(authorized.refused.status).toBe(409);
    expect((authorized.refused.body as { error: string }).error).toContain("nothing for it to close");
  });

  it("posts a post_update into the session's own channel, discarding the container's", () => {
    // The update lands in the channel the run's session is, from the run's own
    // record, and nowhere else — not a channel the container names, and not
    // the reply target's.
    const authorized = authorizeControlCall(
      call("post_update", {
        message: "Blocked: the repo needs a token I don't have.",
        slackChannel: "C-SOMEONE-ELSES",
        channel: "C-SOMEONE-ELSES",
        replyTarget: { channel: "slack", slack: { channel: "C-SOMEONE-ELSES" } },
      }),
      { ...scope, sessionChannel: "C-MINE" }
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "post_update",
      message: "Blocked: the repo needs a token I don't have.",
      slackChannel: "C-MINE",
    });
  });

  it("refuses post_update when the run is not a session with a channel", () => {
    const authorized = authorizeControlCall(call("post_update", { message: "hi" }), scope);
    expect("refused" in authorized).toBe(true);
    if (!("refused" in authorized)) return;
    expect(authorized.refused.status).toBe(409);
    expect((authorized.refused.body as { error: string }).error).toContain("final message");
  });

  it("refuses a reply when the run has no conversation", () => {
    const authorized = authorizeControlCall(call("reply", { message: "hi" }), {});
    expect("refused" in authorized).toBe(true);
    if ("refused" in authorized) expect(authorized.refused.status).toBe(409);
  });

  it("drops fields the action has no business carrying", () => {
    const authorized = authorizeControlCall(
      call("email_team", {
        to: ["danny"],
        subject: "s",
        message: "m",
        // Not in the allowlist: a field the control API may honour for some
        // other action must not ride along on this one.
        action: "purge",
        conversationId: "stolen",
        seq: 3,
      }),
      scope
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "email_team",
      to: ["danny"],
      subject: "s",
      message: "m",
    });
  });

  it("keeps replyAll on a reply, because a thread's recipients are the thread's", () => {
    const authorized = authorizeControlCall(
      call("reply", { message: "hi", replyAll: false }),
      scope
    );
    if (!("request" in authorized)) throw new Error("should be allowed");
    expect(authorized.request.replyAll).toBe(false);
  });

  it("keeps blocks on a reply, so a cloud run can post a form in-thread", () => {
    // Block Kit is content for a destination the orchestrator already chose, so
    // forwarding it grants no reach the plain-text reply didn't have. Without it
    // here the field would be silently dropped on every ephemeral run.
    const blocks = [{ type: "input", block_id: "dest" }];
    const authorized = authorizeControlCall(call("reply", { message: "hi", blocks }), scope);
    if (!("request" in authorized)) throw new Error("should be allowed");
    expect(authorized.request.blocks).toEqual(blocks);
  });
});

describe("executing a call against the local control API", () => {
  const scope = { replyTarget: { channel: "C123" } };
  const config = (fetchImpl: typeof fetch) => ({
    controlUrl: "http://localhost:3000/api/control",
    fetchImpl,
  });

  it("posts the authorized request and returns the body verbatim", async () => {
    const seen: { url: string; body: unknown }[] = [];
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      // email_team's own shape: the tool reads these, not a success flag.
      return new Response(JSON.stringify({ sent: ["danny"], missing: [], failed: [] }), {
        status: 200,
      });
    }) as unknown as typeof fetch;

    const result = await executeControlCall(
      call("email_team", { to: ["danny"], subject: "s", message: "m" }),
      scope,
      config(fetchImpl)
    );

    expect(seen[0].url).toBe("http://localhost:3000/api/control");
    expect(seen[0].body).toEqual({
      action: "email_team",
      to: ["danny"],
      subject: "s",
      message: "m",
    });
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ sent: ["danny"], missing: [], failed: [] });
  });

  it("never posts a refused call", async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const result = await executeControlCall(call("purge", {}), scope, config(fetchImpl));
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(result.status).toBe(403);
  });

  it("turns an unreachable control API into a failed result, not a throw", async () => {
    // The run's work may still be worth keeping; a reply that couldn't be sent
    // is the tool's error to report, not the run's reason to die.
    const fetchImpl = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const result = await executeControlCall(
      call("reply", { message: "hi" }),
      scope,
      config(fetchImpl)
    );
    expect(result.status).toBe(502);
    expect((result.body as { error: string }).error).toContain("ECONNREFUSED");
  });

  it("passes a non-JSON answer back as an error rather than crashing", async () => {
    const fetchImpl = (async () =>
      new Response("<html>502 Bad Gateway</html>", { status: 502 })) as unknown as typeof fetch;
    const result = await executeControlCall(
      call("reply", { message: "hi" }),
      scope,
      config(fetchImpl)
    );
    expect(result.status).toBe(502);
    expect((result.body as { error: string }).error).toContain("non-JSON");
  });
});

describe("request_orchestrator_check: the container asks, the orchestrator decides where the answer goes", () => {
  const checkConfig = {
    "deploy-verify": {
      repos: ["dannyighsu/caddie", "MatildaAI/matilda"],
      resourceNamePatterns: ["*-preview-test"],
    },
    "headed-browser": {},
    "ops-task": { repos: ["dannyighsu/caddie"] },
  };
  const scope = {
    replyTarget: { channel: "C123", thread: "1.1" },
    sessionChannel: "C-MINE",
    checkConfig,
  };
  const deploy = {
    kind: "deploy-verify",
    repo: "dannyighsu/caddie",
    branch: "mat-179-preview-urls",
    check: "Deploy the Worker and load a preview URL.",
    passCriteria: "The preview URL answers 200 behind the guard.",
    failCriteria: "Anything else.",
    resources: ["pr-100-preview-test"],
  };

  const refusedWith = (payload: Record<string, unknown>, s: typeof scope | object = scope) => {
    const authorized = authorizeControlCall(call("request_orchestrator_check", payload), s);
    expect("refused" in authorized, JSON.stringify(payload)).toBe(true);
    if (!("refused" in authorized)) throw new Error("not refused");
    return {
      status: authorized.refused.status,
      error: (authorized.refused.body as { error: string }).error,
    };
  };

  it("supplies the session the result goes to, discarding the container's", () => {
    const authorized = authorizeControlCall(
      call("request_orchestrator_check", {
        ...deploy,
        slackChannel: "C-SOMEONE-ELSES",
        externalId: "slack:C-SOMEONE-ELSES",
        replyTarget: { channel: "C-ATTACKER" },
      }),
      scope
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "request_orchestrator_check",
      ...deploy,
      slackChannel: "C-MINE",
    });
  });

  it("refuses an unknown kind, with the kinds it does do", () => {
    const { status, error } = refusedWith({ ...deploy, kind: "deploy-and-keep-running" });
    expect(status).toBe(400);
    expect(error).toContain("Unknown check kind");
    expect(error).toContain("headed-browser, deploy-verify, ops-task");
  });

  const opsTask = {
    kind: "ops-task",
    repo: "dannyighsu/caddie",
    branch: "pr-shots-bucket",
    pr: "113",
    check: "Create R2 bucket caddie-pr-shots, set PR_SHOTS_PUBLIC_URL, deploy caddie-runner.",
    passCriteria: "The bucket exists and the deployed Worker reads the secret.",
    failCriteria: "Any command errors.",
    why: "PR #113 needs the bucket and the container has no Cloudflare credentials.",
    command: "wrangler r2 bucket create caddie-pr-shots",
    resources: ["caddie-pr-shots", "caddie-runner"],
  };

  it("forwards an ops-task in canonical form, to the session's own channel", () => {
    const authorized = authorizeControlCall(
      call("request_orchestrator_check", { ...opsTask, slackChannel: "C-ELSEWHERE", extra: "x" }),
      scope
    );
    expect("request" in authorized).toBe(true);
    if (!("request" in authorized)) return;
    expect(authorized.request).toEqual({
      action: "request_orchestrator_check",
      ...opsTask,
      slackChannel: "C-MINE",
    });
  });

  it("refuses an ops-task with no reason, or on a repo off its allowlist", () => {
    const { why: _why, ...noWhy } = opsTask;
    expect(refusedWith(noWhy).error).toContain('"why"');
    const { status, error } = refusedWith({ ...opsTask, repo: "someone/else" });
    expect(status).toBe(403);
    expect(error).toContain("not on the ops-task allowlist");
  });

  it("refuses a deploy-verify on a repo that is not allowlisted", () => {
    const { status, error } = refusedWith({ ...deploy, repo: "someone/else" });
    expect(status).toBe(403);
    expect(error).toContain("not on the deploy-verify allowlist");
  });

  it("refuses a deploy-verify that would create a non-preview resource", () => {
    for (const name of ["caddie-artifacts", "prod-preview-test", "x.example.com/y-preview-test"]) {
      const { status, error } = refusedWith({ ...deploy, resources: ["ok-preview-test", name] });
      expect(status, name).toBe(403);
      expect(error).toContain(name);
    }
  });

  it("refuses a run that is not a coding session: the result would have nowhere to go", () => {
    const { status, error } = refusedWith(deploy, { replyTarget: scope.replyTarget, checkConfig });
    expect(status).toBe(409);
    expect(error).toContain("nowhere to arrive");
  });

  it("reads the shipped rules when none are injected", () => {
    // What the orchestrator does in production: harness/orchestrator-checks.json.
    const authorized = authorizeControlCall(call("request_orchestrator_check", deploy), {
      sessionChannel: "C-MINE",
    });
    expect("request" in authorized).toBe(true);
  });
});
