/**
 * Ephemeral Runner — HTTP entrypoint
 *
 * The process the container image starts. It is a thin shell around the
 * harness's own runner (harness/src/executor/runner.ts), which is itself a thin
 * shell around the launcher: the agent definition, skills, placement check and
 * permission policy are all the same code that runs on the orchestrator. The
 * only thing different about a run here is the machine.
 *
 *   POST /run                        -> { runId }    accept a run and start it
 *                                    -> 409 busy     already running a turn,
 *                                                    and which run that is
 *   POST /run/{runId}/steer          -> SteerResult  inject a message into the
 *                                                    turn in flight, with the
 *                                                    files it names
 *   GET  /run/{runId}                -> RunStatus    poll until "done"
 *   GET  /run/{runId}?awaitControl=1 -> RunStatus    the same, held open until
 *                                                    there is something to say
 *   GET  /run/{runId}?partial=1      -> RunStatus    the same, carrying the
 *                                                    transcript of the turn as
 *                                                    it stands right now
 *   POST /run/{runId}/control-results               answers to brokered calls
 *   GET  /health                     -> { ok, busy } liveness
 *
 * **On SIGTERM it stops on purpose.** A redeploy (or any planned stop) signals
 * this process and allows fifteen minutes before SIGKILL. The handler interrupts
 * the turn in flight, pushes its work in progress to the session's branch,
 * reports the run as "interrupted by a runner redeploy", keeps answering polls
 * until the orchestrator has that result, and exits. Meanwhile `POST /run` is
 * answered 503 "runner is shutting down", which the dispatcher retries until
 * the replacement instance is up. See harness/src/executor/shutdown.ts.
 *
 * Auth is a bearer token (EXECUTOR_TOKEN) compared in constant time. It is the
 * only thing between this and whoever can reach the port, so the server refuses
 * to start without one rather than coming up open.
 *
 * **A second server, on loopback only.** The agent's `reply` and `email_team`
 * post to `POST /control` on `CONTROL_PORT`, bound to 127.0.0.1 and
 * deliberately not the port the Worker fronts. Those calls are queued for the
 * orchestrator's poll to collect, authorize and execute — the container never
 * reaches the control API itself. Two reasons it is its own listener rather
 * than another route here: the Worker proxies every path on the public port, so
 * a route there would be an internet-facing way to inject control calls behind
 * nothing but the shared executor token; and a socket bound to 127.0.0.1 is a
 * claim the kernel enforces, where a route that merely skips an auth check is
 * one line away from being wrong. See harness/src/executor/control-broker.ts
 * and MAT-161.
 *
 * **Previews ride the same loopback listener.** `expose_preview` posts to
 * `POST /preview` there, and the runner — not the agent's turn — starts and owns
 * the app's process, registers its port with the Worker and answers with the
 * URL. Answered here rather than brokered: nothing about it needs the
 * orchestrator, and the Worker learns which lane is asking from the container's
 * own outbound request. See harness/src/executor/preview.ts and MAT-179.
 *
 *   POST   /preview         {port, command, cwd?, env?, readyTimeoutMs?}
 *   GET    /preview         -> { previews: [...] }
 *   DELETE /preview/{port}  -> { stopped }
 */

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import {
  createLauncher,
  createRunner,
  createRuntime,
  createPreviewManager,
  harnessOwnedNames,
  loadAgentSecrets,
  laneStateHooks,
  LANE_STATE_URL_ENV,
  installGracefulShutdown,
  CONTROL_POLL_HOLD_MS,
} from "../../harness/dist/index.js";

const HARNESS_ROOT = process.env.HARNESS_ROOT ?? "/caddie/harness";
const WORKSPACE = process.env.CADDIE_WORKSPACE ?? "/workspace";
const PORT = Number(process.env.PORT ?? 8080);
/** The broker's port. Loopback only — nothing outside this container reaches it. */
const CONTROL_PORT = Number(process.env.CONTROL_PORT ?? 8081);
const TOKEN = process.env.EXECUTOR_TOKEN;

if (!TOKEN) {
  console.error(
    "[Runner] EXECUTOR_TOKEN is not set. Refusing to start: an open runner " +
      "will execute anything anyone who can reach this port asks of it."
  );
  process.exit(1);
}

const agentDir = resolve(HARNESS_ROOT, "agent");

