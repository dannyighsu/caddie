/**
 * Ephemeral Runner — HTTP entrypoint
 *
 * The process the container image starts. It is a thin shell around the
 * harness's own runner (harness/src/executor/runner.ts), which is itself a thin
 * shell around the launcher: the agent definition, skills, placement check and
 * permission policy are all the same code that runs on the orchestrator. The
 * only thing different about a run here is the machine.
 *
 *   POST /run          -> { runId }      accept a run and start it
 *   GET  /run/{runId}  -> RunStatus      poll until status is "done"
 *   GET  /health       -> { ok, busy }   liveness, and whether a run is in flight
 *
 * Auth is a bearer token (EXECUTOR_TOKEN) compared in constant time. It is the
 * only thing between this and whoever can reach the port, so the server refuses
 * to start without one rather than coming up open.
 */

import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import {
  createLauncher,
  createRunner,
  createRuntime,
} from "../../harness/dist/index.js";

const HARNESS_ROOT = process.env.HARNESS_ROOT ?? "/caddie/harness";
const WORKSPACE = process.env.CADDIE_WORKSPACE ?? "/workspace";
const PORT = Number(process.env.PORT ?? 8080);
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
      model: process.env.CLAUDE_MODEL ?? "claude-opus-5",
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

const runner = createRunner({ launcher, agentDir, workspace: WORKSPACE });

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
    const runId = runner.start(request);
    if (!runId) {
      // One run at a time per container: this process has one workspace. The
      // lane is where parallelism lives — see harness/src/executor/runner.ts.
      console.log("[Runner] Refused a run: this container is already busy");
      return json(res, 409, { error: "busy" });
    }
    console.log(`[Runner] Accepted run ${runId} (profile ${request.input.profile ?? "(base)"})`);
    return json(res, 200, { runId });
  }

  if (req.method === "GET" && url.pathname.startsWith("/run/")) {
    const status = runner.status(url.pathname.slice("/run/".length));
    // A 404 tells the dispatcher this container never had the run, or forgot
    // it — which is what a container that slept mid-run looks like from outside.
    return status ? json(res, 200, status) : json(res, 404, { error: "unknown run" });
  }

  return json(res, 404, { error: "not found" });
});

server.listen(PORT, () => {
  console.log(`[Runner] Listening on :${PORT} — workspace ${WORKSPACE}`);
});
