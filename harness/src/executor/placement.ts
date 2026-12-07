/**
 * Placement
 *
 * Decides whether a run may be placed on a given executor class, by reading
 * the `requirements` each of its capabilities declares and comparing them to
 * what that executor provides.
 *
 * It also checks the one grant a profile can make that isn't a capability: the
 * `proxyCapabilities` list of MCP servers the container may reach back for
 * (./mcp-proxy.ts). A declaration that cannot be honoured is refused *with a
 * reason*, because the alternative — a grant that quietly produces no tools —
 * is indistinguishable from a profile that never asked.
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
import { MCP_PROXY_CAPABILITY, isProxyableName } from "./mcp-proxy.js";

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
const EPHEMERAL_PROVIDES: readonly CapabilityRequirement[] = [
  "brokered-control",
  // The MCP proxy's stub rides the same poll, so a container can forward
  // `tools/list` and `tools/call` home (./mcp-proxy.ts, MAT-170). What it may
  // forward them *to* is the profile's declaration, checked below — this only
  // says the route exists.
  "brokered-mcp",
];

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

/**
 * A capability a profile declared as proxied, which cannot be proxied, and why.
 *
 * Its own list rather than a `blocked` entry because it is a different kind of
 * mistake: not "this capability needs something the machine lacks" but "this
 * grant cannot be honoured". Refusing it is the point — a declared capability
 * that silently failed to appear is indistinguishable from one never
 * configured, which is the bug MAT-170 set out not to ship.
 */
export interface UnproxyableCapability {
  /** Capability name, as the profile declared it. */
  capability: string;
  /** Why it cannot be proxied, as a sentence. */
  reason: string;
}

export interface PlacementResult {
  /** The executor the run was checked against. */
  executor: ExecutorClass;
  /** False if any capability declares a requirement this executor lacks. */
  placeable: boolean;
  /** Every blocking capability, not just the first. */
  blocked: UnmetRequirement[];
  /** Every `proxyCapabilities` entry that cannot be honoured. */
  unproxyable: UnproxyableCapability[];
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
   * The MCP servers this run's profile declares it may proxy to the
   * orchestrator (`AgentProfile.proxyCapabilities`). Omit — the default, and
   * every profile that says nothing — for none, which proxies nothing.
   *
   * Checked here because the alternative is a grant that quietly does nothing:
   * a declared capability with no declaration file, or a flag-only one, mounts
   * the stub and then offers no tools, and nothing distinguishes that from a
   * profile that never asked. See ./mcp-proxy.ts.
   */
  proxyCapabilities?: string[];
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
  /** Whether the declaration mounts an MCP server at all (vs. flag-only). */
  hasServer: boolean;
}

/** The host needs of one capability declaration, or null if it can't be read. */
async function needsOf(
  capabilitiesDir: string,
  name: string,
  policy: SecretPolicy
): Promise<DeclaredNeeds | null> {
  try {
    const content = await readFile(resolve(capabilitiesDir, `${name}.json`), "utf-8");
    const def = JSON.parse(content) as { requirements?: string[]; server?: unknown };
    return {
      requirements: def.requirements ?? [],
      hostSecrets: hostOnlyRefs(def, policy),
      hasServer: def.server !== undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Why one declared `proxyCapabilities` entry cannot be honoured, or null.
 *
 * Four refusals, and the first two are the security ones:
 *
 * 1. **Proxying only exists for a container.** A `persistent` run has the real
 *    servers mounted; forwarding its own calls to itself is a misconfiguration
 *    worth naming, not a no-op to absorb.
 * 2. **Never the control API.** `reply`, `email-team`, `egress`, `purge` and
 *    `introspect` post to `/api/control`, which already has a channel with its
 *    own deliberately short allowlist (`BROKERED_ACTIONS`). A second, broader
 *    channel to the same API would make that allowlist decorative — so these
 *    are refused even when a profile names them on purpose.
 * 3. **It has to be a real server.** A declaration that can't be read, or one
 *    with no `server` (a flag-only capability like `chrome`), has no
 *    `tools/list` to forward.
 * 4. **Not something already mounted.** A capability both mounted and proxied
 *    would offer the agent two sets of the same tools, one of them a lie about
 *    where it runs.
 */
function unproxyableReason(
  capability: string,
  executor: ExecutorClass,
  mounted: readonly string[],
  needs: DeclaredNeeds | null
): string | null {
  if (!provides(executor, "brokered-mcp") || executor === "persistent") {
    return (
      `proxying forwards MCP calls from a container to this machine, and a ` +
      `"${executor}" run is already on it — mount "${capability}" directly instead`
    );
  }
  if (!isProxyableName(capability)) {
    return `"${capability}" is not a usable capability name`;
  }
  if (needs === null) {
    return `there is no "${capability}.json" capability declaration to proxy`;
  }
  const controlApi = needs.requirements.filter(
    (r) => r === "control-api" || r === "brokered-control"
  );
  if (controlApi.length > 0) {
    return (
      `it posts to the Caddie control API (${controlApi.join(", ")}), which is ` +
      `brokered by its own allowlist and is never proxied — see BROKERED_ACTIONS`
    );
  }
  if (capability === MCP_PROXY_CAPABILITY) {
    return "the proxy cannot proxy itself";
  }
  if (!needs.hasServer) {
    return `"${capability}" has no MCP server, so it has no tools to forward`;
  }
  if (mounted.includes(capability)) {
    return `"${capability}" is also mounted directly on this run, so proxying it would double its tools`;
  }
  return null;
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
    proxyCapabilities = [],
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

  // The profile's proxy grant, checked against the same declarations. Default
  // deny means the common case is an empty list and no work at all.
  const unproxyable: UnproxyableCapability[] = [];
  for (const name of [...new Set(proxyCapabilities)]) {
    const reason = unproxyableReason(
      name,
      executor,
      names,
      await needsOf(capabilitiesDir, name, secretPolicy)
    );
    if (reason) unproxyable.push({ capability: name, reason });
  }

  return {
    executor,
    placeable: blocked.length === 0 && unproxyable.length === 0,
    blocked,
    unproxyable,
    unreadable,
  };
}

/**
 * The refusal for a profile's proxy declaration, on its own.
 *
 * Separate from the capability refusal because the fix is different: this is
 * not "drop the capability or change the executor" but "this grant cannot be
 * honoured, so it was refused rather than silently ignored".
 */
function describeProxyRefusal(result: PlacementResult): string {
  const parts = result.unproxyable.map(
    ({ capability, reason }) => `"${capability}" cannot be proxied: ${reason}`
  );
  return (
    `Refusing to place this run on the "${result.executor}" executor: its ` +
    `profile declares \`proxyCapabilities\` it cannot have — ${parts.join("; ")}. ` +
    `Remove ${result.unproxyable.map((u) => `"${u.capability}"`).join(", ")} ` +
    `from \`proxyCapabilities\`. A capability that would fail to mount is ` +
    `refused here rather than left silently absent.`
  );
}

/**
 * The refusal, as the reason a run failed. Names every blocking capability and
 * what it needs, so the person reading a failed run knows which capability to
 * drop or which executor to ask for — not just that placement failed.
 */
export function describePlacementRefusal(result: PlacementResult): string {
  if (result.blocked.length === 0 && result.unproxyable.length > 0) {
    return describeProxyRefusal(result);
  }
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
    `${result.blocked.map((b) => `"${b.capability}"`).join(", ")} from the profile.` +
    // Both at once: say both, rather than making someone fix one and rediscover
    // the other on the next run.
    (result.unproxyable.length > 0 ? ` Also: ${describeProxyRefusal(result)}` : "")
  );
}
