/**
 * The orchestrator's `DELETE /lane/saved-state` (./index.ts): behind the bearer
 * token like every executor route, answered from R2 without reaching a
 * container, and keyed by the Durable Object id the lane name derives — the
 * same id `ctx.containerId` gives the container's own saves.
 */

import { describe, expect, it, vi } from "vitest";
import { laneClosedKey, laneStateKey } from "./lane-state";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("@cloudflare/containers", () => ({
  Container: class {},
  ContainerProxy: class {},
  getContainer: () => {
    throw new Error("discarding lane state must not reach a container");
  },
}));

/** A stand-in Durable Object namespace: the id of a name is a stable 64-hex string. */
const runner = {
  idFromName: (name: string) => ({
    toString: () => [...name].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("").padEnd(64, "0").slice(0, 64),
  }),
};
const idOf = (name: string) => runner.idFromName(name).toString();

function bucket() {
  const objects = new Map<string, string>();
  return {
    objects,
    head: async (key: string) => (objects.has(key) ? { size: objects.get(key)!.length } : null),
    put: async (key: string, value: string) => {
      objects.set(key, value);
    },
    delete: async (key: string) => {
      objects.delete(key);
    },
  };
}

async function send(
  env: Record<string, unknown>,
  init: { method?: string; lane?: string; token?: string } = {}
) {
  const { default: worker } = await import("./index");
  const headers: Record<string, string> = { host: "runner.example.com" };
  if (init.token !== undefined) headers.authorization = `Bearer ${init.token}`;
  if (init.lane !== undefined) headers["x-caddie-lane"] = init.lane;
  return worker.fetch(
    new Request("https://runner.example.com/lane/saved-state", { method: init.method ?? "DELETE", headers }),
    env as never
  );
}

const LANE = "6f1c2b4e-1111-4222";

describe("DELETE /lane/saved-state", () => {
  it("refuses without the executor token, and deletes nothing", async () => {
    const r2 = bucket();
    r2.objects.set(laneStateKey(idOf(LANE)), "archive");
    const env = { EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner, LANE_STATE: r2 };
    expect((await send(env, { lane: LANE })).status).toBe(401);
    expect((await send(env, { lane: LANE, token: "wrong" })).status).toBe(401);
    expect(r2.objects.has(laneStateKey(idOf(LANE)))).toBe(true);
  });

  it("deletes the named lane's archive under the id its container saves with, and marks it closed", async () => {
    const r2 = bucket();
    r2.objects.set(laneStateKey(idOf(LANE)), "archive");
    r2.objects.set(laneStateKey(idOf("another-lane")), "someone else's");
    const env = { EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner, LANE_STATE: r2 };

    const res = await send(env, { lane: LANE, token: "executor-token" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: true });
    expect(r2.objects.has(laneStateKey(idOf(LANE)))).toBe(false);
    expect(r2.objects.has(laneClosedKey(idOf(LANE)))).toBe(true);
    expect(r2.objects.get(laneStateKey(idOf("another-lane")))).toBe("someone else's");
  });

  it("needs a named lane, and never the shared default one", async () => {
    const env = { EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner, LANE_STATE: bucket() };
    expect((await send(env, { token: "executor-token" })).status).toBe(400);
    expect((await send(env, { lane: "default", token: "executor-token" })).status).toBe(400);
  });

  it("answers only DELETE", async () => {
    const env = { EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner, LANE_STATE: bucket() };
    const res = await send(env, { method: "GET", lane: LANE, token: "executor-token" });
    expect(res.status).toBe(405);
  });

  it("is a 503 on an install without the bucket, and a 502 when R2 fails", async () => {
    expect(
      (await send({ EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner }, { lane: LANE, token: "executor-token" }))
        .status
    ).toBe(503);
    const broken = { ...bucket(), put: async () => Promise.reject(new Error("R2 is down")) };
    const res = await send(
      { EXECUTOR_TOKEN: "executor-token", CADDIE_RUNNER: runner, LANE_STATE: broken },
      { lane: LANE, token: "executor-token" }
    );
    expect(res.status).toBe(502);
  });
});
