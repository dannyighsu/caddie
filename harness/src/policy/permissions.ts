/**
 * Permission Policy
 *
 * Single source of truth for what each agent run may do. Loaded from
 * `harness/permissions.json`, keyed on two independent axes:
 *
 *     trust tier -> grant -> permission key -> allowed
 *
 * - **Trust tier** (`team` | `guest`) answers *who is asking*. Resolved at the
 *   channel auth gate from the sender's verified identity, never from message
 *   content.
 * - **Grant** (`admin` | `user`) answers *what may this run touch*. Declared by
 *   the job or profile being run, not by the sender.
 *
 * The effective permission is the intersection: a key has to be `true` under
 * the run's tier *and* its grant. Keeping them apart is the point — folding the
 * grant into the tier would make a run admin-privileged merely because the
 * sender happened to be a team member.
 *
 * Permission keys are capability names (see harness/capabilities/) plus the
 * synthetic `base-tools` key, which governs the built-in agent tools
 * (Bash, Read, Write, Edit, WebFetch, ...).
 *
 * DEFAULT-DENY: any (tier, grant, key) not explicitly `true` is denied. A new
 * capability is therefore off for everyone until granted, and guests — who have
 * no grants — get nothing.
 *
 * See docs/PERMISSIONS.md.
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import { DEFAULT_GRANT, type Grant, type TrustTier } from "../agent/types.js";

/** Governs the built-in agent tool set (Bash, Read, Write, Edit, ...). */
export const BASE_TOOLS_KEY = "base-tools";

/** tier -> grant -> (permission key -> allowed). Absent or false ⇒ denied. */
export type PermissionPolicy = Record<string, Record<string, Record<string, boolean>>>;

/** Load the permission policy from `<harnessRoot>/permissions.json`. */
export async function loadPermissions(harnessRoot: string): Promise<PermissionPolicy> {
  const filePath = resolve(harnessRoot, "permissions.json");
  return JSON.parse(await readFile(filePath, "utf-8")) as PermissionPolicy;
}

/**
 * The grant a run actually carries: what the profile (or the agent) declared,
 * clamped by trust.
 *
 * An `admin` grant is only ever honoured on a `team`-trust run. Anything else —
 * a guest run, an unknown tier — is clamped to `user`, so an inbound message
 * from outside the team can never reach infrastructure even if the profile it
 * lands on declares `admin`. A declared grant is a ceiling the job asks for,
 * not a promotion.
 */
export function resolveGrant(declared: Grant | undefined, tier: TrustTier): Grant {
  const grant = declared ?? DEFAULT_GRANT;
  return tier === "team" ? grant : DEFAULT_GRANT;
}

/**
 * Whether `(tier, grant)` is granted `key`. Default-deny: anything not
 * explicitly `true` is denied, including unknown tiers, grants and keys.
 */
export function isAllowed(
  policy: PermissionPolicy,
  tier: TrustTier,
  grant: Grant,
  key: string
): boolean {
  return policy[tier]?.[grant]?.[key] === true;
}

export interface CapabilityFilterResult {
  /** Capability names granted to this (tier, grant). */
  kept: string[];
  /** Capability names denied to this (tier, grant). */
  dropped: string[];
}

/**
 * Filter an agent's declared capability names by the policy for `(tier, grant)`.
 * A capability is kept only if explicitly granted (default-deny).
 */
export function filterCapabilitiesByPolicy(
  capabilityNames: string[],
  policy: PermissionPolicy,
  tier: TrustTier,
  grant: Grant
): CapabilityFilterResult {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const name of capabilityNames) {
    if (isAllowed(policy, tier, grant, name)) kept.push(name);
    else dropped.push(name);
  }
  return { kept, dropped };
}
