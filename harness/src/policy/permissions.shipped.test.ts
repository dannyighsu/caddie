/**
 * Guards the *shipped* `harness/permissions.json` against the loader that reads
 * it. The loader keys on `tier -> grant -> key` and is default-deny, so a file
 * left in the older `tier -> key` shape denies every capability on every run,
 * silently and at launch rather than at parse time. These tests are the thing
 * that catches that before a pull, not after one.
 */

import { describe, expect, it } from "vitest";
import { readFile, readdir } from "fs/promises";
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import { BASE_TOOLS_KEY, isAllowed, type PermissionPolicy } from "./permissions.js";
import type { Grant, TrustTier } from "../agent/types.js";

const TRUST_TIERS: TrustTier[] = ["team", "guest"];
const GRANTS: Grant[] = ["admin", "user"];

const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function shippedPolicy(): Promise<PermissionPolicy> {
  const raw = await readFile(resolve(HARNESS_ROOT, "permissions.json"), "utf-8");
  return JSON.parse(raw) as PermissionPolicy;
}

async function capabilityNames(): Promise<string[]> {
  const files = await readdir(resolve(HARNESS_ROOT, "capabilities"));
  return files.filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
}

/** Permission keys in a block, ignoring the `_doc` annotations. */
function keysOf(block: Record<string, unknown>): string[] {
  return Object.keys(block).filter((k) => k !== "_doc");
}

describe("shipped permissions.json", () => {
  it("is keyed tier -> grant -> key, not tier -> key", async () => {
    const policy = await shippedPolicy();
    for (const tier of TRUST_TIERS) {
      const tierBlock = policy[tier];
      expect(tierBlock, `missing tier '${tier}'`).toBeDefined();
      expect(keysOf(tierBlock as Record<string, unknown>).sort()).toEqual([...GRANTS].sort());
      for (const grant of GRANTS) {
        expect(typeof policy[tier]?.[grant], `${tier}.${grant} must be a block`).toBe("object");
      }
    }
  });

  it("decides every capability, plus base-tools, for every (tier, grant)", async () => {
    const policy = await shippedPolicy();
    const expected = [...(await capabilityNames()), BASE_TOOLS_KEY].sort();
    for (const tier of TRUST_TIERS) {
      for (const grant of GRANTS) {
        const block = policy[tier]?.[grant] as Record<string, unknown>;
        expect(keysOf(block).sort(), `${tier}.${grant} key set`).toEqual(expected);
        for (const key of expected) {
          expect(typeof block[key], `${tier}.${grant}.${key}`).toBe("boolean");
        }
      }
    }
  });

  it("grants a team run its capabilities under both grants", async () => {
    const policy = await shippedPolicy();
    for (const grant of GRANTS) {
      expect(isAllowed(policy, "team", grant, BASE_TOOLS_KEY)).toBe(true);
      expect(isAllowed(policy, "team", grant, "reply")).toBe(true);
    }
  });

  it("keeps guest clamped: no base-tools, and admin identical to user", async () => {
    const policy = await shippedPolicy();
    for (const grant of GRANTS) {
      expect(isAllowed(policy, "guest", grant, BASE_TOOLS_KEY)).toBe(false);
    }
    // resolveGrant() clamps every guest run to 'user', so the guest 'admin'
    // block exists only to keep the grid total — it must never say more.
    const guestAdmin = policy.guest?.admin as Record<string, unknown>;
    const guestUser = policy.guest?.user as Record<string, unknown>;
    for (const key of keysOf(guestUser)) {
      expect(guestAdmin[key], `guest.admin.${key} must match guest.user.${key}`).toBe(
        guestUser[key],
      );
    }
  });
});
