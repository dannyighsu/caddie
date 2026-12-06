/**
 * Cloudflare Worker — the front door of the ephemeral executor.
 *
 * A Durable Object owns one container instance and routes requests into it.
 * The two properties the design depends on:
 *
 *   • `sleepAfter = "30m"` — the container stays awake between turns, so the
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

export class CaddieRunner extends Container {
  defaultPort = 8080;
  // Max 6h; 30m is the figure the executor design is written around.
  sleepAfter = "30m";
  // Arbitrary outbound (git, GitHub, the model API) needs this explicitly.
  enableInternet = true;

  override onStart() {
    console.log("[CaddieRunner] container started");
  }

  override onStop(reason: unknown) {
    console.log(`[CaddieRunner] container stopped: ${JSON.stringify(reason)}`);
  }
}

interface Env {
  CADDIE_RUNNER: DurableObjectNamespace<CaddieRunner>;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const lane = request.headers.get("x-caddie-lane") ?? "default";
    // Auth is checked inside the container, which is the thing that would act
    // on the request; the Worker only decides which instance gets it.
    return getContainer(env.CADDIE_RUNNER, lane).fetch(request);
  },
};
