/**
 * Agent Types
 *
 * One install runs one agent: a system prompt (SYSTEM.md, committed) and a
 * persona (PERSONA.md, per install), capabilities (MCP servers), resolvers
 * (pre-run data fetching), and optionally skills (Claude Code native SKILL.md).
 * Variation between runs is a profile, never a second agent.
 */

import type { TriggerContext } from "../trigger/types.js";
import type { RuntimeConfig } from "../runtime/types.js";
import type { ExecutorClass } from "../executor/types.js";
import type { CapabilityMountFailure } from "../capability/mcp-preflight.js";

/**
 * Trust tier for an agent run. The permission policy (harness/permissions.json)
 * grants each tier a set of capabilities plus the built-in tools; see
 * ../policy/permissions.ts and docs/PERMISSIONS.md. `guest` is default-deny
 * (nothing granted).
 *
 * Resolved by the caller (e.g. the portal's messaging layer) from the inbound
 * sender's identity — never from message content.
 */
export type TrustTier = "team" | "guest";

/**
 * What a run may *touch*, as opposed to who is asking for it. The second
 * permission axis, orthogonal to TrustTier: the policy grid is
 * tier -> grant -> key, and the effective permission is the intersection.
 *
 * - `user` — run the application, edit code, push a branch, open a PR. No
 *   infrastructure writes. The default for every run.
 * - `admin` — infrastructure work: OpenTofu, cloud configuration, credentials.
 *
 * Deliberately not folded into TrustTier. Trust answers "who is asking", and is
 * resolved at the channel auth gate from the sender's identity; a grant answers
 * "what may this run reach", and is declared by the job or profile being run.
 * Overloading one enum would make a run admin-privileged merely because the
 * sender happened to be a team member.
 *
 * Resolved by `resolveGrant()`, which clamps anything but `team` trust down to
 * `user`, so a guest-trust run can never carry an admin grant.
 */
export type Grant = "admin" | "user";

/** The grant a run gets when neither its profile nor the agent names one. */
export const DEFAULT_GRANT: Grant = "user";

/**
 * The origin identity of a run. Trust and "who" travel together as one object
 * so a caller can't supply one without the other. The caller (e.g. the portal)
 * derives this from a resolved sender identity.
 */
export interface RunIdentity {
  /** Permission tier — selects capabilities + built-in tools via permissions.json. */
  trustTier: TrustTier;
  /** Human-readable "who" for the persona. Rendered as {{senderIdentity}}. */
  senderIdentity: string;
  /** Where the run originated (e.g. "email", "portal", "schedule"). {{originChannel}}. */
  originChannel: string;
}

/**
 * Static agent configuration, loaded from agent.json.
 */
export interface AgentConfig {
  /** Capability names — references to JSON files in the capabilities directory. */
  capabilities: string[];
  /** Resolver names — pre-run data fetchers that inject context variables. */
  resolvers?: string[];
  /** JSON Schema for structured output. Omit for free-form conversational mode. */
  outputSchema?: Record<string, unknown>;
  /** Maximum agent loop iterations. Defaults to 150 (DEFAULT_MAX_TURNS). */
  maxTurns?: number;
  /**
   * Wall-clock ceiling in ms for a run. Defaults to the runtime's own default
   * (60 minutes — `DEFAULT_TIMEOUT_MS` in runtime/claude-code.ts). A run is killed hard at this ceiling — mid-turn, with no
   * reply sent and no state written — so it has to cover the slowest work the
   * agent does inline. Raise it per profile rather than globally where only
   * some runs are long: the scheduler's active-run lock is per profile, so a
   * long-running profile also gets its own lane instead of blocking every
   * other job behind it.
   */
  timeoutMs?: number;
  /** Whether this agent needs Chrome browser automation. */
  enableChrome?: boolean;
  /** Config files to read and inject as context variables. Maps var name to workspace-relative path. */
  configFiles?: Record<string, string>;
  /**
   * Which agent runtime (harness) to execute on. Omit for the launcher's
   * default runtime. A profile can override it — that is how "compliant mode"
   * selects a runtime whose model provider is cleared for the data the run will
   * see, rather than the process-wide default.
   */
  runtime?: RuntimeConfig;
  /**
   * What runs of this agent may touch, when the profile doesn't say. Omit for
   * DEFAULT_GRANT (`user`).
   */
  grant?: Grant;
  /**
   * Which executor class runs of this agent are placed on, when the profile
   * doesn't say. Omit for DEFAULT_EXECUTOR (`persistent`) — the orchestrator
   * machine, which is where anything touching live local state belongs.
   *
   * Declared per run rather than per install because the split is a property of
   * the *work*: resolving a coding ticket needs a checkout and a model, and
   * nothing on this machine; driving a logged-in browser needs this machine and
   * nothing else. See docs/EXECUTORS.md.
   */
  executor?: ExecutorClass;
  /**
   * Named run variants of this same agent. A profile keeps the agent's identity
   * and persona and varies only what it can reach and how long it may run.
   *
   * Capabilities are adjusted relative to the base set rather than replacing it,
   * so a profile can never silently drop something every run needs (`reply`
   * being the load-bearing example — an inbound run without it executes and
   * then says nothing).
   */
  profiles?: Record<string, AgentProfile>;
}

