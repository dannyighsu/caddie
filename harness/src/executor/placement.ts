/**
 * Placement
 *
 * Decides whether a run may be placed on a given executor class, by reading
 * the `requirements` each of its capabilities declares and comparing them to
 * what that executor provides.
 *
 * This is the whole safety mechanism of the persistent/ephemeral split. A run
 * that needs the browser profile or the host's Chrome fails *here*, before the
 * agent process starts, with a reason naming the capability and what it needs
 * — rather than mounting a browser that quietly works worse in a container and
 * failing somewhere in the middle of a turn.
 *
 * Nothing here reads a capability's credentials or mounts anything; it only
 * loads the declaration files. Deliberately free of launcher state so an
 * out-of-process dispatcher (which has the capability list but not a launcher)
 * can call it before it chooses a container.
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import {
  type CapabilityRequirement,
  type ExecutorClass,
  REQUIREMENT_DESCRIPTIONS,
} from "./types.js";
import { DENY_ALL_POLICY, hostOnlyRefs, type SecretPolicy } from "./secrets.js";

/**
 * What each executor class provides.
 *
 * `persistent` is the orchestrator machine itself, so it satisfies every
 * requirement by construction — including one this table has never heard of,
 * which is why it isn't enumerated here. `ephemeral` is a fresh container with
 * no stable identity, so it provides only what something has been built to
 * provide for it.
 *
 * `brokered-control` is the one such thing: a container reaches the control API
 * over the dispatcher's own poll, so a capability that posts only brokered
 * actions is placeable there (./control-broker.ts, MAT-161). `control-api`
 * itself is deliberately *not* here — the unauthenticated loopback API is still
 * reachable from the orchestrator and nowhere else, and the capabilities that
 * need more than the broker's allowlist stay refused.
 *
 * Shipping browser profile state to containers and dedicated egress IPs remain
 * out of scope by decision rather than pending.
 */
const EPHEMERAL_PROVIDES: readonly CapabilityRequirement[] = ["brokered-control"];

/** Whether an executor class satisfies one requirement. */
export function provides(executor: ExecutorClass, requirement: string): boolean {
  if (executor === "persistent") return true;
  return EPHEMERAL_PROVIDES.includes(requirement as CapabilityRequirement);
}

/** A capability that cannot run on the requested executor. */
export interface UnmetRequirement {
  /** Capability name, as named in the capabilities directory. */
  capability: string;
  /** The requirements this executor does not provide. */
  unmet: string[];
  /**
   * The `${VAR}` names behind a `host-secrets` entry — the specific values the
   * install keeps on the orchestrator that this capability references. Named in
   * the refusal because "notion needs credentials the install keeps on the
   * orchestrator" is only actionable once you know it's `NOTION_INTERNAL_TOKEN`.
   */
  hostSecrets?: string[];
}

export interface PlacementResult {
  /** The executor the run was checked against. */
  executor: ExecutorClass;
  /** False if any capability declares a requirement this executor lacks. */
  placeable: boolean;
  /** Every blocking capability, not just the first. */
  blocked: UnmetRequirement[];
  /**
   * Capability declarations that could not be read. Not a placement failure:
   * the resolver warns and leaves them unmounted, so a run isn't refused for a
   * file that was never going to load.
   */
  unreadable: string[];
}

export interface PlacementQuery {
  /** The run's effective capability names (after profile adjustment). */
  capabilities: string[];
  /**
   * The run's effective `enableChrome`. Chrome can be switched on by the flag
   * alone, without `chrome` in the capability list (see the launcher), so its
   * requirements have to be checked on the flag too — otherwise the one
   * capability that nothing in a container reproduces is also the one that
   * slips through.
   */
  enableChrome?: boolean;
  /** Where the run wants to execute. */
  executor: ExecutorClass;
  /** Directory holding `<capability>.json` declarations. */
  capabilitiesDir: string;
  /**
   * Which values may leave the machine (`harness/secrets.json`). Omit for
   * deny-all: a caller that doesn't load the policy gets the fail-closed
   * answer, which for an ephemeral run means "anything with a credential stays
   * home".
   */
  secretPolicy?: SecretPolicy;
}

/** What one capability declaration needs from its host. */
interface DeclaredNeeds {
  /** The `requirements` the capability declares for itself. */
  requirements: string[];
  /**
   * `${VAR}` references the policy doesn't mark exportable. Derived, not
   * declared — see secrets.ts.
   */
  hostSecrets: string[];
}

/** The host needs of one capability declaration, or null if it can't be read. */
async function needsOf(
  capabilitiesDir: string,
  name: string,
  policy: SecretPolicy
): Promise<DeclaredNeeds | null> {
  try {
    const content = await readFile(resolve(capabilitiesDir, `${name}.json`), "utf-8");
    const def = JSON.parse(content) as { requirements?: string[] };
    return {
      requirements: def.requirements ?? [],
      hostSecrets: hostOnlyRefs(def, policy),
    };
  } catch {
    return null;
  }
}

/**
 * Check a run's capabilities against an executor class.
 *
 * A `persistent` run is always placeable, so the common path costs nothing
 * beyond the declaration reads.
 */
export async function checkPlacement(query: PlacementQuery): Promise<PlacementResult> {
  const {
    capabilities,
    enableChrome,
    executor,
    capabilitiesDir,
    secretPolicy = DENY_ALL_POLICY,
  } = query;

  const names = [...new Set(capabilities)];
  if (enableChrome && !names.includes("chrome")) names.push("chrome");

  const blocked: UnmetRequirement[] = [];
  const unreadable: string[] = [];

  for (const name of names) {
    const needs = await needsOf(capabilitiesDir, name, secretPolicy);
    if (needs === null) {
      unreadable.push(name);
      continue;
    }
    const unmet = needs.requirements.filter((r) => !provides(executor, r));
    // A credential that can't leave the machine is the same kind of blocker as
    // a declared requirement — the capability would mount with an empty value
    // and fail at first tool use — so it joins the same list rather than
    // getting its own failure path.
    const hostSecrets = provides(executor, "host-secrets") ? [] : needs.hostSecrets;
    if (hostSecrets.length > 0 && !unmet.includes("host-secrets")) unmet.push("host-secrets");
    if (unmet.length > 0) {
      blocked.push({
        capability: name,
        unmet,
        ...(hostSecrets.length > 0 ? { hostSecrets } : {}),
      });
    }
  }

  return { executor, placeable: blocked.length === 0, blocked, unreadable };
}

/**
 * The refusal, as the reason a run failed. Names every blocking capability and
 * what it needs, so the person reading a failed run knows which capability to
 * drop or which executor to ask for — not just that placement failed.
 */
export function describePlacementRefusal(result: PlacementResult): string {
  const parts = result.blocked.map(({ capability, unmet, hostSecrets }) => {
    const needs = unmet
      .map((r) => {
        const described = REQUIREMENT_DESCRIPTIONS[r as CapabilityRequirement] ?? r;
        return r === "host-secrets" && hostSecrets?.length
          ? `${described} (${hostSecrets.join(", ")})`
          : described;
      })
      .join(" and ");
    return `"${capability}" needs ${needs}`;
  });
  return (
    `Refusing to place this run on the "${result.executor}" executor: ` +
    `${parts.join("; ")}. ` +
    `Run it on the "persistent" executor, or drop ` +
    `${result.blocked.map((b) => `"${b.capability}"`).join(", ")} from the profile.`
  );
}
