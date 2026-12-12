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
 *   • A lane's disk is *cached*, not kept (MAT-194). At the end of each turn the
 *     runner saves the checkout and `dev-env`'s state to R2 through
 *     `lane-state.internal` (./lane-state.ts), and a cold start restores it —
 *     used only when it matches the pushed branch, which stays the real state.
 *     It can't be saved from `onStop`: by then the disk is already gone.
 *
 * Routing is by `X-Caddie-Lane`: one container per lane, so two cloud runs on
 * different lanes execute in parallel, and two turns of the same conversation
 * reach the same instance. Everything else — auth, the run protocol — is the
 * container's own (containers/runner/server.mjs).
 *
 * Three routes are answered *here* instead of being proxied in:
 * `GET /lane/stop-reason`, which reports why this lane's container last
 * stopped, `GET /lane/state`, whether it is running now (MAT-179), and
 * `DELETE /lane/saved-state`, which discards the lane's saved disk state when
 * its coding session closes (./lane-state.ts `discardLaneState`).
 * The stop reason exists because the container cannot answer a question about its
 * own disappearance, and because the answer used to live only in
 * `wrangler tail` — see `onStop` and MAT-181.
 *
 * And one hostname is answered differently: a preview hostname
 * (`<id><PREVIEW_HOST_SUFFIX>`, e.g. `<id>-preview.example.com`) carries a coding session's running app to a
 * reviewer's browser. It skips the bearer check, requires a Cloudflare Access
 * token instead, and never starts a container — see ./preview.ts and MAT-179.
 * Its traffic keeps a running container awake only for
 * `PREVIEW_KEEP_AWAKE_MINUTES` (default 60) after the session's own last
 * activity, so an open tab can't hold a lane forever.
 */

import { DurableObject } from "cloudflare:workers";
import { Container, getContainer } from "@cloudflare/containers";
import {
  PREVIEW_ID_HEADER,
  PREVIEW_ID_PATTERN,
  handlePreviewRequest,
  newPreviewId,
  page,
  previewFetch,
  previewHostSuffix,
  previewIdFromHost,
  previewKeepAwakeMs,
  previewKeepsAwake,
  previewUrl,
  validPreviewPort,
  type PreviewEntry,
  type PreviewTarget,
} from "./preview";
import { discardLaneState, laneStateRequest } from "./lane-state";
import { prShotsRequest } from "./pr-shots";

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

/**
 * The host a container registers its previews on — the same trick as the cache
 * host. The runner (harness/src/executor/preview.ts) posts here when the agent
 * calls `expose_preview`; the handler is `previewControl`, which knows which
 * container is asking from the interception itself, so a container can only
 * ever register or withdraw previews of its own lane.
 */
const PREVIEW_CONTROL_HOST = "preview.internal";

/**
 * The host a container saves and restores its lane's disk state on — the same
 * trick again, answered by `laneStateRequest` from the `LANE_STATE` binding.
 * Keyed by the interception's `containerId`, so a container can only ever reach
 * its own lane's archive. `LANE_STATE_URL` in containers/Dockerfile names it to
 * the runner. See ./lane-state.ts and MAT-194.
 */
const LANE_STATE_HOST = "lane-state.internal";

/**
 * The host a container uploads pull-request screenshots to — answered by
 * `prShotsRequest` from the `PR_SHOTS` binding, and served back to reviewers
 * from the bucket's public domain. The cloud-coding-session skill names it
 * directly — no image `ENV`, because a session's environment is filtered
 * (`agentBaseEnv`) and wouldn't see one. See ./pr-shots.ts.
 */