/** One named run variant of an agent. All fields are optional adjustments. */
export interface AgentProfile {
  /** Capability names to add to the agent's base set. */
  addCapabilities?: string[];
  /** Capability names to remove from the agent's base set. Applied before adds. */
  removeCapabilities?: string[];
  /**
   * MCP servers this profile's runs may reach **on the orchestrator**, by
   * capability name, when they execute in a container.
   *
   * The container mounts one stub server that forwards `tools/list` and
   * `tools/call` home over the run's own poll; the orchestrator executes each
   * call against its own mounted servers and returns the result. So a cloud run
   * gets the real Linear tools, backed by a token that never leaves the
   * machine — which is the point, because Linear's OAuth scopes are too coarse
   * to mint a narrow one.
   *
   * **The default is none, and that is the load-bearing property.** A generic
   * proxy would put `purge`, Gmail and the calendar in reach of a container
   * running freshly cloned repository code. So the mechanism is generic and the
   * grant is not: it is this list, reviewable in `agent.json` beside the
   * profile's other choices, and a profile that says nothing proxies nothing.
   *
   * Not every capability can be named here. The ones that post to the control
   * API are refused at placement even when declared — they already have a
   * channel with its own short allowlist, and a second wider one would make it
   * decorative. So is anything that isn't an MCP server, and anything this
   * profile also mounts directly. A declaration that cannot be honoured
   * *refuses the run with a reason* rather than leaving the capability silently
   * absent. See ../executor/mcp-proxy.ts and docs/EXECUTORS.md.
   */
  proxyCapabilities?: string[];
  /**
   * Skill directory names this profile may use. Omit to mount every skill the
   * agent has (the default). When set, only these are visible to the run.
   */
  skills?: string[];
  /** Replaces the agent's resolver list outright. */
  resolvers?: string[];
  /** Replaces the agent's turn ceiling. */
  maxTurns?: number;
  /** Replaces the agent's wall-clock ceiling (ms). */
  timeoutMs?: number;
  /** Replaces the agent's Chrome setting. */
  enableChrome?: boolean;
  /** Profile-specific config files, merged over the agent's. */
  configFiles?: Record<string, string>;
  /**
   * Replaces the agent's runtime for runs on this profile. The reason profiles
   * exist for this at all: a compliant run needs a different harness and model
   * endpoint from an ordinary one, and that is a property of the run, not of the
   * install.
   */
  runtime?: RuntimeConfig;
  /**
   * Replaces the agent's grant — what runs on this profile may touch. An
   * `admin` grant here only takes effect on a `team`-trust run; see
   * `resolveGrant()`.
   */
  grant?: Grant;
  /**
   * Replaces the *whole* system prompt with this file, resolved against the
   * agent directory (e.g. `"CODING.md"`). Omit — the normal case — and the run
   * gets `PERSONA.md` + `SYSTEM.md`, the install's own agent.
   *
   * This exists for runs that are not the install's agent at all. A cloud
   * coding run is a sub-agent: it works in a container on a repo, and being
   * told it is someone's executive assistant, with a team directory and
   * standing instructions about email, is both wasted context and wrong
   * instructions. Trimming its capabilities doesn't fix that; replacing what it
   * is told it *is* does.
   *
   * Setting it also suppresses the persona-shaped parts of the run context —
   * shared preferences, the team directory, per-member standing instructions —
   * because a run that isn't the agent has no business holding the agent's
   * private roster, and nothing to do with instructions addressed to it.
   * Mechanism stays: run paths, trust tier, job files, secret names.
   */
  systemPrompt?: string;
  /**
   * Replaces the agent's executor class. A profile asking for `ephemeral` is
   * asserting that every capability it keeps can run on a fresh container; the
   * launcher checks that against what those capabilities declare and refuses
   * the run if it can't, rather than taking the assertion on trust.
   */
  executor?: ExecutorClass;
}

