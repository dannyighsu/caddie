import { describe, it, expect, vi } from "vitest";
import * as fs from "fs/promises";
import {
  isAllowed,
  filterCapabilitiesByPolicy,
  resolveGrant,
  loadPermissions,
  BASE_TOOLS_KEY,
  type PermissionPolicy,
} from "./permissions.js";

vi.mock("fs/promises");

const policy: PermissionPolicy = {
  team: {
    admin: { notion: true, egress: true, tofu: true, "base-tools": true },
    user: { notion: true, egress: true, "base-tools": true },
  },
  guest: {
    admin: {},
    user: {},
  },
};

describe("isAllowed (default-deny on both axes)", () => {
  it("grants explicitly-true keys", () => {
    expect(isAllowed(policy, "team", "user", "notion")).toBe(true);
    expect(isAllowed(policy, "team", "user", BASE_TOOLS_KEY)).toBe(true);
  });

  it("denies keys not present for the (tier, grant) pair", () => {
    expect(isAllowed(policy, "team", "user", "browser")).toBe(false);
  });

  it("separates the axes: a key granted to admin is denied to user", () => {
    expect(isAllowed(policy, "team", "admin", "tofu")).toBe(true);
    expect(isAllowed(policy, "team", "user", "tofu")).toBe(false);
  });

  it("denies everything for a tier whose grants are empty (guest = default-deny)", () => {
    expect(isAllowed(policy, "guest", "user", "notion")).toBe(false);
    expect(isAllowed(policy, "guest", "admin", BASE_TOOLS_KEY)).toBe(false);
  });

  it("denies unknown tiers and unknown grants", () => {
    expect(isAllowed(policy, "owner" as never, "user", "notion")).toBe(false);
    expect(isAllowed(policy, "team", "superuser" as never, "notion")).toBe(false);
  });
});

describe("resolveGrant", () => {
  it("defaults to user when nothing is declared", () => {
    expect(resolveGrant(undefined, "team")).toBe("user");
    expect(resolveGrant(undefined, "guest")).toBe("user");
  });

  it("honours a declared admin grant on team trust", () => {
    expect(resolveGrant("admin", "team")).toBe("admin");
  });

  it("clamps a declared admin grant down to user on anything but team trust", () => {
    expect(resolveGrant("admin", "guest")).toBe("user");
    expect(resolveGrant("admin", "anonymous" as never)).toBe("user");
  });

  it("leaves a declared user grant alone", () => {
    expect(resolveGrant("user", "team")).toBe("user");
    expect(resolveGrant("user", "guest")).toBe("user");
  });
});

describe("filterCapabilitiesByPolicy", () => {
  it("keeps granted capabilities and drops denied ones", () => {
    const r = filterCapabilitiesByPolicy(["notion", "browser", "egress"], policy, "team", "user");
    expect(r.kept).toEqual(["notion", "egress"]);
    expect(r.dropped).toEqual(["browser"]);
  });

  it("filters by grant as well as tier", () => {
    const r = filterCapabilitiesByPolicy(["notion", "tofu"], policy, "team", "user");
    expect(r.kept).toEqual(["notion"]);
    expect(r.dropped).toEqual(["tofu"]);

    const admin = filterCapabilitiesByPolicy(["notion", "tofu"], policy, "team", "admin");
    expect(admin.kept).toEqual(["notion", "tofu"]);
    expect(admin.dropped).toEqual([]);
  });

  it("drops everything for guest", () => {
    const r = filterCapabilitiesByPolicy(["notion", "egress"], policy, "guest", "user");
    expect(r.kept).toEqual([]);
    expect(r.dropped).toEqual(["notion", "egress"]);
  });
});

describe("loadPermissions", () => {
  it("reads and parses permissions.json from harnessRoot", async () => {
    vi.mocked(fs.readFile).mockResolvedValueOnce(JSON.stringify(policy) as never);
    const loaded = await loadPermissions("/harness");
    expect(loaded).toEqual(policy);
    expect(fs.readFile).toHaveBeenCalledWith(
      expect.stringContaining("permissions.json"),
      "utf-8",
    );
  });
});
