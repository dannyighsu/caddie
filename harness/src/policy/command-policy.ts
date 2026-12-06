/**
 * Command Policy
 *
 * The second half of the permission grid. `permissions.ts` answers *which
 * tools* a run gets; this module answers *which commands* it may run with the
 * Bash tool it was given.
 *
 * It exists because `base-tools: true` is a superset: Bash can reach anything
 * on the box, so tool-level gating can't distinguish an `admin` run from a
 * `user` one. `--disallowedTools` is no help either — it removes a tool
 * wholesale rather than narrowing it. A command-level ruleset is the only thing
 * that makes the grant axis mean anything (MAT-151).
 *
 * ## How it is enforced
 *
 * The run is no longer launched with `--dangerously-skip-permissions`. It gets
 * `--permission-mode auto` plus `--permission-prompts none`, and this policy as
 * a declarative `permissions` ruleset via `--settings`:
 *
 * - **deny** — refused outright, before the classifier sees it. Deny beats
 *   everything, including an approval.
 * - **ask** — would prompt a human. Under `--permission-prompts none` nobody is
 *   there to answer, so it comes back to the agent as a denial *it can report*.
 *   That is the escalation path: the agent surfaces the exact command and why it
 *   stopped, a human answers on the thread, and the approval is replayed into
 *   the resumed session as an `allow` rule (see `approvedCommands`).
 * - **allow** — auto-approved without consulting the classifier.
 * - anything unlisted — the `auto` mode classifier decides.
 *
 * Precedence is by effect, not by position: **deny > ask > allow**. So lifting
 * an escalation means removing the rule from `ask`, not merely adding it to
 * `allow` — see `commandPolicyFor`.
 *
 * ## What this is and is not
 *
 * It is a narrowing of a tool the run already has, and it is worth having: the
 * credential-minting commands below are the privilege-escalation primitive, and
 * they are now refused on every grant.
 *
 * It is **not** a security boundary. Rule matching is on the command's leading
 * text, so the same call reached another way — inside a shell script, behind a
 * variable, through a wrapper, in a language runtime — does not match. And the
 * `auto` classifier is a judgement made inside the same process untrusted
 * content reaches, not a boundary around it. The boundary has to come from IAM:
 * short-lived credentials assumed per grant, a permission boundary on the role,
 * and state locking. See docs/PERMISSIONS.md.
 */

import type { Grant } from "../agent/types.js";

/** Claude Code's permission modes (`--permission-mode`). */
export type PermissionMode =
  | "acceptEdits"
  | "auto"
  | "bypassPermissions"
  | "manual"
  | "dontAsk"
  | "plan";

/**
 * A run's command ruleset. Rule strings are in Claude Code's permission-rule
 * syntax — `Bash(tofu apply:*)` matches a Bash command starting with
 * `tofu apply`; a bare tool name like `Read` matches every use of that tool.
 */
export interface CommandPolicy {
  /** The permission mode the run is launched in. */
  mode: PermissionMode;
  /** Auto-approved, without consulting the classifier. */
  allow: string[];
  /** Would prompt a human; with nobody to prompt, returned to the agent as a reportable denial. */
  ask: string[];
  /** Refused outright. Outranks `allow` and `ask`. */
  deny: string[];
}

/** Wrap a command prefix as a Bash permission rule. */
export function bashRule(commandPrefix: string): string {
  return `Bash(${commandPrefix}:*)`;
}

/**
 * The command prefix inside a Bash rule, or `null` if the rule isn't one.
 *
 * `Bash(tofu apply:*)` → `tofu apply`. Rules naming a tool rather than a
 * command (`Read`, `mcp__linear`) return `null`: a runtime that expresses
 * command rules in its own syntax needs to know which rules it can translate
 * and which it can't.
 */
export function parseBashRule(rule: string): string | null {
  const match = /^Bash\((.+):\*\)$/.exec(rule);
  return match ? match[1] : null;
}

/**
 * Minting or rewriting credentials, on every grant, approval or no approval.
 *
 * This is the escalation primitive the grant axis exists to contain: a run that
 * can mint an access key can mint one that outlives its grant and sits outside
 * the permission model entirely. An `admin` run is still an agent run, so this
 * stays denied for it too — a human does this by hand or not at all.
 *
 * Note `AdministratorAccess` is not meaningfully narrower than root here: it
 * carries full IAM, including detaching its own permission boundary. "We use an
 * admin credential, not root" is not what keeps these commands out of a run.
 */