/**
 * Input to launch an agent execution.
 */
export interface AgentInput {
  /** Which named profile to run as. Omit for the agent's base configuration. */
  profile?: string;
  /**
   * Pins this run to an executor class, overriding the profile and the agent.
   *
   * For stickiness, not for choosing: a conversation's later turns have to run
   * where its first one did, because `--resume` needs that session's transcript
   * and the ledger entry needs to end up in one place. The portal sets this
   * from the executor the conversation was opened on. Omit for a fresh run and
   * the profile decides. See docs/EXECUTORS.md.
   */
  executor?: ExecutorClass;
  /**
   * Which container lane an `ephemeral` run executes in. One lane is one
   * container instance, so a lane is the unit of filesystem continuity: two
   * turns of the same conversation reach the same instance (its clone, its
   * branch, its node_modules still there), and two different conversations
   * can't tread on each other's workspace.
   *
   * The portal sets it from the conversation id. Omitted — a scheduled or
   * one-off run with no conversation — means the shared default lane, which is
   * correct for work that brings its own state and leaves none behind.
   *
   * Ignored on `persistent`, which has exactly one workspace by definition.
   */
  lane?: string;
  /**
   * What to inject if this message turns out to arrive while the lane is
   * already running a turn — i.e. the text that *steers* that turn instead of
   * starting a second run in the same clone (MAT-177).
   *
   * It is a second prompt rather than a reuse of `prompt` because the two are
   * genuinely different messages. `prompt` is the one a cold run needs: the
   * system preamble's worth of thread history rendered as text, because a new
   * engine process knows nothing. A steer lands in a process that already holds
   * that conversation, so it needs only the new message and its envelope —
   * sending the rendered history again would replay the whole thread into the
   * middle of a turn that is already reasoning about it.
   *
   * Omitted, a steer falls back to `prompt`, which is noisier but never wrong.
   * Ignored on `persistent`, where `launchSession` composes the continuing turn
   * itself. See ./launcher.ts `composePrompt` and portal/lib/messaging.ts.
   */
  steerPrompt?: string;
  /**
   * The git branch this coding session's work lives on, as the conversation's
   * record of it rather than as the agent's recollection.
   *
   * A container's disk does not survive a sleep but its transcript does, so a
   * resumed turn has an agent that remembers a working tree that is gone. The
   * recovery is to re-clone and check this branch out — which only works if the
   * turn is *told* the name. Carried into the run context (`Session branch:`),
   * and sent out on every later turn from whatever the previous turn reported
   * in `AgentResult.branch`, so the name survives a container that slept and an
   * agent that simply forgot.
   *
   * Omitted on the session's first turn, when there is no branch yet — the
   * agent names it, and the result carries it home. See MAT-164 and
   * ../executor/worktree.ts.
   */
  branch?: string;
  /**
   * The Slack Code channel this run's conversation *is*, when the run is a
   * coding session with one.
   *
   * It is what lets a session close itself: the `close_session` tool inside the
   * container names no channel, and the broker substitutes this (see
   * ../executor/control-broker.ts), so a run can end its own session and no
   * one else's. The portal sets it from the conversation's external id; a
   * session that fell back to a thread, and every run that is not a session,
   * leaves it unset and cannot close anything.
   *
   * **Withheld from the container.** The ephemeral dispatcher strips it before
   * the run is sent out — the container gains nothing from knowing it except
   * the chance to be wrong about it. See ../executor/remote.ts
   * `withheldSessionChannel` and MAT-182.
   */
  sessionChannel?: string;
  /**
   * The line a coding session puts in the body of every pull request it opens,
   * naming the session, so GitHub's own `pull_request` events tell the portal
   * which session the branch is — whether or not the turn that pushed it ever
   * reported back, and in whichever repo it was opened (2026-12-09: turns
   * orphaned by a redeploy never recorded their branch, and a follow-up PR in a
   * second repo was never recorded at all).
   *
   * Opaque here: the portal composes it (`sessionPrMarker` in
   * portal/lib/github-webhook.ts) and reads it back. Carried into the run
   * context (`Session marker:`), and used by the runner to stamp the session's
   * own open pull requests at the end of a turn in case the agent didn't —
   * see ../executor/session-marker.ts. Unlike `sessionChannel` it is *not*
   * withheld: it grants nothing, and the container is where it is needed.
   */
  sessionMarker?: string;
  /**
   * Origin identity for this run — trust tier, sender, and origin channel,
   * bundled so they always travel together. Required: every entry point must
   * state who is driving the run and at what trust.
   */
  identity: RunIdentity;
  /** The user's message or task prompt. */
  prompt: string;
  /** Resume a prior session for conversation continuation. */
  sessionId?: string;
  /**
   * Permission rules a human has approved for *this session*, replayed into the
   * resumed run as `allow` rules (see `commandPolicyFor`).
   *
   * The resumed run is a fresh agent process, so an approval given on a thread
   * is not something it remembers. Without replaying it, the rule that stopped
   * the run last time stops it again and the loop never completes.
   *
   * Entries are permission-rule strings — `Bash(tofu apply:*)`. They widen
   * nothing the grant didn't already reach: `deny` outranks `allow`, so a `user`
   * run's approved `tofu apply` still doesn't run. Supply only approvals a
   * verified team member actually gave, scoped to the session they gave them
   * in, and expire them with it — an approval that outlives its session is a
   * standing grant nobody decided to make.
   */
  approvedCommands?: string[];
  /** Template variables injected into the persona ({{key}} -> value). */
  context?: Record<string, string>;
  /** How/why this agent was triggered. */
  trigger?: TriggerContext;
  /** Additional environment variables passed to the runtime subprocess. */
  additionalEnv?: Record<string, string>;
  /**
   * Identifies this run's job so the launcher injects the job's state file
   * (`state/<stateKey>.md`) into the run context. That file is the per-job
   * store for agent-maintained state (dedup markers, pauses) and expiring
   * human directives. Omit for runs with no associated job (e.g. ad-hoc chat).
   */
  stateKey?: string;
  /**
   * The run's "now", for values the launcher derives from the clock (the
   * run-record path). Defaults to the real time. Evals replaying a past
   * situation set it so nothing in the run context contradicts the
   * `currentTime` header.
   */
  now?: Date;
  /**
   * The files this run's prompt refers to, as records rather than as the
   * sentences naming them.
   *
   * The prompt already tells the agent where each attachment is (see
   * `portal/lib/inbound-prompt.ts`), and on the orchestrator that is the whole
   * story. It isn't when the run lands in a container: that path is on another
   * machine's disk. So the caller states the files alongside the prompt, and
   * the ephemeral dispatcher carries their bytes with the run and rewrites the
   * paths to where they are in the container — see
   * ../executor/attachments.ts. Supply only what the prompt references;
   * a thread's whole history of uploads is not this turn's attachments.
   *
   * Ignored by a `persistent` run, which is already looking at the right disk.
   */
  attachments?: InboundAttachment[];
}