const launcher = createLauncher(
  createRuntime({
    options: {
      model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
      effort: process.env.CLAUDE_EFFORT ?? "medium",
    },
  }),
  {
    runtimeFor: createRuntime,
    agentDir,
    capabilitiesDir: resolve(HARNESS_ROOT, "capabilities"),
    resolversDir: resolve(HARNESS_ROOT, "resolvers"),
    workspace: WORKSPACE,
    // The roster is private to the orchestrator and travels with the run
    // context, not with the image: a container gets no team directory.
    team: () => [],
    // Nor does it get durable memory. `/workspace` is seeded from the image and
    // dies with the instance, so there is nothing for the config journal to
    // protect — and leaving it on makes every cloud run open by reporting the
    // install's real standing instructions as deleted. See
    // `LauncherConfig.ephemeralWorkspace`.
    ephemeralWorkspace: true,
  }
);

const runner = createRunner({
  launcher,
  agentDir,
  workspace: WORKSPACE,
  // What the run's `reply` and `email_team` post to, injected into the run's
  // environment as CADDIE_CONTROL_URL.
  controlUrl: `http://127.0.0.1:${CONTROL_PORT}/control`,
  // The lane's disk, saved to R2 after every turn and restored on a cold
  // start, through the Worker (`lane-state.internal`, which the image names in
  // LANE_STATE_URL). Unset — a runner outside the image — means neither
  // happens. Never fatal: see harness/src/executor/lane-state.ts and MAT-194.
  laneState: process.env[LANE_STATE_URL_ENV]
    ? laneStateHooks({ url: process.env[LANE_STATE_URL_ENV], workspace: WORKSPACE })
    : undefined,
});

// Installed before anything listens, so there is no window in which a signal
// finds PID 1 without a handler — which the kernel answers by ignoring it, and
// which is how the claude child died of a redeploy while this process carried on
// as if nothing had happened.
const shutdown = installGracefulShutdown({ runner });

// The processes behind preview URLs. Children of this process rather than of a
// turn, so a preview outlives the turn that exposed it; they die with the
// container, which is the intended lifetime.
//
// The app gets none of the run's secrets except those the repo's dev-env
// manifest lists under `secrets` — and never one of the harness's own, which
// are the committed harness/secrets.json names. The run's secrets are whatever
// the dispatcher materialized into the agent's `.env` this run. See
// harness/src/executor/preview.ts and docs/DEV-ENV.md § Secrets.
const previews = createPreviewManager({
  workspace: WORKSPACE,
  runSecretNames: async () => Object.keys(await loadAgentSecrets(agentDir)),
  harnessOwned: await harnessOwnedNames(HARNESS_ROOT),
});