const PR_SHOTS_HOST = "pr-shots.internal";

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
  // Assigned, not declared: a `static outboundByHost = …` field *defines* an own
  // property that hides the base class's static setter, so the library's
  // handler registry stays empty and every intercepted request falls through
  // to the internet (530 for these made-up hosts).
  static {
    this.outboundByHost = {
      [DEV_ENV_CACHE_HOST]: (request: Request, env: Env) => devEnvCache(request, env),
      [PREVIEW_CONTROL_HOST]: (request: Request, env: Env, ctx: { containerId: string }) =>
        previewControl(request, env, ctx.containerId),
      [LANE_STATE_HOST]: (request: Request, env: Env, ctx: { containerId: string }) =>
        laneStateRequest(request, env.LANE_STATE, ctx.containerId).catch((err: unknown) => {
          console.log(`[lane-state] ${err}`);
          return new Response(`lane state failed: ${err}\n`, { status: 502 });
        }),
      [PR_SHOTS_HOST]: (request: Request, env: Env) =>
        prShotsRequest(request, env.PR_SHOTS, env.PR_SHOTS_PUBLIC_URL),
    };
  }

  /** When the session itself last reached this lane; mirrors `SESSION_ACTIVITY_KEY`. */
  private lastSessionActivity: number | undefined;

  /**
   * Preview traffic is answered by `previewFetch`, which reaches the running
   * instance's port directly and has no path that starts one. Everything else
   * is the library's `fetch`, which does start one — that is how a run begins —
   * and is the session's own activity, which is what lets preview traffic keep
   * the lane awake for `PREVIEW_KEEP_AWAKE_MINUTES` after it.
   */
  override async fetch(request: Request): Promise<Response> {
    const id = request.headers.get(PREVIEW_ID_HEADER);
    if (id === null) {
      await this.noteSessionActivity();
      return super.fetch(request);
    }
    const entry = PREVIEW_ID_PATTERN.test(id)
      ? await this.ctx.storage.get<PreviewEntry>(previewKey(id))
      : undefined;
    const keepAwake = previewKeepsAwake({
      running: this.ctx.container?.running ?? false,
      entry,
      request,
      lastSessionActivity: await this.sessionActivity(),
      now: Date.now(),
      keepAwakeMs: previewKeepAwakeMs(this.env.PREVIEW_KEEP_AWAKE_MINUTES),
    });
    if (keepAwake) this.renewActivityTimeout();
    return previewFetch(this.ctx.container, entry, request);
  }

  /**
   * Records that the session (the orchestrator's run traffic) reached this
   * lane. Kept in storage as well as memory so the cap survives the object
   * being evicted while its container runs; written at most once a minute,
   * since a run's polls arrive every few seconds and the cap is in minutes.
   */
  private async noteSessionActivity(): Promise<void> {
    const now = Date.now();
    const previous = this.lastSessionActivity;
    this.lastSessionActivity = now;
    if (previous !== undefined && now - previous < 60_000) return;
    await this.ctx.storage.put(SESSION_ACTIVITY_KEY, now).catch((err: unknown) => {
      console.log(`[CaddieRunner] couldn't record session activity: ${err}`);
    });
  }

  private async sessionActivity(): Promise<number | undefined> {
    this.lastSessionActivity ??= await this.ctx.storage.get<number>(SESSION_ACTIVITY_KEY);
    return this.lastSessionActivity;
  }

  /**
   * Registers (or re-activates) this lane's preview of `port` and returns its
   * id. One id per port for the life of the lane, so a link already posted in a
   * pull request keeps working when the session brings the app back up after a
   * sleep. RPC, so asking never starts the container.
   */
  async registerPreview(port: number): Promise<string> {
    if (!validPreviewPort(port)) throw new Error(`not a port a preview may expose: ${port}`);
    const existing = await this.ctx.storage.list<PreviewEntry>({ prefix: PREVIEW_KEY_PREFIX });
    let id: string | undefined;
    for (const [key, entry] of existing) {
      if (entry.port === port) id = key.slice(PREVIEW_KEY_PREFIX.length);
    }
    id ??= newPreviewId();
    await this.ctx.storage.put(previewKey(id), { port, active: true } satisfies PreviewEntry);
    await previewRegistry(this.env).put(id, { runner: this.ctx.id.toString(), port });
    return id;
  }

  /** Marks this lane's preview of `port` as no longer served. The id is kept. */
  async withdrawPreview(port: number): Promise<boolean> {
    const existing = await this.ctx.storage.list<PreviewEntry>({ prefix: PREVIEW_KEY_PREFIX });
    for (const [key, entry] of existing) {
      if (entry.port === port) {
        await this.ctx.storage.put(key, { ...entry, active: false } satisfies PreviewEntry);
        return true;
      }
    }
    return false;
  }

  /** Every preview of this lane goes inactive: the processes died with the instance. */
  private async withdrawAllPreviews(): Promise<void> {
    const existing = await this.ctx.storage.list<PreviewEntry>({ prefix: PREVIEW_KEY_PREFIX });
    const updates: Record<string, PreviewEntry> = {};
    for (const [key, entry] of existing) if (entry.active) updates[key] = { ...entry, active: false };
    if (Object.keys(updates).length) await this.ctx.storage.put(updates);
  }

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
    // A preview's process lived in the instance that just stopped. Its id stays
    // (the link keeps answering, with the asleep page), but a later instance of
    // this lane must not serve whatever happens to be on that port until the
    // session exposes the preview again.
    void this.withdrawAllPreviews().catch((err: unknown) => {
      console.log(`[CaddieRunner] couldn't withdraw previews: ${err}`);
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

  /**
   * Whether this lane's container is running right now, and its previews.
   * RPC for the same reason as `lastStop`: asking must not start one. It is how
   * the preview end-to-end check (scripts/verify-preview.mjs) confirms that a
   * request to a sleeping lane's preview left it asleep.
   */
  async laneState(): Promise<{ running: boolean; previews: Record<string, PreviewEntry> }> {
    const previews = await this.ctx.storage.list<PreviewEntry>({ prefix: PREVIEW_KEY_PREFIX });
    return {
      running: this.ctx.container?.running ?? false,
      previews: Object.fromEntries([...previews].map(([key, entry]) => [key.slice(PREVIEW_KEY_PREFIX.length), entry])),
    };
  }
}

/** Durable Object storage key for the record `onStop` leaves. */
const LAST_STOP_KEY = "lastStop";

/** Durable Object storage key for when the session itself last reached the lane. */
const SESSION_ACTIVITY_KEY = "lastSessionActivity";

/** A lane's own record of its previews: `preview:<id>` -> `PreviewEntry`. */
const PREVIEW_KEY_PREFIX = "preview:";
const previewKey = (id: string) => `${PREVIEW_KEY_PREFIX}${id}`;

/**
 * Preview id -> lane, for the whole install. A preview request arrives with
 * nothing but the id in its hostname, and Durable Object storage is per
 * object, so the lookup needs one object every lane registers with. It never
 * owns a container, so asking it is never a cold start.
 */
export class PreviewRegistry extends DurableObject<Env> {
  async put(id: string, target: PreviewTarget): Promise<void> {
    await this.ctx.storage.put(id, target);
  }

  async lookup(id: string): Promise<PreviewTarget | null> {
    return (await this.ctx.storage.get<PreviewTarget>(id)) ?? null;
  }
}

function previewRegistry(env: Env): DurableObjectStub<PreviewRegistry> {
  return env.PREVIEW_REGISTRY.get(env.PREVIEW_REGISTRY.idFromName("previews"));
}

/**
 * A container's own preview control, reached through outbound interception:
 *
 *   POST   /previews          {port}  -> {id, url}   register or re-activate
 *   DELETE /previews/<port>           -> {withdrawn}
 *
 * The lane is the one the interception says is asking (`containerId`), never
 * one named in the request.
 */
async function previewControl(request: Request, env: Env, containerId: string): Promise<Response> {
  const suffix = previewHostSuffix(env.PREVIEW_HOST_SUFFIX);
  if (!suffix) {
    return Response.json(
      {
        error: env.PREVIEW_HOST_SUFFIX
          ? "previews aren't configured on this Worker (PREVIEW_HOST_SUFFIX isn't of the form -preview.<zone>)"
          : "previews aren't configured on this Worker (PREVIEW_HOST_SUFFIX is unset)",
      },
      { status: 503 }
    );
  }
  const runner = env.CADDIE_RUNNER.get(env.CADDIE_RUNNER.idFromString(containerId));
  const path = new URL(request.url).pathname;

  if (request.method === "POST" && path === "/previews") {
    const body = (await request.json().catch(() => null)) as { port?: unknown } | null;
    if (!validPreviewPort(body?.port)) {
      return Response.json({ error: "a preview needs a port from 1024 to 65535, other than 8080 and 8081" }, { status: 400 });
    }
    const id = await runner.registerPreview(body.port);
    return Response.json({ id, url: previewUrl(id, suffix) });
  }

  const match = /^\/previews\/(\d+)$/.exec(path);
  if (request.method === "DELETE" && match) {
    return Response.json({ withdrawn: await runner.withdrawPreview(Number(match[1])) });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}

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
  /** Preview id -> lane. See `PreviewRegistry`. */
  PREVIEW_REGISTRY: DurableObjectNamespace<PreviewRegistry>;
  /**
   * Everything in a preview hostname after the id, label suffix first: a
   * preview is `https://<id><PREVIEW_HOST_SUFFIX>/`, so with
   * `-preview.example.com` it is `https://<id>-preview.example.com/`. Unset, or
   * not of that shape (`previewHostSuffix`), means previews are off — no
   * hostname is treated as one and registering answers 503.
   */
  PREVIEW_HOST_SUFFIX?: string;
  /** `<team>.cloudflareaccess.com`: whose Access signs the tokens previews require. */
  ACCESS_TEAM_DOMAIN?: string;
  /** The Audience (AUD) tag of the Access application on the preview hostname. */
  ACCESS_AUD?: string;
  /**
   * Minutes after the session's own last activity during which preview traffic
   * still keeps the lane awake. Optional: unset is 60, `0` means preview
   * traffic never does. Staging sets it low so the end-to-end check can see
   * both sides of the cap (containers/README.md).
   */
  PREVIEW_KEEP_AWAKE_MINUTES?: string;
  /**
   * Where `dev-env` keeps its snapshots. Optional: without it every snapshot
   * request is a 503 and setup simply runs in full. See `[[r2_buckets]]` in
   * wrangler.toml.
   */
  DEV_ENV_CACHE?: R2Bucket;
  /**
   * Where each lane's saved disk state lives between container sleeps
   * (MAT-194). Optional: without it a save or restore is a 503, and every cold
   * start re-clones and re-runs setup as before. See `[[r2_buckets]]` in
   * wrangler.toml for the bucket and its expiry rule.
   */
  LANE_STATE?: R2Bucket;
  /**
   * Where cloud coding sessions keep pull-request screenshots, so they never
   * have to be committed to the task branch. Optional: without it, or without
   * `PR_SHOTS_PUBLIC_URL`, an upload is a 503 and the session links its preview
   * instead. See ./pr-shots.ts and `[[r2_buckets]]` in wrangler.toml.
   */
  PR_SHOTS?: R2Bucket;
  /** The bucket's public custom domain, e.g. `https://pr-shots.example.com`. */
  PR_SHOTS_PUBLIC_URL?: string;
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
    // A preview hostname is a reviewer's browser, not the orchestrator: no
    // bearer token, a Cloudflare Access token instead, and never a cold start.
    const previewId = previewIdFromHost(request.headers.get("host") ?? new URL(request.url).host, env.PREVIEW_HOST_SUFFIX);
    if (previewId !== undefined) {
      return handlePreviewRequest(previewId, request, {
        access: { teamDomain: env.ACCESS_TEAM_DOMAIN, aud: env.ACCESS_AUD },
        lookup: (id) => previewRegistry(env).lookup(id),
        forward: (target, req) =>
          env.CADDIE_RUNNER.get(env.CADDIE_RUNNER.idFromString(target.runner)).fetch(req),
      }).catch((err: unknown) => {
        console.log(`[preview] ${err}`);
        return page(502, "Preview unavailable", "Something went wrong reaching this preview.");
      });
    }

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

    // A closed session's saved disk, discarded by the orchestrator. Answered
    // from R2 alone: no container stub, nothing started. The lane has to be
    // named — the shared default lane belongs to no session and is never one
    // to discard. Keyed exactly as the container's own saves are: the Durable
    // Object id `getContainer` derives from the lane name, which is what
    // `ctx.containerId` reports to the outbound interception.
    if (new URL(request.url).pathname === "/lane/saved-state") {
      if (request.method !== "DELETE") {
        return new Response("method not allowed\n", { status: 405, headers: { allow: "DELETE" } });
      }
      const named = request.headers.get("x-caddie-lane");
      if (!named || named === "default") {
        return Response.json({ error: "name the lane to discard in X-Caddie-Lane" }, { status: 400 });
      }
      return discardLaneState(env.LANE_STATE, env.CADDIE_RUNNER.idFromName(named).toString()).catch(
        (err: unknown) => {
          console.log(`[lane-state] discard of ${named} failed: ${err}`);
          return Response.json({ error: `discard failed: ${err}` }, { status: 502 });
        }
      );
    }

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
    // The same, for "is this lane's container up?" — answered from the Durable
    // Object without starting anything. Used by scripts/verify-preview.mjs.
    if (new URL(request.url).pathname === "/lane/state") {
      return Response.json(await stub.laneState());
    }

    // The preview marker is the Worker's to set, after an Access check; one
    // arriving from outside on the executor route is dropped, not honoured.
    if (request.headers.has(PREVIEW_ID_HEADER)) {
      const headers = new Headers(request.headers);
      headers.delete(PREVIEW_ID_HEADER);
      return stub.fetch(new Request(request, { headers }));
    }
    return stub.fetch(request);
  },
};
