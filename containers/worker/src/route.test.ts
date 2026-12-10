/**
 * The Worker's front door picks the preview path by hostname, and only for
 * preview hostnames. Every other host on the same zone — `staging`, `www`, the
 * apex — must fall through to the executor route (and its bearer check), never
 * reach the preview path's "no such preview" page.
 *
 * Neither path needs a container here: the preview path stops at the Access
 * configuration check, and the executor path at the bearer token.
 */

import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("@cloudflare/containers", () => ({
  Container: class {},
  ContainerProxy: class {},
  getContainer: () => {
    throw new Error("nothing in this test may reach a container");
  },
}));

const ZONE = "example.com";
const ID = "abcdefghijklmnopqrstuvwxyz";
const env = { PREVIEW_HOST_SUFFIX: `-preview.${ZONE}`, EXECUTOR_TOKEN: "executor-token" };

async function get(host: string) {
  const { default: worker } = await import("./index");
  return worker.fetch(new Request(`https://${host}/`, { headers: { host } }), env as never);
}

describe("the Worker's hostname routing", () => {
  it("sends <id>-preview.<zone> to the preview path", async () => {
    for (const host of [`${ID}-preview.${ZONE}`, `${ID}-preview.${ZONE}.`, `not-an-id-preview.${ZONE}`]) {
      const res = await get(host);
      expect(res.status, host).toBe(503);
      expect(await res.text(), host).toContain("Previews aren&#39;t configured");
    }
  });

  it("sends every other host on the zone to the executor route", async () => {
    for (const host of [ZONE, `www.${ZONE}`, `staging.${ZONE}`, `foo.bar.${ZONE}`, `a.${ID}-preview.${ZONE}`, `${ID}.preview.${ZONE}`]) {
      const res = await get(host);
      expect(res.status, host).toBe(401);
      expect(await res.json(), host).toEqual({ error: "unauthorized" });
    }
  });
});
