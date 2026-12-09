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
 */

import { Container, getContainer } from "@cloudflare/containers";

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

  override onStart() {
    console.log("[CaddieRunner] container started");
  }

  override onStop(reason: unknown) {
    console.log(`[CaddieRunner] container stopped: ${JSON.stringify(reason)}`);
  }
}

interface Env {
  CADDIE_RUNNER: DurableObjectNamespace<CaddieRunner>;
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
    return getContainer(env.CADDIE_RUNNER, lane).fetch(request);
  },
};
