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

/**
 * What each executor class provides.
 *
 * `persistent` is the orchestrator machine itself, so it satisfies every
 * requirement by construction — including one this table has never heard of,
 * which is why it isn't enumerated here. `ephemeral` is a fresh container with
 * no stable identity, and provides none of them. Shipping browser profile state
 * to containers and dedicated egress IPs are both out of scope by decision, so
 * this list is empty on purpose rather than pending.
 */
const EPHEMERAL_PROVIDES: readonly CapabilityRequirement[] = [];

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
}

/** Just the requirements of one capability declaration. */
async function requirementsOf(
  capabilitiesDir: string,
  name: string
): Promise<string[] | null> {
  try {
    const content = await readFile(resolve(capabilitiesDir, `${name}.json`), "utf-8");
    const def = JSON.parse(content) as { requirements?: string[] };
    return def.requirements ?? [];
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
  const { capabilities, enableChrome, executor, capabilitiesDir } = query;

  const names = [...new Set(capabilities)];
  if (enableChrome && !names.includes("chrome")) names.push("chrome");

  const blocked: UnmetRequirement[] = [];
  const unreadable: string[] = [];

  for (const name of names) {
    const requirements = await requirementsOf(capabilitiesDir, name);
    if (requirements === null) {
      unreadable.push(name);
      continue;
    }
    const unmet = requirements.filter((r) => !provides(executor, r));
    if (unmet.length > 0) blocked.push({ capability: name, unmet });
  }

  return { executor, placeable: blocked.length === 0, blocked, unreadable };
}

/**
 * The refusal, as the reason a run failed. Names every blocking capability and
 * what it needs, so the person reading a failed run knows which capability to
 * drop or which executor to ask for — not just that placement failed.
 */
export function describePlacementRefusal(result: PlacementResult): string {
  const parts = result.blocked.map(({ capability, unmet }) => {
    const needs = unmet
      .map((r) => REQUIREMENT_DESCRIPTIONS[r as CapabilityRequirement] ?? r)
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
