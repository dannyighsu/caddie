# Permissions

One file decides what every agent run may do: **`harness/permissions.json`**.

It's a grid on **two independent axes** — `trust tier → grant → permission key → allowed`:

```json
{
  "team": {
    "admin": { "notion": true,  ..., "base-tools": true  },
    "user":  { "notion": true,  ..., "base-tools": true  }
  },
  "guest": {
    "admin": { "notion": false, ..., "base-tools": false },
    "user":  { "notion": false, ..., "base-tools": false }
  }
}
```

- **Trust tier** (`team` | `guest`) answers **who is asking**. It's resolved at
  the channel auth gate from the sender's verified identity, never from message
  content.
- **Grant** (`admin` | `user`) answers **what may this run touch**. It's declared
  by the job or profile being run, not by the sender.
- **Permission keys** are every capability name (see `harness/capabilities/`) plus
  the synthetic **`base-tools`** key, which governs the built-in agent
  tools (Bash, Read, Write, Edit, WebFetch, …).
- **Default-deny.** Anything not explicitly `true` is denied — so a new
  capability is off for everyone until you grant it here, a `(tier, grant)` pair
  that isn't listed grants nothing, and `guest` gets only what's explicitly
  granted to it.

`harness/permissions.example.json` is a filled-in template of the two-axis
shape. It is never read at runtime.

## Why two axes and not one enum

They answer different questions, and they come from different places. Trust
comes from the sender; a grant comes from the work. Folding the grant into
`TrustTier` would make a run admin-privileged merely because the sender happened
to be a team member — exactly the wrong coupling, since "Danny asked" and "this
job may apply OpenTofu" are not the same claim.

The effective permission is the **intersection**: a key has to be `true` under
the run's tier *and* under its grant.

| Grant | What it's for |
|---|---|
| **`user`** | The default for every run. Run the application, edit code, push a branch, open a PR. No infrastructure writes. |
| **`admin`** | Infrastructure work: OpenTofu, cloud configuration, credentials. |

## Where a grant comes from, and the clamp

A grant is declared on the agent (`agent.json`) or, more usually, on a profile:

```json
{ "profiles": { "infra": { "grant": "admin" } } }
```

`resolveGrant()` then **clamps it by trust**: an `admin` grant is honoured only
on a `team`-trust run, and anything else is clamped down to `user`. So an
inbound message from outside the team can never reach infrastructure even if the
profile it lands on declares `admin`. A declared grant is a ceiling the job asks
for, not a promotion. Nothing is declared ⇒ `user` (`DEFAULT_GRANT`).

## How it's enforced

