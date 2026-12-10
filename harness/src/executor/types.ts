/**
 * Executor Classes
 *
 * An install is no longer one machine. Caddie work is placed on one of two
 * **executor classes**, and which one a run may use is decided before the run
 * starts, from what its capabilities declare they need.
 *
 * - `persistent` — the orchestrator machine. Real disk that survives between
 *   runs, a stable egress IP, a long-lived browser profile, the host's own
 *   Chrome and the install's secrets. Everything that needs live local state
 *   stays here permanently. This is the default for every run.
 * - `ephemeral` — a fresh cloud container per run. Stateless work only:
 *   nothing on disk survives, the egress IP varies, and there is no host
 *   browser.
 *
 * The two are not a migration: headed-browser work stays on `persistent`
 * because a restored login session arriving from a different datacenter each
 * run is the canonical bot signature, and because the profile the session
 * lives in would be wiped. See docs/EXECUTORS.md.
 */

/** Where a run executes. */
export type ExecutorClass = "persistent" | "ephemeral";

/** The executor a run gets when neither its profile nor the agent names one. */
export const DEFAULT_EXECUTOR: ExecutorClass = "persistent";

export const EXECUTOR_CLASSES: readonly ExecutorClass[] = ["persistent", "ephemeral"];

/**
 * What a capability needs from the machine it runs on, declared by the
 * capability itself in `harness/capabilities/<name>.json`.
 *
 * These are properties of the *host*, not credentials — a missing credential
 * leaves a capability unmounted (see mcp-resolver.ts) and the run proceeds. An
 * unmet host requirement is different in kind: the capability would mount,
 * hand the agent working-looking tools, and then degrade silently at first use.
 * So it refuses placement instead.
 */
export type CapabilityRequirement =
  /**
   * A browser profile directory that survives between runs. Logged-in sessions
   * live there; a fresh disk each run means signing in again every time, which
   * for the sites this is used on means not at all.
   */
  | "persistent-profile"
  /**
   * The same outbound IP, run after run. A restored session cookie arriving
   * from a different ASN each time is what bot detection looks for.
   */
  | "stable-egress-ip"
  /**
   * The host's own Chrome, with the person's real logins, driven through the
   * browser extension. Nothing in a container reproduces it.
   */
  | "host-browser"
  /**
   * A display to drive a *headed* browser on. A container has headless
   * chromium and nothing to show a window on, which is one of the two reasons
   * a coding session asks the orchestrator for a check (./orchestrator-check.ts).
   * Declared by `browser-clean`, the clean-profile headed browser such a check
   * uses, so no profile can mount it on `ephemeral` and fail at first use.
   */
  | "headed-display"
  /**
   * The Caddie control API — the endpoint every egress tool posts to (`reply`,
   * `email_team`, notifications, `purge_content`, `introspect`). It is
   * unauthenticated and bound to loopback plus the tailnet, so it is reachable
   * from the orchestrator and from nowhere else. A capability that needs it
   * cannot run in a container until the API has per-run authentication and a
   * public address; until then, declaring it is what keeps a cloud run from
   * mounting a `reply` tool that posts into the void.
   */
  | "control-api"
  /**
   * A route to the control API — direct on the orchestrator, or brokered over
   * the dispatcher's own polling channel in a container.
   *
   * The weaker sibling of `control-api`, and the distinction is not about the
   * need but about what we are willing to let a container make the
   * orchestrator do. A capability declaring this one is saying "I post to the
   * control API, and every action I post is on the broker's allowlist"
   * (`BROKERED_ACTIONS` in ./control-broker.ts) — today `reply` and
   * `email_team`, the two whose destination the agent cannot name. A
   * capability that needs `run`, `schedule`, `purge` or `introspect` keeps
   * declaring `control-api` and stays refused in a container, because those
   * are content deletion and arbitrary agent execution.
   *
   * Moving a capability onto this requirement means widening the allowlist to
   * match. See MAT-161.
   */
  | "brokered-control"
  /**
   * A route to the orchestrator's *own* MCP servers, forwarded over the same
   * poll the control broker rides (./mcp-proxy.ts, MAT-170).
   *
   * Declared by exactly one capability — `mcp-proxy`, the stub the container
   * mounts — and never by a capability that does real work. It is not a grant:
   * *which* servers the stub may reach is the profile's `proxyCapabilities`
   * declaration, which defaults to none. This requirement only says "the
   * machine I run on can forward MCP calls home", which a container can and a
   * capability needing its own credentials cannot.
   */
  | "brokered-mcp"
  /**
   * Values the install keeps on the orchestrator — any `${VAR}` a capability
   * references that `harness/secrets.json` does not mark exportable. Not
   * declared by hand: placement derives it from the declaration's own `${VAR}`
   * references, so a capability that gains a credential is covered the day it
   * gains it. See ./secrets.ts.
   */
  | "host-secrets";

/** One-line explanations, used in refusal messages. */
export const REQUIREMENT_DESCRIPTIONS: Record<CapabilityRequirement, string> = {
  "persistent-profile": "a browser profile directory that survives between runs",
  "stable-egress-ip": "a stable outbound IP address",
  "host-browser": "the host machine's own Chrome",
  "headed-display": "a display to run a headed browser on",
  "control-api": "the Caddie control API, which is reachable from the orchestrator only",
  "brokered-control": "a route to the Caddie control API, direct or brokered",
  "brokered-mcp": "a route to the orchestrator's own MCP servers, forwarded over the run's poll",
  "host-secrets": "credentials the install keeps on the orchestrator",
};
