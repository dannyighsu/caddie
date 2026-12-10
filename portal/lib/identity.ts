/**
 * Channel-agnostic identity types.
 *
 * Each channel handler (email, Slack, Telegram, ...) resolves the inbound
 * sender to a ResolvedIdentity at the boundary, then passes it as a trusted
 * field into the shared messaging handler. Downstream code reads only this
 * field — never raw channel data — to decide trust.
 *
 * Who counts as a team member comes from the roster (the `team_members`
 * table), so each instance names its own people. See lib/team.ts.
 */

import { teamMember, teamMemberLabel, teamOwner } from "@caddie/harness";
import { teamRoster } from "./team.ts";

/**
 * A team member's stable id, from the roster. A plain
 * string rather than a union: the people differ per instance, so membership is
 * validated against the loaded roster at runtime, not by the type system.
 */
export type UserId = string;

export type Channel = "email" | "slack" | "telegram" | "linear" | "portal";

export type ResolvedIdentity =
  | {
      kind: "authenticated";
      userId: UserId;
      channel: Channel;
      /** Original channel-specific sender, kept for tracing and replies. */
      rawSender: string;
      /**
       * Set when the words are not the team member's own but the orchestrator
       * agent's, sent on their behalf into a coding session (`message_session`,
       * ./session-message). Trust is unchanged — still the member's `team` tier,
       * which is what lets the turn resume the session's transcript — but the
       * session is told who actually wrote it, in the prompt and in history.
       */
      via?: "orchestrator";
    }
  | {
      kind: "guest";
      channel: Channel;
      rawSender: string;
    };

/** Trust tier matching the harness `TrustTier` type (kept independent to avoid cross-package imports). */
export type TrustTier = "team" | "guest";

export function toTrustTier(identity: ResolvedIdentity): TrustTier {
  return identity.kind === "authenticated" ? "team" : "guest";
}

const CHANNEL_LABELS: Record<Channel, string> = {
  email: "email",
  slack: "Slack",
  telegram: "Telegram",
  linear: "Linear",
  portal: "the control portal",
};

/**
 * Human-readable identity string for the persona context. Intentionally omits
 * the rawSender — that's attacker-controlled for guests and we don't want it in
 * the system prompt where it could carry prompt-injection payloads.
 */
export function describeSender(identity: ResolvedIdentity): string {
  if (identity.kind === "authenticated" && identity.via === "orchestrator") {
    // Before the portal branch: the orchestrator relays on the portal owner's
    // identity, and "team owner, via the control portal" would say the person
    // typed it.
    return `the orchestrator agent, on behalf of ${teamMemberLabel(teamRoster(), identity.userId)} (team member)`;
  }
  if (identity.channel === "portal") {
    // The portal doesn't verify a specific person — access is gated by the
    // network boundary (localhost/tailnet). So we say "owner", not "verified".
    return identity.kind === "authenticated"
      ? `${teamMemberLabel(teamRoster(), identity.userId)} (team owner, via the control portal)`
      : "owner (via the control portal)";
  }
  const via = CHANNEL_LABELS[identity.channel];
  if (identity.kind === "authenticated") {
    return `${teamMemberLabel(teamRoster(), identity.userId)} (team member, verified via ${via})`;
  }
  return `unverified sender (guest, via ${via})`;
}

/**
 * Run identity bundle (trust + sender + origin) passed into `launcher.launch`.
 * Mirrors the harness `RunIdentity` shape; kept structurally compatible so we
 * avoid a cross-package type import here.
 */
export interface RunIdentity {
  trustTier: TrustTier;
  senderIdentity: string;
  originChannel: string;
}

/** Derive the run identity from a resolved sender identity. */
export function toRunIdentity(identity: ResolvedIdentity): RunIdentity {
  return {
    trustTier: toTrustTier(identity),
    senderIdentity: describeSender(identity),
    originChannel: identity.channel,
  };
}

/** Identity for a run initiated from the control portal by a team owner. */
export function portalIdentity(userId: UserId): ResolvedIdentity {
  return { kind: "authenticated", userId, channel: "portal", rawSender: "control-portal" };
}

/**
 * Identity for a message the orchestrator agent sends into a coding session
 * (`message_session`). The same identity `open_session` gives a session's first
 * turn — `portalIdentity`, so the same `team` tier and nothing more — marked as
 * the orchestrator's words rather than the member's own.
 */
export function orchestratorIdentity(userId: UserId): ResolvedIdentity {
  return { kind: "authenticated", userId, channel: "portal", rawSender: "control-portal", via: "orchestrator" };
}

/**
 * Owner attributed to portal runs when the selector hasn't set one: the
 * roster's owner. Empty string on an unconfigured instance — portal
 * runs are still team-trust (the network boundary gates them), they just have
 * no one to attribute to.
 */
export function defaultPortalOwner(): UserId {
  return teamOwner(teamRoster())?.id ?? "";
}

/**
 * Validate a portal-owner cookie against the roster, falling back to the owner.
 * A cookie naming someone no longer on the roster is not honored.
 */
export function parsePortalOwner(value: string | undefined | null): UserId {
  return value && teamMember(teamRoster(), value) ? value : defaultPortalOwner();
}
