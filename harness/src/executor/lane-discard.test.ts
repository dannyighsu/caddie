/**
 * `discardLaneState` — the orchestrator's half of deleting a closed session's
 * saved disk state (`DELETE /lane/saved-state` on the executor Worker).
 */

import { describe, expect, it } from "vitest";
import { discardLaneState, laneName } from "./remote.js";

function recordingFetch(response: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return response();
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

describe("discardLaneState", () => {
  it("sends an authenticated DELETE naming the lane exactly as runs name it", async () => {
    const { calls, fetchImpl } = recordingFetch(() => Response.json({ deleted: true }));
    const outcome = await discardLaneState({
      endpoint: "https://runner.example.com/",
      token: "executor-token",
      lane: "conv 1/x",
      fetchImpl,
    });
    expect(outcome).toEqual({ discarded: true, deleted: true });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://runner.example.com/lane/saved-state");
    expect(calls[0].init?.method).toBe("DELETE");
    expect(calls[0].init?.headers).toEqual({
      authorization: "Bearer executor-token",
      "x-caddie-lane": laneName("conv 1/x"),
    });
    expect(laneName("conv 1/x")).toBe("conv-1-x");
  });

  it("says when there was nothing saved", async () => {
    const { fetchImpl } = recordingFetch(() => Response.json({ deleted: false }));
    expect(await discardLaneState({ endpoint: "https://r", token: "t", lane: "conv-1", fetchImpl })).toEqual({
      discarded: true,
      deleted: false,
    });
  });

  it("never discards the shared default lane", async () => {
    const { calls, fetchImpl } = recordingFetch(() => Response.json({ deleted: true }));
    for (const lane of ["", "default", "  "]) {
      const outcome = await discardLaneState({ endpoint: "https://r", token: "t", lane, fetchImpl });
      expect(outcome.discarded).toBe(false);
    }
    expect(calls).toHaveLength(0);
  });

  it("reports a refusal or an unreachable executor instead of throwing", async () => {
    const refused = recordingFetch(() => Response.json({ error: "unauthorized" }, { status: 401 }));
    expect(await discardLaneState({ endpoint: "https://r", token: "t", lane: "conv-1", fetchImpl: refused.fetchImpl })).toEqual({
      discarded: false,
      reason: "the executor answered 401 (unauthorized)",
    });

    const down = recordingFetch(() => {
      throw new Error("ECONNREFUSED");
    });
    const outcome = await discardLaneState({ endpoint: "https://r", token: "t", lane: "conv-1", fetchImpl: down.fetchImpl });
    expect(outcome).toEqual({ discarded: false, reason: "the executor could not be reached: ECONNREFUSED" });
  });
});