At launch (`harness/src/agent/launcher.ts`), the run's trust tier is resolved
(from the sender's identity, or `team` for scheduled/owner runs), its grant is
resolved from the profile and clamped by that tier, and the policy is applied in
two places:

1. **MCP capabilities** — the agent's declared `capabilities` are filtered to the
   ones granted for the `(tier, grant)` pair (`filterCapabilitiesByPolicy`).
   Denied capabilities are never mounted. So what a run actually gets =
   *agent's capabilities ∩ policy grants for the tier ∩ policy grants for the
   grant*.
2. **Built-in tools** — if `base-tools` is not granted, the run gets **no**
   built-in tools. MCP tools are unaffected (they're governed by #1).

**How those two are enforced is the runtime's job, and the mechanisms differ.**
Claude Code takes `--tools ""` and `--disallowedTools`, which remove the tools
from the run. opencode has neither, and builds a default-deny `permissions`
ruleset instead; its tool names differ too, and a denied tool it can't express
refuses the run rather than running without the denial. See
[RUNTIMES.md](./RUNTIMES.md#the-opencode-runtime). A new runtime owes this
policy its own enforcement — the policy is not self-executing.

The policy is the single source of truth: capability JSONs no longer carry a
`trust` field.

## Where trust comes from — the run identity

`launcher.launch()` takes a **required** `identity` object that bundles the three
origin facts so they always travel together (you can't set one without the
others):

```ts
identity: { trustTier, senderIdentity, originChannel }
```

Each entry point builds it:

- **Channels** (`messaging.ts`) — from the resolved sender: verified team
  member → `team`; unverified → `guest`.
- **Portal** (`/api/agent/run`, `/api/control` immediate run) — always
  `team`, attributed to the team member picked in the header's *Acting
  as* selector (persisted in the `portal_owner` cookie; both options are
  team-trust, so it's attribution only). The portal is gated to
  localhost/tailnet, so its runs are owner-initiated by definition.
- **Scheduled / triggered runs** (`scheduler.ts`) — `team` (the team's
  own automations), sender "Automated run".

`senderIdentity` and `originChannel` are rendered into the system prompt
(`{{senderIdentity}}`, `{{originChannel}}`); `trustTier` drives this policy.

## Current defaults

| Tier | Grant | Capabilities | Built-in tools |
|---|---|---|---|
| **team** | `admin` | all granted | on |
| **team** | `user` | all granted | on |
| **guest** | `user` (always — clamped) | `reply`, `email-team`, `purge` only | **off** |

The two `team` rows are identical today, which is deliberate: the axis landed
before anything distinguishes `admin` from `user`. Nothing an `admin` run can do
is yet denied to a `user` one, and the next change is what gives `admin` meaning
— command-level Bash allowlisting and OpenTofu plan/approve/apply (MAT-151).
Until then, treat the grant as plumbing, not as a security boundary.

A guest run is therefore conversational only — no Bash / Read / Write / etc.,
and only the minimal-privilege tools whose reach the harness fixes: `reply`
(the current thread), `email_team` (the team), and `purge_content` (the
message being handled; see `portal/lib/purge.ts`). This also closes the
guest→schedule escalation: with no Bash there's no `curl` to `/api/control`, and with `egress` denied the scheduling
tools aren't mounted either.

## Changing permissions

Edit `harness/permissions.json` and restart the control plane. To grant a guest
a capability, set its key to `true` under `guest` → `user` (a guest run is
always clamped to `user`, so the `guest` → `admin` block is there only to keep
the grid total and should stay identical to it).

> **Note — `base-tools` is a superset.** Bash can reach anything on the box
> (the control API, the browser profile, other capabilities' credentials). So
> granting a tier `base-tools` effectively grants it everything, regardless of
> the other toggles. That's fine for `team`; just don't expect
> "base-tools on + egress off" to actually contain a tier.
>
> This is also why the `admin`/`user` split isn't yet enforceable: both are
> granted `base-tools`, and `--disallowedTools` can't help because it's
> tool-level, not command-level. Command-level allowlisting is a prerequisite
> for `admin` meaning anything, not a follow-up.

## The agent's environment

The agent's process doesn't inherit the portal's environment wholesale. The
runtime passes an allowlist (`AGENT_ENV_NAMES` in
`harness/src/runtime/claude-code.ts`): OS basics, proxies, `PORTAL_URL`,
`GOG_ACCOUNT`, and `ANTHROPIC_*` and `CLAUDE_*`. A compliant run gets the same
list minus those last two prefixes, plus the Bedrock credentials mapped onto
`AWS_*` (`opencodeBaseEnv` in `harness/src/runtime/opencode.ts`; see
[RUNTIMES.md](./RUNTIMES.md#credentials)). The Postgres and Redis URLs,
bot tokens and API keys stay with the portal, so a team run with Bash can't
reach the database. That matters most for the team roster: being on it is what
grants the team tier, and it lives in Postgres. Capability servers get their
secrets through `${VAR}` substitution in their JSON, not by inheritance, so
they're unaffected. Some of those values come from the portal's settings rather
than the environment (today, the `artifacts` capability's, from Settings →
Artifacts). The settings API never returns a secret, only whether it's set,
because a team run's Bash can reach the portal. If something the agent runs
needs another variable, add it to the allowlist. Don't add a secret the portal holds for itself.

Secrets the agent itself uses, such as a bearer token for an API a job queries,
go in `harness/agent/.env` (untracked). The launcher reads that file on every
**team** run, merges it into the run's environment and lists the variable names
(never the values) in the run context. Guest runs get none of it. Put a token
there, not in the allowlist, when the agent's own commands need it.

## Related

- [BACKEND.md](./BACKEND.md) — the API server's client classes and endpoint groups
- [RUNTIMES.md](./RUNTIMES.md) — the two runtimes, and how each enforces this policy
- `harness/src/policy/permissions.ts` — the loader + default-deny logic
