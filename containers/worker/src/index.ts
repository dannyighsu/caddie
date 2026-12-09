/**
 * Cloudflare Worker — the front door of the ephemeral executor.
 *
 * A Durable Object owns one container instance and routes requests into it.
 * The two properties the design depends on:
 *
 *   • `sleepAfter = "15m"` — the container stays awake between turns, so the
 *     common multi-turn case (a reply a few minutes later) lands on the same
 *     live instance with its disk and processes intact.
 *   • Disk is ephemeral. When an instance sleeps, the next start is a fresh
 *     disk from the image. That is why the conversation travels as a transcript
 *     rather than being left on disk — see harness/src/executor/transcript.ts.
 *     Container snapshots (public beta) capture the root filesystem but not
 *     memory or running processes, and we deliberately don't depend on them.
 *
 * Routing is by `X-Caddie-Lane`: one container per lane, so two cloud runs on
 * different lanes execute in parallel, and two turns of the same conversation
 * reach the same instance. Everything else — auth, the run protocol — is the
 * container's own (containers/runner/server.mjs).
 *
 * One route is answered *here* instead of being proxied in:
 * `GET /lane/stop-reason`, which reports why this lane's container last
 * stopped. It exists because the container cannot answer a question about its
 * own disappearance, and because the answer used to live only in
 * `wrangler tail` — see `onStop` and MAT-181.
 */

import { Container, getContainer } from "@cloudflare/containers";

// Outbound interception is delivered through this entrypoint: the runtime hands
// a container's intercepted request to `ContainerProxy`, which looks up the
// handler in `outboundByHost` below. Without the export, the cache host is
// never intercepted and falls through to DNS, which has never heard of it.
export { ContainerProxy } from "@cloudflare/containers";

/**
 * The host a container reaches the dev-env snapshot cache on. Not a real name:
 * a plain-HTTP request to it never leaves Cloudflare, because `outboundByHost`
 * hands it to `devEnvCache` in this Worker, which answers from the R2 binding.
 * `DEV_ENV_CACHE_URL` in containers/Dockerfile names it to `dev-env`.
 */
const DEV_ENV_CACHE_HOST = "dev-env-cache.internal";

export class CaddieRunner extends Container<Env> {
  defaultPort = 8080;
  // Max 6h. 15m is the figure the executor design is written around, and it is
  // the dial that bounds cost and concurrency: an instance bills while awake
  // and holds one of `max_instances` lanes, so a long window keeps finished
  // conversations resident. It must stay >= the reply latency a multi-turn
  // session actually has, or every turn pays a cold start and re-clone.
  // `DEFAULT_HELD_SESSION_IDLE_MS` in harness/src/executor/runner.ts tracks
  // this number deliberately — change both together.
  sleepAfter = "15m";
  // Arbitrary outbound (git, GitHub, the model API) needs this explicitly.
  enableInternet = true;
  // A Worker secret does NOT reach the container on its own: the container has
  // its own environment, and `envVars` is the only thing that populates it.
  // containers/runner/server.mjs refuses to start without EXECUTOR_TOKEN, so
  // without this line every container exits at start with an open-runner error.
  // Empty only when the secret is unset, which the Worker's gate refuses
  // before any container is started.
  envVars = { EXECUTOR_TOKEN: this.env.EXECUTOR_TOKEN ?? "" };

  // The dev-env snapshot cache (docs/DEV-ENV.md, "Kept snapshots"). Plain HTTP
  // only, which is all `dev-env` speaks to it: intercepting HTTPS would mean
  // every container trusting Cloudflare's CA for all of its traffic.
  static outboundByHost = {
    [DEV_ENV_CACHE_HOST]: (request: Request, env: Env) => devEnvCache(request, env),
  };

  override onStart() {
    console.log("[CaddieRunner] container started");
  }

  override onStop(reason: unknown) {
    const text = JSON.stringify(reason);
    console.log(`[CaddieRunner] container stopped: ${text}`);
    // And keep it, because the log alone was not enough. When an instance goes
    // away mid-run the orchestrator's next poll 404s and the only account of
    // *why* was this line in `wrangler tail` — so the cause was recoverable
    // only by someone who happened to be tailing at that moment, which on
    // 2026-12-08 nobody was. Durable Object storage outlives the container
    // instance and is keyed by lane, so `GET /lane/stop-reason` can hand it to
    // the orchestrator afterwards. Best-effort: a write that fails must not
    // take down the stop path. See MAT-181.
    void this.ctx.storage
      .put(LAST_STOP_KEY, { reason: text, at: Date.now() } satisfies LaneStop)
      .catch((err: unknown) => {
        console.log(`[CaddieRunner] couldn't record the stop reason: ${err}`);
      });
  }

  /**
   * Why this lane's container last stopped, or null.
   *
   * An RPC method rather than a route through `fetch`, deliberately:
   * `getContainer(...).fetch()` *starts* a container, and the one question
   * worth asking after a run is lost must not cost a cold start — or, worse,
   * resurrect the lane just to ask why it died.
   */
  async lastStop(): Promise<LaneStop | null> {
    return (await this.ctx.storage.get<LaneStop>(LAST_STOP_KEY)) ?? null;
  }
}

/** Durable Object storage key for the record `onStop` leaves. */
const LAST_STOP_KEY = "lastStop";