/**
 * A file that arrived with an inbound message, already downloaded by the
 * channel that received it. `path` is absolute on the machine that downloaded
 * it, which is what makes it something the dispatcher has to translate rather
 * than something a container can use.
 */
export interface InboundAttachment {
  fileName: string;
  mimeType: string;
  path: string;
}

/**
 * Result of an agent execution.
 */
export interface AgentResult {
  success: boolean;
  /** Structured output if the agent defines an outputSchema. */
  output: Record<string, unknown> | null;
  /** The agent's full text response. */
  rawText: string;
  /** Session ID for resumption. */
  sessionId: string;
  error?: string;
  /** Token usage and cost metadata, if available. */
  usage?: Record<string, unknown>;
  /**
   * Capabilities that were configured for this run but did not connect — the
   * third state, distinct from one that is unmounted because it was never set
   * up (MAT-169). Absent when everything configured connected, or nothing was
   * reported. The caller records it on the run's trace so a later reader can
   * see what the agent was missing; the agent itself is told in its prompt.
   */
  capabilityFailures?: CapabilityMountFailure[];
  /**
   * Which executor class actually ran it. Set by the dispatcher, so the caller
   * can record where a conversation lives (stickiness) and a reader of the run
   * ledger can tell a cloud run from a local one.
   */
  executor?: ExecutorClass;
  /**
   * The branch this run's work ended up on, read from the work tree itself at
   * the end of the turn — not from what the agent said it did.
   *
   * This is the write-back half of `AgentInput.branch`: the caller persists it
   * on the conversation, and the next turn is handed it. Because it is observed
   * rather than reported, a turn that created the branch or switched to another
   * one updates the record without the orchestrator having to guess, and a turn
   * whose work had to be rescued onto `wip/<lane>` points the next turn at
   * where the code actually is.
   *
   * Absent for a run whose workspace is not a git checkout — which is most
   * cloud runs — and for a run that never reached a container at all.
   */
  branch?: string;
  /**
   * True when this message did not run on its own but was folded into a turn
   * that was already in flight for the same conversation (MAT-177).
   *
   * The caller needs it for the same reason `SessionTurn.steered` exists on the
   * persistent path: the steered message and the message that started the turn
   * settle on the same reply, so whoever treats a result as "my run finished"
   * has to know which of them owns it — otherwise one answer is delivered
   * twice. A steered result carries no text of its own; the owning turn's
   * handler delivers.
   */
  steered?: boolean;
  /**
   * Set on a failure that happened *because* the conversation's lane was busy
   * and the message could not be folded into the running turn either — the run
   * was finishing, the injection was refused, or the runner is on a build with
   * no steer endpoint.
   *
   * It is the signal for the caller's floor: hold the message and run it as the
   * next turn of this conversation when the lane frees, rather than letting it
   * end as a failed run nobody is told about. Dropping it is the one
   * unacceptable outcome. See `portal/lib/pending-turns.ts` and MAT-177.
   */
  laneBusy?: boolean;
  /**
   * Set when the run did not fail on its own but was stopped because the
   * executor running it was shut down mid-turn — on the ephemeral executor, a
   * `SIGTERM` from the container platform during a redeploy. A distinct, named
   * failure rather than a generic agent error: the run ledger records it as
   * `interrupted`, and `rawText` carries what the person is told (it was a
   * redeploy, whether the work was saved, and that replying resumes the turn).
   * See executor/interruption.ts.
   */
  interruption?: RunInterruption;
}

/** What `AgentResult.interruption` says about a run stopped mid-turn. */
export interface RunInterruption {
  /** What stopped it. One kind today; named so the ledger and logs can say so. */
  reason: "runner-redeploy";
  /**
   * Whether the runner got the turn's unsaved work onto the remote — committed
   * it as a WIP commit and/or pushed what was unpushed. False both when there
   * was nothing to save and when saving failed; `wipError` tells them apart.
   */
  wipPushed: boolean;
  /** The branch the work is on, when the workspace was a git checkout. */
  branch?: string;
  /** Short sha of the branch tip after securing. */
  commit?: string;
  /** Why the work could not be saved, when it couldn't. */
  wipError?: string;
  /** True when the workspace held no git checkout at all. */
  noRepo?: boolean;
  /** Set when the work was moved off the default branch onto `wip/<lane>`. */
  rescuedFrom?: string;
}
