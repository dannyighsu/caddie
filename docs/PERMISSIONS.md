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

3. **Commands** — the run's Bash tool is narrowed to the commands its grant
   allows (`harness/src/policy/command-policy.ts`). This is the third gate
   because the first two can't do it: `base-tools` is all-or-nothing, and Bash
   reaches anything on the box. See [Command policy](#command-policy) below.

**How those three are enforced is the runtime's job, and the mechanisms differ.**
Claude Code takes `--tools ""` and `--disallowedTools`, which remove the tools
from the run, and a `permissions` ruleset via `--settings` for the command
policy. opencode has neither of the first two, and builds a default-deny
`permissions` ruleset instead; its tool names differ too, and a denied tool it
can't express refuses the run rather than running without the denial. See
[RUNTIMES.md](./RUNTIMES.md#the-opencode-runtime). A new runtime owes this
policy its own enforcement — the policy is not self-executing.

## Command policy

A run is no longer launched with `--dangerously-skip-permissions`. It gets
`--permission-mode auto`, `--permission-prompts none`, and its grant's command
ruleset as `--settings` JSON:

| Effect | What happens |
|---|---|
| **deny** | refused before the classifier sees it; outranks everything, including an approval |
| **ask** | would prompt a human. Nobody is there to answer, so it comes back to the agent as a denial *it can report* — the escalation path |
| **allow** | auto-approved; the classifier isn't consulted |
| unlisted | the `auto` mode classifier decides |

Precedence is by effect, not by position: **deny > ask > allow**. A command
matching both `ask` and `allow` still escalates, which is why lifting an
escalation means taking the rule *out of* `ask` and not just adding it to
`allow`.

What each grant gets (`commandPolicyFor`):

| | `admin` | `user` |
|---|---|---|
| Credential minting (`aws iam create-access-key`, `aws iam attach-*-policy`, `aws sts get-session-token`, `aws configure set`, `gh auth token`, …) | **deny** | **deny** |
| OpenTofu / Terraform writes (`apply`, `destroy`, `import`, `state`, `force-unlock`) | **ask** | **deny** |
| OpenTofu / Terraform reads (`plan`, `init`, `validate`, `show`, `output`) | **allow** | **ask** |
| Everything else | classifier | classifier |

Credential minting is denied on *both* grants, approval or no approval. It is
the privilege-escalation primitive: a run that can mint an access key can mint
one that outlives its grant and sits outside this model entirely. Note that
`AdministratorAccess` is not meaningfully narrower than root here — it carries
full IAM, including detaching its own permission boundary — so "we hand the run
an admin credential, not a root one" is not what keeps these out.

The ruleset also carries blanket allows for the built-in file tools and for
every MCP server the launcher actually mounted. Without them `auto` mode would
send those back through the classifier, which has no view of this policy and
would re-adjudicate decisions already made above — a run losing `reply` to a
classifier judgement is a run that executes and then says nothing. Bash is
deliberately **not** in that list.

### The escalate / approve / resume loop

An `ask` rule doesn't pause a run; there is no prompt to pause on. It ends the
turn with a denial the agent can describe, which is why the mode matters: the
agent reports the exact command and why it stopped, a human answers on the
thread, and the run resumes.

The resumed run is a **fresh agent process**, so the approval has to be replayed
into it or the same rule stops it again and the loop never completes. That is
`AgentInput.approvedCommands`: permission-rule strings (`Bash(tofu apply:*)`)
that the launcher folds into the grant's ruleset — added to `allow` *and* removed
from `ask`, since the first alone would leave the command escalating forever.
They widen nothing beyond that: `deny` is untouched, so a `user` run's approved
`tofu apply` still doesn't run. The grant decides what is reachable; the answer
on the thread only decides whether a reachable thing happens.

Approvals are **per session** and expire with it; an approval that outlives its
session is a standing grant nobody decided to make. Capturing a human's "yes" on
a thread and turning it into an entry is deliberately not wired up yet: the
approval step is itself an injection target (repo, issue or email content can
engineer a request that reads innocuous and gets a quick yes), and who may
materialise one is a decision to make on purpose rather than in passing.

> **Not a security boundary.** Rule matching is on the command's leading text,
> so the same call reached another way — inside a shell script, behind a shell
> variable, through a wrapper, from a language runtime — does not match. And the
> `auto` classifier is a judgement made inside the same process untrusted
> content reaches, not a boundary around it. What this buys is that the
> escalation primitives are refused and infrastructure writes are routed through
> a human; what bounds a bad decision is IAM — short-lived credentials assumed
> per grant via OIDC, a permission boundary on the role, and state locking.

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

The two `team` rows grant the same *capabilities*, and that is still the whole
story at the tool level. What now separates them is the **command policy**
above: a `user` run can't write infrastructure at all, an `admin` run routes
those writes through a human, and neither can mint credentials. Read that as a
narrowing of a tool both grants have, not as a boundary around it — the IAM work
is what makes it one.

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
> This is why the `admin`/`user` split can't be expressed with these toggles at
> all: both are granted `base-tools`, and `--disallowedTools` can't help because
> it's tool-level, not command-level. The [command policy](#command-policy) is
> the gate that narrows Bash itself.

## The agent's environment

The agent's process doesn't inherit the portal's environment wholesale. The
runtime passes an allowlist (`AGENT_ENV_NAMES` in
`harness/src/runtime/claude-code.ts`): OS basics, proxies, `PORTAL_URL`,
`CADDIE_CONTROL_URL` (where `reply` and `email_team` post — the portal locally,
the in-container broker on a cloud run), `GOG_ACCOUNT`, and `ANTHROPIC_*` and
`CLAUDE_*`. A compliant run gets the same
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
- `harness/src/policy/command-policy.ts` — the per-grant command ruleset
