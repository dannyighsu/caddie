#!/usr/bin/env node
/**
 * A container runner in miniature, for the SIGTERM test in runner.test.ts.
 *
 * The real thing is containers/runner/server.mjs; this is the same three
 * pieces — `createRunner`, `installGracefulShutdown` and an HTTP status route —
 * with the launcher replaced by a real `ClaudeCodeStreamSession` on the fake
 * CLI (runtime/__fixtures__/fake-claude.mjs) so that the turn in flight is an
 * actual child process that has to be stopped. Run with `node --import tsx`.
 *
 * It starts one run, waits until the turn is in flight, and prints
 * `READY <port> <runId>`. Everything after that is the test's doing: it sends
 * this process SIGTERM and polls `GET /run/<runId>` like the dispatcher does.
 *
 * Env: FIXTURE_WORKSPACE (the git checkout), FIXTURE_HOME, FIXTURE_LANE.
 */
import { createServer } from "node:http";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createRunner } from "../runner.ts";
import { installGracefulShutdown } from "../shutdown.ts";
import { serializeInput } from "../protocol.ts";
import { ClaudeCodeRuntime } from "../../runtime/claude-code.ts";

const here = dirname(fileURLToPath(import.meta.url));
const FAKE = join(here, "..", "..", "runtime", "__fixtures__", "fake-claude.mjs");
const workspace = process.env.FIXTURE_WORKSPACE;
const home = process.env.FIXTURE_HOME;

const runtime = new ClaudeCodeRuntime({ claudeBinary: FAKE });
let session = null;

const launcher = {
  launch: async () => {
    throw new Error("the fixture only runs held sessions");
  },
  // The launcher's `LaunchedSession`, minus everything a fake doesn't need.
  launchSession: async (_input, opts) => {
    const inner = await runtime.openSession({
      maxTurns: 10,
      workingDirectory: workspace,
      timeoutMs: 600_000,
      idleTimeoutMs: opts?.idleTimeoutMs ?? 600_000,
      additionalEnv: { FAKE_HANG: "1", FAKE_SESSION_ID: "sess-sigterm" },
      onExit: opts?.onExit,
    });
    session = {
      get sessionId() {
        return inner.sessionId;
      },
      get busy() {
        return inner.busy;
      },
      get closed() {
        return inner.closed;
      },
      async send(prompt) {
        const out = await inner.send(prompt);
        return {
          steered: false,
          result: {
            success: !out.error,
            output: out.output,
            rawText: out.rawText,
            sessionId: out.sessionId,
            error: out.error,
          },
        };
      },
      close: (closeOpts) => inner.close(closeOpts),
    };
    return session;
  },
};

const runner = createRunner({
  launcher,
  agentDir: join(home, "agent"),
  workspace,
  home,
});
installGracefulShutdown({ runner, collectTimeoutMs: 20_000, deadlineMs: 30_000 });

const server = createServer((req, res) => {
  const runId = (req.url ?? "").replace(/^\/run\//, "");
  const status = runner.status(runId);
  res.writeHead(status ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify(status ?? { error: "unknown run" }));
});

server.listen(0, "127.0.0.1", async () => {
  const runId = runner.start({
    input: serializeInput({
      prompt: "add the app list command",
      profile: "coding",
      lane: process.env.FIXTURE_LANE,
      identity: { trustTier: "team", senderIdentity: "Owner", originChannel: "slack" },
    }),
    env: {},
  });
  // Mid-turn means the engine has the message and is working on it.
  for (let i = 0; i < 500 && !(session && session.busy && session.sessionId); i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  process.stdout.write(`READY ${server.address().port} ${runId}\n`);
});