export const CREDENTIAL_DENY: readonly string[] = [
  // Minting a principal or a long-lived credential for one
  "aws iam create-access-key",
  "aws iam create-user",
  "aws iam create-login-profile",
  "aws iam update-login-profile",
  "aws iam create-service-specific-credential",
  "aws iam create-saml-provider",
  "aws iam create-open-id-connect-provider",
  "aws sts get-session-token",
  "aws sts get-federation-token",
  // Widening what a principal may do, or removing what bounds it
  "aws iam attach-user-policy",
  "aws iam attach-role-policy",
  "aws iam attach-group-policy",
  "aws iam put-user-policy",
  "aws iam put-role-policy",
  "aws iam put-group-policy",
  "aws iam put-user-permissions-boundary",
  "aws iam put-role-permissions-boundary",
  "aws iam delete-user-permissions-boundary",
  "aws iam delete-role-permissions-boundary",
  "aws iam update-assume-role-policy",
  "aws iam create-policy-version",
  "aws iam set-default-policy-version",
  // Writing credentials into the run's own profile, where later commands pick
  // them up without naming them
  "aws configure set",
  // Handing the run's git identity to something else
  "gh auth token",
  "gh auth refresh",
  "gh auth login",
].map(bashRule);

/**
 * Infrastructure writes: OpenTofu/Terraform commands that change real state.
 *
 * Under `admin` these are `ask` — the agent runs `plan`, a human approves
 * `apply`. Under `user` they are `deny`: a `user` run gets no cloud write at
 * all, and no answer on a thread promotes it.
 */
export const INFRA_MUTATION: readonly string[] = [
  "tofu apply",
  "tofu destroy",
  "tofu import",
  "tofu state",
  "tofu taint",
  "tofu untaint",
  "tofu force-unlock",
  "terraform apply",
  "terraform destroy",
  "terraform import",
  "terraform state",
  "terraform taint",
  "terraform untaint",
  "terraform force-unlock",
].map(bashRule);

/**
 * Reading and planning infrastructure: no state change, so `admin` runs these
 * unprompted. `user` gets `ask` rather than `allow` — it has no infrastructure
 * business, but a plan is not worth refusing outright when a human is a reply
 * away.
 *
 * `init` is here because `plan` needs it, not because it is inert: it fetches
 * and runs provider code. It is allowed for `admin` only.
 */
export const INFRA_READ: readonly string[] = [
  "tofu plan",
  "tofu init",
  "tofu validate",
  "tofu fmt",
  "tofu show",
  "tofu output",
  "tofu providers",
  "terraform plan",
  "terraform init",
  "terraform validate",
  "terraform fmt",
  "terraform show",
  "terraform output",
  "terraform providers",
].map(bashRule);

/**
 * The run's command ruleset for its grant.
 *
 * `approvedCommands` are rule strings a human has approved for *this session* —
 * the output of the escalate/approve/resume loop, replayed on resume so the
 * same rule doesn't block the same command again and loop forever.
 *
 * An approval is both added to `allow` **and removed from `ask`**. Adding it
 * alone does nothing: Claude Code's precedence is deny > ask > allow, so a rule
 * matching both lists still escalates. (Verified against CLI 2.1.325 — an
 * `allow` and an `ask` on the same command escalates; the `allow` on its own
 * runs.) `deny` is deliberately left alone, so approving a `user` run's
 * `tofu apply` still doesn't run it: the grant, not the answer on the thread,
 * decides what is reachable at all.
 */
export function commandPolicyFor(
  grant: Grant,
  approvedCommands: readonly string[] = []
): CommandPolicy {
  const admin = grant === "admin";
  const approved = new Set(approvedCommands);
  const ask = (admin ? INFRA_MUTATION : INFRA_READ).filter((rule) => !approved.has(rule));
  return {
    mode: "auto",
    allow: [...(admin ? INFRA_READ : []), ...approvedCommands],
    ask,
    deny: [...CREDENTIAL_DENY, ...(admin ? [] : INFRA_MUTATION)],
  };
}