/**
 * What `GET /lane/stop-reason` answers with. Mirrors `LaneStop` in
 * harness/src/executor/protocol.ts — keep the two in step.
 */
interface LaneStop {
  reason?: string;
  at?: number;
}

/**
 * `dev-env`'s snapshot cache, served to the containers from R2.
 *
 *   GET  /snapshots/<key>   the snapshot, or 404
 *   HEAD /snapshots/<key>   whether there is one
 *   PUT  /snapshots/<key>   keep one; 409 if the key already has one
 *
 * Write-once, because a key names *what produced* the snapshot (the repo
 * contents and service builds that went into it), so a second snapshot for the
 * same key is the same state and replacing it buys nothing but a window in
 * which a reader gets half of each. The body streams to R2 at the length the
 * request declares, so a snapshot is never held in the Worker's memory.
 *
 * Every container of this install can read and write here; the Worker cannot
 * tell one lane from another's. That is the same trust as the install's
 * workspace, and what is kept is test state built from repo code, never a
 * secret. An install with no `DEV_ENV_CACHE` binding answers 503, which
 * `dev-env` treats as no cache: it builds and keeps nothing.
 */
async function devEnvCache(request: Request, env: Env): Promise<Response> {
  const bucket = env.DEV_ENV_CACHE;
  if (!bucket) return new Response("no DEV_ENV_CACHE binding on this Worker\n", { status: 503 });

  const match = /^\/snapshots\/([0-9a-f]{16,64})$/.exec(new URL(request.url).pathname);
  if (!match) return new Response("not found\n", { status: 404 });
  const key = `snapshots/${match[1]}`;

  switch (request.method) {
    case "GET": {
      const object = await bucket.get(key);
      if (!object) return new Response("no snapshot\n", { status: 404 });
      return new Response(object.body, {
        headers: { "content-length": String(object.size), "content-type": "application/octet-stream" },
      });
    }
    case "HEAD": {
      const object = await bucket.head(key);
      return new Response(null, { status: object ? 200 : 404 });
    }
    case "PUT": {
      const length = Number(request.headers.get("content-length"));
      if (!request.body || !Number.isSafeInteger(length) || length <= 0) {
        return new Response("a snapshot needs a body and its content-length\n", { status: 411 });
      }
      if (length > MAX_SNAPSHOT_BYTES) {
        return new Response(`over the ${MAX_SNAPSHOT_BYTES}-byte cap\n`, { status: 413 });
      }
      if (await bucket.head(key)) return new Response("already kept\n", { status: 409 });
      const { readable, writable } = new FixedLengthStream(length);
      const [, put] = await Promise.all([
        request.body.pipeTo(writable),
        bucket.put(key, readable, { httpMetadata: { contentType: "application/octet-stream" } }),
      ]);
      return new Response(null, { status: put ? 201 : 409 });
    }
    default:
      return new Response("method not allowed\n", { status: 405, headers: { allow: "GET, HEAD, PUT" } });
  }
}

/**
 * A ceiling on one snapshot, so a manifest that names the wrong bucket can't
 * fill R2. A seeded test database is tens of megabytes; this is ten times that.
 */
const MAX_SNAPSHOT_BYTES = 1024 * 1024 * 1024;

interface Env {
  CADDIE_RUNNER: DurableObjectNamespace<CaddieRunner>;
  /**
   * Where `dev-env` keeps its snapshots. Optional: without it every snapshot
   * request is a 503 and setup simply runs in full. See `[[r2_buckets]]` in
   * wrangler.toml.
   */
  DEV_ENV_CACHE?: R2Bucket;
  /**
   * The bearer token the orchestrator presents, checked here and again inside
   * the container. Set with `wrangler secret put EXECUTOR_TOKEN`; it must match
   * the orchestrator's. Unset means every request is refused, never allowed.
   */
  EXECUTOR_TOKEN?: string;
}

/** Compares in constant time, so a wrong token leaks nothing about the right one. */
function tokenMatches(presented: string, expected: string): boolean {
  const a = new TextEncoder().encode(presented);
  const b = new TextEncoder().encode(expected);
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // Authorize BEFORE reaching for a container. `getContainer().fetch()` starts
    // an instance, so checking auth only inside the container would let anybody
    // who finds this URL spin up billable compute. The container checks the
    // token again — this gate is about what gets started, not about trusting it.
    if (!env.EXECUTOR_TOKEN) {
      return Response.json({ error: "executor not configured" }, { status: 503 });
    }
    const presented = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!tokenMatches(presented, env.EXECUTOR_TOKEN)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }

    const lane = request.headers.get("x-caddie-lane") ?? "default";
    const stub = getContainer(env.CADDIE_RUNNER, lane);

    // Answered here rather than proxied into the container, because the
    // container is the thing that is gone when anyone asks. The orchestrator
    // calls this after a run is lost (MAT-181); it reads the record `onStop`
    // left in this lane's Durable Object storage and must not start an
    // instance, which is why it is an RPC call and not a `fetch` through one.
    if (new URL(request.url).pathname === "/lane/stop-reason") {
      const stop = await stub.lastStop().catch(() => null);
      return Response.json(stop ?? {});
    }

    return stub.fetch(request);
  },
};