function authorized(req) {
  const header = req.headers.authorization ?? "";
  const presented = Buffer.from(header.replace(/^Bearer\s+/i, ""));
  const expected = Buffer.from(`${TOKEN}`);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://runner.local");

  // Unauthenticated, and deliberately says nothing about what's running here.
  if (req.method === "GET" && url.pathname === "/health") {
    return json(res, 200, { ok: true, busy: runner.busy() });
  }

  if (!authorized(req)) return json(res, 401, { error: "unauthorized" });

  if (req.method === "POST" && url.pathname === "/run") {
    let request;
    try {
      request = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: `unparseable request: ${err.message}` });
    }
    if (!request?.input?.prompt || !request?.input?.identity) {
      return json(res, 400, { error: "a run needs input.prompt and input.identity" });
    }
    // Before `start`, which would also refuse, but as a 409 "busy" — and a busy
    // lane is held and steered, where a lane that is going away should be
    // waited out. Nothing is started, so the dispatcher's retry is safe; see
    // `isContainerWarmupRefusal` in harness/src/executor/remote.ts.
    if (shutdown.stopping() || runner.shuttingDown()) {
      console.log("[Runner] Refused a run: this container is shutting down");
      return json(res, 503, { error: "runner is shutting down" });
    }
    const runId = runner.start(request);
    if (!runId) {
      // One run at a time per container: this process has one workspace. The
      // lane is where parallelism lives — see harness/src/executor/runner.ts.
      // The busy run's id travels with the refusal so the dispatcher can steer
      // that turn instead of dropping the message (MAT-177).
      const busyRunId = runner.busyRunId();
      console.log(
        `[Runner] Refused a run: this container is already busy` +
          (busyRunId ? ` with run ${busyRunId}` : "")
      );
      return json(res, 409, { error: "busy", ...(busyRunId ? { runId: busyRunId } : {}) });
    }
    console.log(`[Runner] Accepted run ${runId} (profile ${request.input.profile ?? "(base)"})`);
    return json(res, 200, { runId });
  }

  // A message for the turn already running here. Before the GET branch, which
  // would otherwise match the same prefix. Not a second run — one run at a time
  // still holds — but another message in the run that owns this workspace. A
  // refusal (`steered: false`) is answered 409 with the reason, which is the
  // orchestrator's cue to hold the message and run it as the next turn.
  if (req.method === "POST" && url.pathname.endsWith("/steer")) {
    const runId = url.pathname.slice("/run/".length, -"/steer".length);
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: `unparseable request: ${err.message}` });
    }
    if (typeof body?.prompt !== "string" || !body.prompt.trim()) {
      return json(res, 400, { error: "a steer needs a prompt" });
    }
    // A mid-turn message brings its uploads with it, exactly as `POST /run`
    // does: the paths in it are the orchestrator's, so the runner writes the
    // bytes here and repoints the text before the engine sees it.
    const attachments = Array.isArray(body.attachments) ? body.attachments : [];
    const outcome = await runner.steer(runId, body.prompt, attachments);
    return json(res, outcome.steered ? 200 : 409, outcome);
  }

  // The answers to the control calls an earlier poll collected. Before the GET
  // branch, which would otherwise match the same prefix.
  if (req.method === "POST" && url.pathname.endsWith("/control-results")) {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: `unparseable request: ${err.message}` });
    }
    const results = Array.isArray(body?.results) ? body.results : [];
    runner.settleControl(results);
    return json(res, 200, { settled: results.length });
  }

  if (req.method === "GET" && url.pathname.startsWith("/run/")) {
    const runId = url.pathname.slice("/run/".length);
    // `awaitControl` is the long-poll variant: the request is held until the run
    // queues a control call or finishes, so a `reply` is picked up immediately
    // instead of on the next tick of the dispatcher's timer.
    const status = url.searchParams.get("awaitControl")
      ? await runner.statusAwait(runId, CONTROL_POLL_HOLD_MS)
      : runner.status(runId);
    // A 404 tells the dispatcher this container never had the run, or forgot
    // it — which is what a container that slept mid-run looks like from outside.
    if (!status) return json(res, 404, { error: "unknown run" });
    // `partial=1` asks for the transcript of a turn still in flight, so that an
    // instance which disappears mid-run leaves the orchestrator a partial
    // record instead of nothing (MAT-181). Only on request: it is the whole
    // conversation, and every poll carrying it would move the same megabytes
    // twelve times a minute. A finished run's own transcript is already on its
    // status, so this adds nothing there.
    if (url.searchParams.get("partial") && status.status === "running") {
      const transcript = await runner.snapshot(runId);
      if (transcript) return json(res, 200, { ...status, transcript });
    }
    return json(res, 200, status);
  }

  return json(res, 404, { error: "not found" });
});

/**
 * The broker's listener: loopback only, no bearer token.
 *
 * No token because there is nothing for one to distinguish — every process in
 * this container is this run — and because handing the agent's tools the
 * executor token would put the orchestrator's own credential in reach of the
 * code a coding session just cloned. The boundary is the bind address, and the
 * authorization is on the orchestrator, per run, where the run's identity
 * actually lives.
 */
const controlServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://control.local");

  if (url.pathname === "/preview" && req.method === "POST") {
    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      return json(res, 400, { error: `unparseable request: ${err.message}` });
    }
    const result = await previews.expose(body ?? {});
    if (result.ok) console.log(`[Runner] Preview on :${result.port} -> ${result.url} (ready: ${result.ready})`);
    return json(res, result.ok ? 200 : result.status, result);
  }
  if (url.pathname === "/preview" && req.method === "GET") {
    return json(res, 200, { previews: previews.list() });
  }
  if (url.pathname.startsWith("/preview/") && req.method === "DELETE") {
    const port = Number(url.pathname.slice("/preview/".length));
    return json(res, 200, { stopped: await previews.stop(port) });
  }

  if (req.method !== "POST" || url.pathname !== "/control") {
    return json(res, 404, { error: "not found" });
  }
  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return json(res, 400, { error: `unparseable request: ${err.message}` });
  }
  const { action, ...payload } = body ?? {};
  if (!action) return json(res, 400, { error: "a control call needs an action" });
  // Blocks until the orchestrator's poll collects this call and answers it, or
  // until the run ends without one. The tool on the other end is waiting on the
  // same thing the person is.
  const result = await runner.submitControl(action, payload);
  return json(res, result.status, result.body ?? {});
});

server.listen(PORT, () => {
  console.log(`[Runner] Listening on :${PORT} — workspace ${WORKSPACE}`);
});

controlServer.listen(CONTROL_PORT, "127.0.0.1", () => {
  console.log(`[Runner] Control broker on 127.0.0.1:${CONTROL_PORT}`);
});
