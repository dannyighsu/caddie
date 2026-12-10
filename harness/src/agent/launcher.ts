/**
 * Agent Launcher
 *
 * The core function of the harness. Loads the agent config, resolves its
 * system prompt, capabilities, and resolvers, then delegates execution to the runtime.
 *
 * Mounts skills into the workspace so Claude Code discovers them natively —
 * shared core skills plus the agent's own, or just the ones a profile grants.
 *
 * No scheduling, no messaging, no persistence — those are the caller's job.
 */

import { readFile, mkdir, symlink, lstat, readdir, copyFile, unlink, rm, readlink } from "fs/promises";
import { resolve, dirname, basename } from "path";
import { isHttpServer } from "../runtime/types.js";
import type {
  AgentRuntime,
  AgentRuntimeSession,
  MCPServerConfig,
  RuntimeFactory,
  SessionCloseOpts,
  SessionExitReason,
} from "../runtime/types.js";
import { workspaceDir } from "../workspace.js";
import { resolveCapabilities } from "../capability/mcp-resolver.js";
import {
  describeMountFailures,
  fromRuntimeReport,
  preflightHostedServers,
  type CapabilityMountFailure,
} from "../capability/mcp-preflight.js";
import {
  loadPermissions,
  isAllowed,
  filterCapabilitiesByPolicy,
  resolveGrant,
  BASE_TOOLS_KEY,
} from "../policy/permissions.js";
import { commandPolicyFor } from "../policy/command-policy.js";
import { runResolvers } from "../resolver/runner.js";
import { checkPlacement, describePlacementRefusal } from "../executor/placement.js";
import { resolveProxyCapabilities, withProxyStub } from "../executor/mcp-proxy.js";
import { DEFAULT_EXECUTOR } from "../executor/types.js";
import { loadAgentSecrets, loadSecretPolicy } from "../executor/secrets.js";
import { repoOwnedPaths } from "../executor/seeded-paths.js";
import type { TeamMember } from "../team/roster.js";
import {
  journalConfig,
  watchJournal,
  detectConfigDrift,
  describeConfigDrift,
  type ConfigDrift,
} from "./config-journal.js";
import type { AgentConfig, AgentProfile, AgentInput, AgentResult } from "./types.js";

const TEMPLATE_VAR_PATTERN = /\{\{(\w+)\}\}/g;

/**
 * Workspace-relative paths the launcher writes into `.claude/`, and which a
 * checkout cloned at the workspace root may own instead. Checked once per run
 * against the index — see `repoOwnedPaths`.
 */
const SKILLS_REL = ".claude/skills";
const SKILLS_SRC_REL = ".claude/skills-src";
const SETTINGS_REL = ".claude/settings.json";

/** Turn ceiling for an agent that doesn't set one. Exported so UIs report the real number. */
export const DEFAULT_MAX_TURNS = 150;

export interface LauncherConfig {
  /** The agent definition: agent.json, SYSTEM.md, PERSONA.md, skills, seed config. */
  agentDir: string;
  /** Directory containing capability JSON files. */
  capabilitiesDir: string;
  /** Directory containing resolver definitions and modules. */
  resolversDir?: string;
  /** The agent's working directory. Defaults to `workspaceDir()`. */
  workspace?: string;
  /**
   * Directory of shared, instance-agnostic skills mounted on every run.
   * Defaults to <harnessRoot>/skills/core.
   */
  coreSkillsDir?: string;
  /**
   * The current team roster, read at the start of every run. The portal backs
   * this with its Postgres cache; smoke runs and evals pass a fixture. Defaults
   * to an empty team.
   */
  team?: () => TeamMember[];
  /**
   * Values for capability `${VAR}` references that the portal keeps in its
   * settings instead of the environment (the `artifacts` capability's R2 token
   * and password), read at the start of every run. If reading them fails, the
   * capabilities that need them sit the run out.
   */
  capabilityVars?: () => Promise<Record<string, string>>;
  /**
   * Builds a runtime for a run whose profile — or the agent itself — names one
   * (`AgentProfile.runtime` / `AgentConfig.runtime`). Pass `createRuntime`.
   *
   * Without it, every run uses the default runtime passed to `createLauncher`.
   * With it, only runs that actually name a runtime get a different one, so the
   * common path is unchanged. This is the seam "compliant mode" uses: a profile
   * selects a harness whose model provider is cleared for the data the run will
   * see, instead of the whole process being pinned to one runtime at boot.
   */
  runtimeFor?: RuntimeFactory;
  /**
   * Set when the workspace this launcher runs in is thrown away with the
   * machine — an `ephemeral` container, whose `/workspace` is seeded from the
   * image and lost when the instance sleeps. It turns the config journal off:
   * no drift detection, no snapshots.
   *
   * The journal exists to protect the orchestrator's durable memory from being
   * clobbered out of band (config-journal.ts). A container has no durable
   * memory to protect, and the snapshots it would write die with it — but it
   * does carry the image's copy of the agent definition, so without this it
   * compares the seed config it just bootstrapped against the *install's*
   * accumulated history and reports every real standing instruction as deleted.
   * Observed on the first cloud run: "config/team/danny.md deleted,
   * config/preferences.md lost a dozen lines", none of it true.
   */
  ephemeralWorkspace?: boolean;
}

async function loadAgentConfig(agentDir: string): Promise<AgentConfig> {
  const content = await readFile(resolve(agentDir, "agent.json"), "utf-8");
  return JSON.parse(content) as AgentConfig;
}

/** Who this install's agent is. Not tracked: each install writes its own. */
export const PERSONA_FILE = "PERSONA.md";
/** How the agent works, the same for every install. */
export const SYSTEM_FILE = "SYSTEM.md";

/**
 * The system prompt: the install's persona, then the shared system
 * instructions, with `{{var}}` interpolated. A missing persona fails the run
 * rather than launching an agent that doesn't know who it is or whom it serves.
 */
async function loadSystemPrompt(
  agentDir: string,
  context: Record<string, string>,
  overrideFile?: string
): Promise<string> {
  const interpolate = (text: string) =>
    text.replace(TEMPLATE_VAR_PATTERN, (match, key) => context[key] ?? match);

  // A profile may replace the whole prompt — see `AgentProfile.systemPrompt`.
  // The name is sanitized to a plain file in the agent directory: a profile is
  // config, and config should not be able to read an arbitrary path. A missing
  // file fails the run for the same reason a missing persona does — launching
  // an agent with no instructions is worse than not launching it.
  if (overrideFile) {
    const safe = basename(overrideFile);
    try {
      return interpolate((await readFile(resolve(agentDir, safe), "utf-8")).trim());
    } catch {
      throw new Error(
        `Profile system prompt "${safe}" not found in ${agentDir}. ` +
          `A profile's systemPrompt names a file in the agent directory.`
      );
    }
  }

  let persona: string;
  try {
    persona = await readFile(resolve(agentDir, PERSONA_FILE), "utf-8");
  } catch {
    throw new Error(
      `No ${PERSONA_FILE} in ${agentDir}. Copy PERSONA.example.md to ${PERSONA_FILE} and fill it in.`
    );
  }
  const system = await readFile(resolve(agentDir, SYSTEM_FILE), "utf-8");
  return interpolate(`${persona.trim()}\n\n${system.trim()}`);
}

/**
 * Whether `link` is already a symlink to `target`. A symlink pointing anywhere
 * else — typically the repo's old path after it moved — is removed so the
 * caller recreates it; stopping at "it's a symlink" would leave it dangling.
 */
async function reuseOrClearLink(link: string, target: string): Promise<boolean> {
  const stat = await lstat(link).catch(() => null);
  if (!stat?.isSymbolicLink()) return false;
  if ((await readlink(link)) === target) return true;
  await unlink(link);
  return false;
}

/**
 * Ensure harness-level .claude/settings.json (hooks, etc.) is symlinked into the workspace.
 *
 * A **real file** at that path is left alone. On a coding container the
 * workspace root *is* the cloned repo, so if the repo ships its own
 * `.claude/settings.json` the checkout replaces this symlink with the repo's
 * file. Overwriting it would be an edit to someone else's codebase that shows
 * up in the session's diff; `symlink()` over it throws `EEXIST`, which used to
 * take the whole launch down on the first turn after the clone. Neither is
 * right, so the repo's file wins and the loss of the harness's hooks is said
 * out loud rather than inferred from their absence.
 */
async function ensureHarnessClaudeConfig(
  harnessRoot: string,
  workingDirectory: string,
  repoOwnsSettings = false
): Promise<void> {
  const harnessSettingsFile = resolve(harnessRoot, ".claude", "settings.json");
  const workspaceSettingsFile = resolve(workingDirectory, ".claude", "settings.json");

  try {
    await lstat(harnessSettingsFile);
  } catch {
    return; // No harness settings
  }

  // A real file is caught below. This catches the case that reads as the
  // harness's own and isn't: a *symlink* the repo tracks, which the reuse check
  // would unlink as a stale link of ours.
  if (repoOwnsSettings) {
    console.warn(
      `[Launcher] ${workspaceSettingsFile} is tracked by the checked-out repo — ` +
        `leaving it in place, so the harness's hooks are not active in this ` +
        `workspace.`
    );
    return;
  }

  if (await reuseOrClearLink(workspaceSettingsFile, harnessSettingsFile)) return;

  const occupant = await lstat(workspaceSettingsFile).catch(() => null);
  if (occupant && !occupant.isSymbolicLink()) {
    console.warn(
      `[Launcher] ${workspaceSettingsFile} is a real file, not the harness's ` +
        `symlink — almost certainly the checked-out repo's own. Leaving it in ` +
        `place, so the harness's hooks are not active in this workspace.`
    );
    return;
  }

  await mkdir(resolve(workingDirectory, ".claude"), { recursive: true });
  await symlink(harnessSettingsFile, workspaceSettingsFile);
}

/**
 * Copy seed config files from the agent definition into the workspace.
 * Only copies files that don't already exist — never overwrites user edits.
 */
async function bootstrapConfig(
  agentDir: string,
  workingDirectory: string
): Promise<void> {
  const seedDir = resolve(agentDir, "config");
  try {
    await lstat(seedDir);
  } catch {
    return; // No seed config in agent definition
  }
  await copySeedTree(seedDir, resolve(workingDirectory, "config"));
}

/**
 * Recursively copy a seed directory into the workspace — creating subdirectories
 * and copying any file that doesn't already exist, never overwriting user edits.
 * Recursion lets seeds ship nested config (e.g. config/team/<member>.md).
 */
async function copySeedTree(srcDir: string, destDir: string): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = resolve(srcDir, entry.name);
    const dest = resolve(destDir, entry.name);
    if (entry.isDirectory()) {
      await copySeedTree(src, dest);
    } else {
      try {
        await lstat(dest);
        // Already exists — don't overwrite
      } catch {
        await copyFile(src, dest);
      }
    }
  }
}

/**
 * Capabilities for a run: the agent's base set, adjusted by the profile.
 *
 * Removals apply first, so a name in both lists ends up present. Adjusting
 * rather than replacing is deliberate — a profile that replaced the list could
 * drop a capability every run depends on without saying so.
 */
export function resolveProfileCapabilities(
  base: string[],
  profile?: AgentProfile
): string[] {
  if (!profile) return base;
  const result = new Set(base);
  for (const name of profile.removeCapabilities ?? []) result.delete(name);
  for (const name of profile.addCapabilities ?? []) result.add(name);
  return [...result];
}

/**
 * Mount skills into the workspace at `.claude/skills`, layering two sources:
 *
 *   1. `harness/skills/core/` — instance-agnostic mechanism (scheduling, skill
 *      authoring, repo mounting). Shared by every install, so a
 *      fix lands once instead of being copied into each agent directory.
 *   2. `<agentDir>/.claude/skills/` — this agent's own skills. On a name
 *      collision the agent's wins, so an install can override a core skill
 *      without editing the shared copy.
 *
 * The mount is a real directory of per-skill symlinks, rebuilt each run, with
 * entries a previous profile left behind swept away. Edits still propagate both
 * ways because each link points at the real skill directory.
 *
 * Because the mount is assembled rather than being one link to the agent
 * directory, a skill *created* under `.claude/skills/` would land in the
 * workspace and vanish on the next rebuild. So authoring goes through
 * `.claude/skills-src`, a link straight to the agent's own skills — see
 * ensureSkillsSrcLink and the `manage-skills` skill.
 *
 * ## When the checkout owns that path
 *
 * `repoOwnsSkills` says the workspace is a clone that tracks `.claude/skills`
 * itself — MatildaAI/matilda tracks it as a symlink to `../.agents/skills`.
 * Taking the path then means deleting a tracked file every turn, which is
 * exactly what happened: the rescue staged the deletion and pushed it, twice,
 * and it reached that repo's main.
 *
 * So the mount moves to Claude Code's **user scope**, `$HOME/.claude/skills`,
 * which it auto-loads alongside the project's own. Chosen over skipping the
 * mount because a coding session without its skills has no
 * `cloud-coding-session` and therefore no branch discipline — the very thing
 * that keeps a container's work alive. Chosen over writing *through* the repo's
 * link because that lands per-skill links in the repo's tracked directory. In a
 * container `$HOME` is the image's root home and the workspace is `/workspace`,
 * so the two never collide; if they somehow are the same path there is nowhere
 * safe to go and the mount is skipped and said out loud.
 *
 * The sweep of unwanted entries is narrowed there too: at user scope the
 * directory may hold skills that are somebody's own, and only links into this
 * run's sources are ours to remove.
 */
async function mountSkills(
  agentDir: string,
  coreSkillsDir: string,
  workingDirectory: string,
  allowed?: string[],
  repoOwnsSkills = false
): Promise<void> {
  const home = process.env.HOME;
  const userScope = home ? resolve(home, ".claude", "skills") : null;
  const projectScope = resolve(workingDirectory, ".claude", "skills");

  if (repoOwnsSkills && (!userScope || userScope === projectScope)) {
    console.warn(
      `[Launcher] ${projectScope} belongs to the checked-out repo and there is ` +
        `no user-scope skills directory to fall back to ($HOME is ` +
        `${home ?? "unset"}) — mounting no skills rather than clobbering it.`
    );
    return;
  }

  const dest = repoOwnsSkills ? userScope! : projectScope;
  if (repoOwnsSkills) {
    console.warn(
      `[Launcher] ${projectScope} is the checked-out repo's own — leaving it ` +
        `untouched and mounting this run's skills at ${dest} instead, where ` +
        `Claude Code loads them as user-scope skills.`
    );
  }

  // Collect name -> source directory. Core first, agent second so it overrides.
  const sources = new Map<string, string>();
  for (const dir of [coreSkillsDir, resolve(agentDir, ".claude", "skills")]) {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue; // that source doesn't exist — fine
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".")) continue;
      sources.set(entry.name, resolve(dir, entry.name));
    }
  }

  if (allowed) {
    for (const name of allowed) {
      if (!sources.has(name)) {
        console.warn(`[Launcher] Profile grants unknown skill "${name}" — skipping`);
      }
    }
    for (const name of [...sources.keys()]) {
      if (!allowed.includes(name)) sources.delete(name);
    }
  }

  // An earlier version mounted the whole set as a single symlink at this path.
  // Unlink (never recursively remove) if that's what's there — recursing through
  // it would delete the agent's real skills. Only at project scope: a symlink at
  // user scope is somebody's own arrangement of their skills directory, so it is
  // followed (mkdir through it is a no-op) rather than replaced.
  const current = await lstat(dest).catch(() => null);
  if (current?.isSymbolicLink() && !repoOwnsSkills) await unlink(dest);
  await mkdir(dest, { recursive: true });

  // Drop links this run doesn't want (a previous profile's, or a deleted skill).
  const ours = [coreSkillsDir, resolve(agentDir, ".claude", "skills")];
  for (const entry of await readdir(dest, { withFileTypes: true }).catch(() => [])) {
    if (sources.has(entry.name)) continue;
    const stale = resolve(dest, entry.name);
    if (repoOwnsSkills) {
      // User scope, shared with whatever else lives there: sweep only links
      // this launcher made.
      if (!entry.isSymbolicLink()) continue;
      const target = await readlink(stale).catch(() => null);
      if (!target || !ours.some((root) => target.startsWith(`${root}/`))) continue;
      await unlink(stale);
      continue;
    }
    if (entry.isSymbolicLink()) await unlink(stale);
    else await rm(stale, { recursive: true, force: true });
  }

  for (const [name, source] of sources) {
    const link = resolve(dest, name);
    const existing = await lstat(link).catch(() => null);
    if (existing) {
      // Repoint if it currently resolves somewhere else (core -> agent override,
      // or the reverse after a local skill is deleted).
      const target = await readlink(link).catch(() => null);
      if (target === source) continue;
      if (existing.isSymbolicLink()) await unlink(link);
      else await rm(link, { recursive: true, force: true });
    }
    await symlink(source, link);
  }
}

/**
 * Link `.claude/skills-src` to the agent's own skills directory.
 *
 * This is where the agent authors skills. `.claude/skills/` is the assembled
 * read/invoke view (core + agent), so creating a directory there would write
 * into the workspace and be swept on the next run; writing through this link
 * lands in the agent definition, where it persists and is visible in the portal.
 *
 * Deliberately a sibling of `.claude/skills`, not inside it — Claude Code only
 * scans `.claude/skills/<name>/SKILL.md`, so this never registers as a skill.
 */
async function ensureSkillsSrcLink(
  agentDir: string,
  workingDirectory: string,
  repoOwnsLink = false
): Promise<void> {
  const source = resolve(agentDir, ".claude", "skills");
  const link = resolve(workingDirectory, ".claude", "skills-src");
  if (repoOwnsLink) {
    // The checkout tracks this path. Nothing here is worth an edit to someone
    // else's codebase — a run that wants to author a skill can write to the
    // agent directory directly — so the link is skipped, not forced.
    console.warn(
      `[Launcher] ${link} is the checked-out repo's own — leaving it untouched, ` +
        `so skill authoring in this run has no shortcut to ${source}.`
    );
    return;
  }
  // Untracked, so a fresh install starts without one; the link needs a target.
  await mkdir(source, { recursive: true });
  if (await reuseOrClearLink(link, source)) return;
  if (await lstat(link).catch(() => null)) await rm(link, { recursive: true, force: true });
  await mkdir(dirname(link), { recursive: true });
  await symlink(source, link);
}

/**
 * Create an agent launcher bound to specific directories and a runtime.
 */
/**
 * A run that has been set up but not yet executed. `ok: false` is a placement
 * refusal: the executor the run asked for can't provide what its capabilities
 * need, and nothing has been spawned.
 */
export type PreparedRun = PreparedRunOk | { ok: false; refusal: string };

export interface PreparedRunOk {
  ok: true;
  runtime: AgentRuntime;
  agentDir: string;
  workingDirectory: string;
  harnessRoot: string;
  /** The static system prompt — sent on a first turn only. */
  systemPrompt: string;
  /** The run-context block (identity, time, paths, config) — first turn only. */
  contextPreamble: string;
  maxTurns: number;
  timeoutMs?: number;
  outputSchema?: Record<string, unknown>;
  mcpServers?: Record<string, MCPServerConfig>;
  /**
   * Configured capabilities whose server failed its preflight and was left
   * unmounted. Already in `contextPreamble`; carried separately so a resumed
   * run — which doesn't get the preamble — is still told, and so the caller
   * can record them.
   */
  mountFailures: CapabilityMountFailure[];
  enableChrome: boolean;
  disableBuiltinTools: boolean;
  disallowedTools?: string[];
  commandPolicy: ReturnType<typeof commandPolicyFor>;
  /** Secrets plus the caller's own additions, for the subprocess environment. */
  env: Record<string, string>;
}

/** The runtime-facing half of a prepared run, minus the prompt and session id. */
function runtimeInputOf(p: PreparedRunOk) {
  return {
    outputSchema: p.outputSchema,
    maxTurns: p.maxTurns,
    timeoutMs: p.timeoutMs,
    workingDirectory: p.workingDirectory,
    mcpServers: p.mcpServers,
    enableChrome: p.enableChrome,
    disableBuiltinTools: p.disableBuiltinTools,
    disallowedTools: p.disallowedTools,
    commandPolicy: p.commandPolicy,
    harnessRoot: p.harnessRoot,
    additionalEnv: p.env,
  };
}

/**
 * A live agent session, as the launcher hands it out: the runtime's session
 * plus the launcher's own prompt composition, so the caller sends plain
 * messages and doesn't have to know which turn is the first one.
 */
export interface LaunchedSession {
  /** The engine's session id — the same conversation across every turn. */
  readonly sessionId: string;
  /** True while a turn is in flight: a `send()` now steers it. */
  readonly busy: boolean;
  readonly closed: boolean;
  /**
   * Send a message. Resolves with the result of the turn it lands in — a new
   * turn when idle, the turn already running when `busy`.
   *
   * `turnContext` carries the per-message facts that change within one
   * conversation (who sent this one, the channel envelope). It is prepended to
   * the message rather than folded into the run context, which is rendered once
   * and belongs to the session as a whole.
   */
  send(prompt: string, opts?: SendOpts): Promise<SessionTurn>;
  /** Shut it down; `{ interrupt: true }` stops a turn in flight. See `SessionCloseOpts`. */
  close(opts?: SessionCloseOpts): Promise<void>;
}

export interface SendOpts {
  currentTime?: string;
  turnContext?: string;
}

/** How a session is opened: its idle bound, and who to tell when it ends. */
export interface SessionOpts {
  idleTimeoutMs?: number;
  onExit?: (reason: SessionExitReason) => void;
}

/** The outcome of a `send()`: the turn's result, and whether it was a steer. */
export interface SessionTurn {
  result: AgentResult;
  /**
   * True when this message joined a turn that was already running rather than
   * starting one of its own.
   *
   * The caller needs this. Both the message that started the turn and the one
   * that steered it settle on the same result, so whoever treats a result as
   * "my run finished" must know which of them owns it — otherwise one turn's
   * reply is delivered twice and billed twice.
   */
  steered: boolean;
}

/** Log the failures the engine reported, so they're in the process log beside the preflight ones. */
function logRuntimeFailures(failures: CapabilityMountFailure[]): void {
  for (const f of failures) {
    if (f.detectedBy !== "runtime") continue;
    console.warn(`[Launcher] Capability "${f.name}" is configured but failed to connect: ${f.reason}`);
  }
}

export function createLauncher(defaultRuntime: AgentRuntime, config: LauncherConfig) {
  const {
    agentDir,
    capabilitiesDir,
    resolversDir,
    workspace = workspaceDir(),
    coreSkillsDir = resolve(agentDir, "..", "skills", "core"),
    team = () => [],
    capabilityVars = async () => ({}),
    runtimeFor,
    ephemeralWorkspace = false,
  } = config;

  // The config journal, or nothing at all when the workspace isn't durable —
  // see `LauncherConfig.ephemeralWorkspace`. One decision in one place, because
  // a journal that is half on (snapshotting but not drift-checking, or the
  // reverse) is worse than either: the drift check reads what the snapshots
  // wrote, and the two disagreeing is exactly how phantom drift is reported.
  const journalMemory = ephemeralWorkspace
    ? async (): Promise<string[]> => []
    : (wd: string) => journalConfig(agentDir, wd);
  const watchMemory = ephemeralWorkspace
    ? async (): Promise<() => Promise<void>> => async () => {}
    : (wd: string) => watchJournal(agentDir, wd);
  const driftInMemory = ephemeralWorkspace
    ? async (): Promise<ConfigDrift[]> => []
    : (wd: string) => detectConfigDrift(agentDir, wd);

  /**
   * Everything a run needs before anything is executed: profile resolution,
   * placement, skill mounting, resolvers, the system prompt, the run-context
   * preamble, the permission policy and the capability servers.
   *
   * Shared by `launch` (one prompt, run to completion) and `launchSession` (a
   * live session, many turns). Keeping it in one place is what guarantees a
   * steered turn runs under exactly the permissions, capabilities and secrets
   * the first turn did — the alternative, a second setup path for sessions,
   * is how a session quietly ends up more privileged than a run.
   */
  async function prepareRun(input: AgentInput): Promise<PreparedRun> {
    // 1. Load agent config and apply profile overrides
    const baseAgent = await loadAgentConfig(agentDir);
    const roster = team();

    const profile = input.profile ? baseAgent.profiles?.[input.profile] : undefined;
    if (input.profile && !profile) {
      // Don't fail the run — a bad profile name shouldn't take down a scheduled
      // job — but never let it pass silently either.
      console.warn(
        `[Launcher] Unknown profile "${input.profile}" — ` +
          `running the base configuration. Known profiles: ` +
          `${Object.keys(baseAgent.profiles ?? {}).join(", ") || "(none)"}`
      );
    }
    // What this profile may reach back to the orchestrator's own MCP servers
    // for, which is nothing unless it says otherwise (MAT-170). Resolved before
    // the capability set because it decides whether the forwarding stub is part
    // of it: declaring nothing mounts no proxy tool at all, so default deny is
    // the absence of a capability rather than a check inside one.
    const proxyCapabilities = resolveProxyCapabilities(profile);
    const agent = {
      ...baseAgent,
      capabilities: withProxyStub(
        resolveProfileCapabilities(baseAgent.capabilities, profile),
        proxyCapabilities
      ),
      proxyCapabilities,
      resolvers: profile?.resolvers ?? baseAgent.resolvers,
      maxTurns: profile?.maxTurns ?? baseAgent.maxTurns,
      timeoutMs: profile?.timeoutMs ?? baseAgent.timeoutMs,
      enableChrome: profile?.enableChrome ?? baseAgent.enableChrome,
      configFiles: { ...baseAgent.configFiles, ...profile?.configFiles },
      runtime: profile?.runtime ?? baseAgent.runtime,
      grant: profile?.grant ?? baseAgent.grant,
      systemPrompt: profile?.systemPrompt,
      executor: profile?.executor ?? baseAgent.executor ?? DEFAULT_EXECUTOR,
    };

    // 1b. Placement. Before any filesystem work, any resolver and any
    // subprocess: does the executor this run asked for actually provide what
    // its capabilities need? A `persistent` run — the default, and every run
    // today — is always placeable, so this is a few file reads on the common
    // path.
    //
    // This refuses rather than downgrading. The failure it exists to prevent is
    // the quiet one: a browser capability mounted on a stateless container
    // hands the agent tools that open a browser with no logged-in session and
    // an egress IP that changes every run. That looks like working tools and
    // fails as a confusing mid-turn error, or worse, as an account lockout. A
    // run refused at placement names the capability and what it needed.
    //
    // The secret policy is part of the question: a capability whose `${VAR}`
    // the install keeps on the orchestrator is as unplaceable on a container as
    // one that needs the browser profile, and for the same reason — it would
    // mount with a blank credential. See ../executor/secrets.ts.
    const placement = await checkPlacement({
      capabilities: agent.capabilities,
      proxyCapabilities: agent.proxyCapabilities,
      enableChrome: agent.enableChrome,
      executor: agent.executor,
      capabilitiesDir,
      secretPolicy: await loadSecretPolicy(resolve(agentDir, "..")),
    });
    if (!placement.placeable) {
      const reason = describePlacementRefusal(placement);
      console.error(`[Launcher] ${reason}`);
      return { ok: false, refusal: reason };
    }
    if (proxyCapabilities.length > 0) {
      // Worth a line in the log of every run that has it: a proxied server is
      // a real credential being used on this machine on a container's behalf,
      // and "which run reached Linear?" should not need a guess.
      console.log(
        `[Launcher] Profile "${input.profile ?? "(base)"}" proxies MCP servers: ` +
          `${proxyCapabilities.join(", ")}`
      );
    }

    // The runtime for this run: the one the profile (or agent) names, if the
    // caller supplied a factory to build it; otherwise the launcher's default.
    let runtime = defaultRuntime;
    if (agent.runtime) {
      if (runtimeFor) {
        runtime = runtimeFor(agent.runtime);
        console.log(
          `[Launcher] Profile "${input.profile ?? "(base)"}" runtime: ${runtime.name}`
        );
      } else {
        // Loud, not silent: a profile that asked for a compliant harness and
        // quietly got the default one is the failure mode worth shouting about.
        console.warn(
          `[Launcher] Profile "${input.profile ?? "(base)"}" names runtime ` +
            `"${agent.runtime.type}" but no runtimeFor factory was supplied — ` +
            `running on the default runtime "${defaultRuntime.name}" instead.`
        );
      }
    }

    // 2. Ensure the working directory exists
    const workingDirectory = workspace;
    await mkdir(workingDirectory, { recursive: true });

    // 3. Bootstrap config (seed files, never overwrites existing)
    await bootstrapConfig(agentDir, workingDirectory);

    // 3b. Back up durable memory, and notice anything that vanished from it
    // while no run was in progress. Detection runs before the snapshot, so it
    // compares against what the previous run left behind — see
    // config-journal.ts. A backup must never take down a run, hence the catch.
    let configDrift: ConfigDrift[] = [];
    try {
      configDrift = (await driftInMemory(workingDirectory)) ?? [];
      for (const drift of configDrift) {
        console.warn(
          `[Launcher] ${drift.relPath} ${drift.deleted ? "was deleted" : "lost content"} ` +
            `outside a run — ${drift.removedLines.length} line(s) gone. ` +
            `Previous version: ${drift.snapshotPath}`
        );
      }
      await journalMemory(workingDirectory);
    } catch (err) {
      console.warn(`[Launcher] Config journal failed: ${(err as Error).message}`);
    }

    // 4. Mount skills (core + agent, or just what the profile grants), then
    //    link hooks into the workspace.
    //    A coding session's checkout shares this root, so ask git which of
    //    these paths are the repo's before touching any of them — a path it
    //    tracks is never the harness's to take (see `repoOwnedPaths`).
    const owned = await repoOwnedPaths(workingDirectory, [
      SKILLS_REL,
      SKILLS_SRC_REL,
      SETTINGS_REL,
    ]);
    await mountSkills(
      agentDir,
      coreSkillsDir,
      workingDirectory,
      profile?.skills,
      owned.has(SKILLS_REL)
    );
    await ensureSkillsSrcLink(agentDir, workingDirectory, owned.has(SKILLS_SRC_REL));
    const harnessRoot = resolve(agentDir, "..");
    await ensureHarnessClaudeConfig(harnessRoot, workingDirectory, owned.has(SETTINGS_REL));

    // 4. Run resolvers (pre-run data fetching, skipped on session resume)
    let resolverContext: Record<string, string> = {};
    if (agent.resolvers?.length && resolversDir && !input.sessionId) {
      const harnessRoot = resolve(resolversDir, "..");
      resolverContext = await runResolvers(agent.resolvers, resolversDir, {
        workingDirectory,
        harnessRoot,
      });
    }

    // 4b. Load and interpolate the system prompt. It is kept static (no per-run
    // values) so it stays a stable prefix for prompt caching — dynamic values
    // go in the run-context block below instead.
    const promptContext = { ...resolverContext, ...(input.context ?? {}) };
    const systemPrompt = await loadSystemPrompt(agentDir, promptContext, agent.systemPrompt);
    // Whether this run *is* the install's agent. A profile that replaced the
    // system prompt is a sub-agent, and the persona-shaped context below is
    // not addressed to it (see `AgentProfile.systemPrompt`).
    const isPersonaRun = !agent.systemPrompt;

    // 4c. Build run context preamble — placed AFTER the static system prompt and just
    // before the user message, so the volatile per-run values (identity, time,
    // paths) come last and don't bust the cacheable prefix.
    const contextLines: string[] = [
      `Origin channel: ${input.identity.originChannel}`,
      `Sender: ${input.identity.senderIdentity}`,
      `Trust tier: ${input.identity.trustTier}`,
    ];

    // Generated per-run values
    const now = input.now ?? new Date();
    const pst = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
    const year = pst.getFullYear();
    const month = String(pst.getMonth() + 1).padStart(2, "0");
    const day = String(pst.getDate());
    const dayName = pst.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();
    const ts = now.toISOString().replace(/:/g, "-").replace(/\..+/, "");
    const runDir = `runs/${year}-${month}/${day}_${dayName}`;
    contextLines.push(`Run record path: ${runDir}/run-record-${ts}.jsonl`);
    contextLines.push(`Artifacts directory: ${runDir}/artifacts/`);

    // The branch this session's work lives on, when the caller has a record of
    // one. A container's disk dies with the instance and its transcript does
    // not, so a resumed coding turn has to be *told* which branch to recover
    // from rather than remembering it — see `AgentInput.branch` and MAT-164.
    // Placed in the run context, with the other volatile per-run values, for
    // the same reason they are: it changes between turns of one conversation.
    if (input.branch) {
      contextLines.push(
        `Session branch: ${input.branch} — this session's work is on this ` +
          `branch. Check it out rather than guessing a name; if the workspace ` +
          `is empty, the container slept and this branch is where your work is.`
      );
    }

    // The marker that tells GitHub's webhooks which session a pull request
    // is, so its review, CI, conflict and merge reach this session however the
    // turn that opened it ended. See `AgentInput.sessionMarker`.
    if (input.sessionMarker) {
      contextLines.push(
        `Session marker: ${input.sessionMarker} — put this line, exactly, in ` +
          `the body of every pull request you open, in any repo. It is how ` +
          `the pull request's reviews, CI and merge find their way back to ` +
          `this session.`
      );
    }

    // Universal config: preferences. Part of the agent's own standing context,
    // so a sub-agent run (one that replaced the system prompt) doesn't get it.
    if (isPersonaRun) {
      try {
        const preferencesPath = resolve(workingDirectory, "config", "preferences.md");
        const preferences = (await readFile(preferencesPath, "utf-8")).trim();
        if (preferences) contextLines.push(`User preferences:\n${preferences}`);
      } catch {
        // preferences.md doesn't exist yet
      }
    }

    // Per-job files, keyed by stateKey (the job's purpose) and sanitized so the
    // read can't escape the workspace. Injected on any run that carries a
    // stateKey (scheduled runs and manual job triggers); ad-hoc chat passes no
    // stateKey and gets nothing here. A recurring job has two files:
    //   jobs/<key>.md  — the stable procedure (the job's canonical definition,
    //                    replacing the old per-job skill). Injected first so the
    //                    run has its playbook without depending on a skill.
    //   state/<key>.md — agent-maintained state (dedup markers, pauses) and
    //                    expiring human directives that carry between runs.
    if (input.stateKey) {
      const safeKey = input.stateKey.replace(/[^a-z0-9._-]/gi, "");
      if (safeKey) {
        try {
          const jobsPath = resolve(workingDirectory, "jobs", `${safeKey}.md`);
          const jobInstructions = (await readFile(jobsPath, "utf-8")).trim();
          if (jobInstructions) {
            contextLines.push(`Job instructions (jobs/${safeKey}.md):\n${jobInstructions}`);
          }
        } catch {
          // No instructions file — an ad-hoc or not-yet-defined job.
        }
        try {
          const statePath = resolve(workingDirectory, "state", `${safeKey}.md`);
          const jobState = (await readFile(statePath, "utf-8")).trim();
          if (jobState) contextLines.push(`Job state (state/${safeKey}.md):\n${jobState}`);
        } catch {
          // No state file yet — the job creates it on first use.
        }
      }
    }

    // Team directory — the people this instance serves and how to reach them,
    // from the same roster that drives inbound sender identity, so the addresses
    // the agent invites match the ones the auth gate trusts. Injected ONLY for
    // team-tier runs — a guest run must never receive these private addresses.
    // Also persona-shaped: a run that isn't the agent has no business holding
    // the agent's private roster or instructions addressed to the agent.
    if (input.identity.trustTier === "team" && isPersonaRun) {
      const directory = roster
        .filter((m) => m.emails.length > 0)
        .map(({ name, emails }) => {
          const [primary, ...alts] = emails;
          const altNote = alts.length > 0 ? ` (also: ${alts.join(", ")})` : "";
          return `- ${name}: ${primary}${altNote}`;
        });
      if (directory.length > 0) {
        contextLines.push(
          `Team directory (the people you serve — to put an event on someone's ` +
            `calendar, invite their primary email as an attendee):\n${directory.join("\n")}`
        );
      }

      // Per-member profiles and standing instructions (config/team/<member>.md).
      // These are private, so they're injected ONLY on team-tier runs — never
      // surfaced to a guest. Every *.md is read so new members are picked up
      // without code changes.
      try {
        const membersDir = resolve(workingDirectory, "config", "team");
        const memberFiles = (await readdir(membersDir))
          .filter((f) => f.endsWith(".md"))
          .sort();
        for (const file of memberFiles) {
          const content = (await readFile(resolve(membersDir, file), "utf-8")).trim();
          if (content) {
            contextLines.push(`Team member — ${file.replace(/\.md$/, "")}:\n${content}`);
          }
        }
      } catch {
        // No config/team/ directory yet
      }

      // Durable memory that disappeared between runs. Team-tier only: these
      // files are private, and only a team member can settle whether a removed
      // standing instruction still stands.
      const driftNote = describeConfigDrift(configDrift);
      if (driftNote) contextLines.push(driftNote);
    }

    // The agent's secrets go into a team run's environment, never a guest's.
    // The prompt carries only their names, so a value never enters the context.
    const secrets = input.identity.trustTier === "team" ? await loadAgentSecrets(agentDir) : {};
    const secretNames = Object.keys(secrets).sort();
    if (secretNames.length > 0) {
      contextLines.push(
        `Secrets in your environment (use as $NAME in a command; never print, echo or ` +
          `write out a value): ${secretNames.join(", ")}`
      );
    }

    // Profile/agent config files
    if (agent.configFiles) {
      for (const [key, relPath] of Object.entries(agent.configFiles)) {
        try {
          const fullPath = resolve(workingDirectory, relPath);
          const value = (await readFile(fullPath, "utf-8")).trim();
          if (value) contextLines.push(`${key}: ${value}`);
        } catch {
          // Config file doesn't exist — skip
        }
      }
    }

    // 6. Apply the permission policy (harness/permissions.json) on both axes —
    // the run's trust tier (who is asking) and its grant (what it may touch) —
    // default-deny. Filter the agent's declared capabilities to the granted
    // ones, and decide whether built-in agent tools are allowed.
    const trustTier = input.identity.trustTier;
    const grant = resolveGrant(agent.grant, trustTier);
    if (agent.grant && grant !== agent.grant) {
      console.log(
        `[Launcher] Grant "${agent.grant}" clamped to "${grant}" — trust tier is "${trustTier}"`
      );
    }
    const permissions = await loadPermissions(harnessRoot);
    const trustFiltered = agent.capabilities.length > 0
      ? filterCapabilitiesByPolicy(agent.capabilities, permissions, trustTier, grant)
      : { kept: [], dropped: [] };
    const baseToolsAllowed = isAllowed(permissions, trustTier, grant, BASE_TOOLS_KEY);

    if (trustFiltered.dropped.length > 0) {
      console.log(
        `[Launcher] Tier "${trustTier}" / grant "${grant}" dropped capabilities: ${trustFiltered.dropped.join(", ")}`
      );
    }
    if (!baseToolsAllowed) {
      console.log(`[Launcher] Tier "${trustTier}" / grant "${grant}" — built-in tools disabled`);
    }

    // Which *commands* the run may issue with the Bash tool it was granted.
    // base-tools is a superset — Bash reaches anything on the box — so the
    // capability filter above cannot tell an admin run from a user one on its
    // own. `input.approvedCommands` are this session's human-approved
    // escalations, replayed so a resumed run isn't blocked by the same rule
    // that stopped it.
    const commandPolicy = commandPolicyFor(grant, input.approvedCommands);

    const resolved = trustFiltered.kept.length > 0
      ? await resolveCapabilities(trustFiltered.kept, capabilitiesDir, {
          ...(await capabilityVars().catch((err) => {
            console.warn(`[Launcher] Couldn't read capability settings: ${err instanceof Error ? err.message : err}`);
            return {};
          })),
          HARNESS_ROOT: harnessRoot,
          CADDIE_WORKSPACE: workingDirectory,
        })
      : undefined;

    // Tell every capability server where the workspace is, for tools that hand
    // it files, the run's trust tier, for tools that narrow what they do on a
    // guest run, and who is on the team (ids and names only — guest runs get
    // this too, so never addresses), for `email_team`'s recipient list.
    // Only a local server has an environment to put them in. A hosted one is
    // someone else's process on someone else's machine; it is passed through
    // untouched.
    const teamEnv = JSON.stringify(roster.map(({ id, name }) => ({ id, name })));
    const mcpServers = resolved && Object.keys(resolved.servers).length > 0
      ? Object.fromEntries(
          Object.entries(resolved.servers).map(([name, server]) => [
            name,
            isHttpServer(server)
              ? server
              : {
                  ...server,
                  env: {
                    ...server.env,
                    CADDIE_WORKSPACE: workingDirectory,
                    CADDIE_TRUST_TIER: trustTier,
                    CADDIE_TEAM: teamEnv,
                  },
                },
          ])
        )
      : undefined;

    // A capability with unset credentials is skipped, not mounted broken. Log it
    // beside the trust-dropped ones so "why doesn't it have notion?" has one
    // place to look.
    if (resolved?.skipped?.length) {
      for (const { name, missingVars } of resolved.skipped) {
        console.log(
          `[Launcher] Capability "${name}" unavailable this run — unset: ${missingVars.join(", ")}`
        );
      }
    }

    // A capability that *is* configured but doesn't connect is the third
    // state, and the one the agent can't see for itself: without this its
    // tools are just absent, which reads exactly like "not set up" (MAT-169).
    // Hosted servers are probed here, before the prompt exists, so the failure
    // can be in the run context; a failed one isn't mounted, so what the agent
    // is told matches what it has. Local servers are left to the engine's own
    // report — see capability/mcp-preflight.ts for why.
    const mountFailures = mcpServers ? await preflightHostedServers(mcpServers) : [];
    for (const failure of mountFailures) {
      delete mcpServers![failure.name];
      console.warn(
        `[Launcher] Capability "${failure.name}" is configured but failed to connect — not mounted: ${failure.reason}`
      );
    }
    const mountedServers =
      mcpServers && Object.keys(mcpServers).length > 0 ? mcpServers : undefined;
    const mountNotice = describeMountFailures(mountFailures);
    if (mountNotice) contextLines.push(mountNotice);

    const enableChrome = agent.enableChrome || (resolved?.flags.includes("chrome") ?? false);

    // 7. Build full prompt: system prompt + context preamble + user prompt
    // Always prepend a fresh timestamp so the agent has the current time
    // even on session resumes (where the system prompt is not re-rendered).
    const currentTime = input.context?.currentTime;
    const timeHeader = currentTime ? `[Current time: ${currentTime}]\n\n` : "";
    const userPrompt = `${timeHeader}${input.prompt}`;

    const contextPreamble = contextLines.length > 0 ? contextLines.join("\n\n") + "\n\n---\n\n" : "";
    const fullPrompt = input.sessionId
      ? userPrompt
      : `${systemPrompt}\n\n---\n\n${contextPreamble}${userPrompt}`;

    return {
      ok: true,
      runtime,
      agentDir,
      workingDirectory,
      harnessRoot,
      systemPrompt,
      contextPreamble,
      maxTurns: agent.maxTurns ?? DEFAULT_MAX_TURNS,
      timeoutMs: agent.timeoutMs,
      outputSchema: agent.outputSchema,
      mcpServers: mountedServers,
      mountFailures,
      enableChrome,
      disableBuiltinTools: !baseToolsAllowed,
      disallowedTools: resolved?.disallowedTools,
      commandPolicy,
      env: {
        ...secrets,
        ...input.additionalEnv,
        // The code channel this run's session is, for `post_update` on this
        // machine: injected from the run's own record, after everything else,
        // so it is never the agent's to set. A cloud run has had it withheld by
        // the dispatcher and carries the placeholder instead (see
        // `BROKERED_SESSION_CHANNEL` in ../executor/protocol.ts).
        ...(input.sessionChannel && { CADDIE_SESSION_CHANNEL: input.sessionChannel }),
      },
    };
  }

  /**
   * Build the message actually sent to the engine.
   *
   * A first turn carries the system prompt and the run-context preamble. Every
   * later turn — a resume, or another turn of a live session — carries only the
   * message and a fresh timestamp, because the engine still has the rest.
   * `turnContext` is for the per-turn facts that *do* change between messages
   * in one conversation: who sent this one, and the channel envelope.
   */
  function composePrompt(
    prepared: PreparedRunOk,
    prompt: string,
    opts: {
      continuing: boolean;
      currentTime?: string;
      turnContext?: string;
      /**
       * Capabilities that failed to connect and that this conversation hasn't
       * been told about yet. A first turn already has them in its preamble;
       * this is how a continuing turn — a resume in a new process, or the turn
       * after the engine reported a failure of its own — hears about them.
       */
      mountFailures?: CapabilityMountFailure[];
    } = { continuing: false }
  ): string {
    const timeHeader = opts.currentTime ? `[Current time: ${opts.currentTime}]\n\n` : "";
    const turnContext = opts.turnContext ? `${opts.turnContext}\n\n---\n\n` : "";
    const failures = opts.continuing ? describeMountFailures(opts.mountFailures ?? []) : "";
    const notice = failures ? `${failures}\n\n---\n\n` : "";
    const userPrompt = `${notice}${turnContext}${timeHeader}${prompt}`;
    return opts.continuing
      ? userPrompt
      : `${prepared.systemPrompt}\n\n---\n\n${prepared.contextPreamble}${userPrompt}`;
  }

  /**
   * Launch an agent execution: one prompt, run to completion, process gone.
   */
  async function launch(input: AgentInput): Promise<AgentResult> {
    const prepared = await prepareRun(input);
    if (!prepared.ok) {
      return {
        success: false,
        output: null,
        rawText: "",
        sessionId: input.sessionId ?? "",
        error: prepared.refusal,
      };
    }

    const fullPrompt = composePrompt(prepared, input.prompt, {
      continuing: Boolean(input.sessionId),
      currentTime: input.context?.currentTime,
      mountFailures: prepared.mountFailures,
    });

    // 8. Execute via runtime, snapshotting journaled files as they change so a
    // team member's mid-run edit survives the agent overwriting the file.
    const stopWatching = await watchMemory(prepared.workingDirectory);
    let result;
    try {
      result = await prepared.runtime.execute({
        ...runtimeInputOf(prepared),
        prompt: fullPrompt,
        sessionId: input.sessionId,
      });
    } finally {
      await stopWatching();
      // 9. Snapshot whatever the run left in config/ and state/. This is the baseline the
      // next run's drift check compares against, so an edit the agent made
      // itself never looks like an out-of-band loss. In a `finally` because a
      // run that crashed still edited files, and a missed snapshot would show
      // up as phantom drift on the next run.
      try {
        const journaled = await journalMemory(prepared.workingDirectory);
        if (journaled?.length) {
          console.log(`[Launcher] Journaled config changes: ${journaled.join(", ")}`);
        }
      } catch (err) {
        console.warn(`[Launcher] Config journal failed: ${(err as Error).message}`);
      }
    }

    const capabilityFailures = [
      ...prepared.mountFailures,
      ...fromRuntimeReport(result.mcpFailures, prepared.mountFailures),
    ];
    logRuntimeFailures(capabilityFailures);
    return {
      success: !result.error,
      output: result.output,
      rawText: result.rawText,
      sessionId: result.sessionId,
      error: result.error,
      usage: result.usage,
      ...(capabilityFailures.length ? { capabilityFailures } : {}),
    };
  }

  /**
   * Launch a *live* agent session: the same setup as `launch`, but the engine
   * process stays up between turns.
   *
   * This is what makes steering possible (MAT-155). While a turn is running,
   * another message for the same conversation is injected into it instead of
   * starting a second, concurrent agent that can't see the first one's work.
   * Once the turn ends, the next message is simply the next turn of the same
   * Claude conversation — no re-sent system prompt, no history replayed as
   * text.
   *
   * The caller owns the session's lifetime and must `close()` it. It also
   * closes itself after `idleTimeoutMs` with no turn in flight, so a forgotten
   * session is bounded rather than permanent.
   *
   * Throws if the run can't be placed, if the runtime has no streaming support,
   * or if the engine never starts. A caller that can live without steering
   * should fall back to `launch` on a throw rather than failing the message.
   */
  async function launchSession(
    input: Omit<AgentInput, "prompt">,
    opts: SessionOpts = {}
  ): Promise<LaunchedSession> {
    const prepared = await prepareRun({ ...input, prompt: "" });
    if (!prepared.ok) throw new Error(prepared.refusal);
    if (!prepared.runtime.openSession) {
      throw new Error(
        `runtime "${prepared.runtime.name}" cannot hold a session open ` +
          `(no streaming input) — use launch() instead`
      );
    }

    const session: AgentRuntimeSession = await prepared.runtime.openSession({
      ...runtimeInputOf(prepared),
      sessionId: input.sessionId,
      idleTimeoutMs: opts.idleTimeoutMs,
      onExit: opts.onExit,
    });

    // The first turn carries the system prompt and run context; every later one
    // doesn't. A session opened with --resume is already continuing, so even its
    // first turn is a continuation.
    let continuing = Boolean(input.sessionId);

    // Every failure this conversation's process has had, and which of them the
    // agent has been told about. Preflight failures are in the first turn's
    // preamble; one the engine reports during a turn is told on the next.
    const failures: CapabilityMountFailure[] = [...prepared.mountFailures];
    const told = new Set(continuing ? [] : prepared.mountFailures.map((f) => f.name));

    // Journaling runs for the whole session, not per turn: a team member's
    // mid-session edit to config/ has to survive the agent overwriting the file
    // just as it does during a one-shot run.
    const stopWatching = await watchMemory(prepared.workingDirectory);
    let journaled = false;
    const finish = async () => {
      if (journaled) return;
      journaled = true;
      await stopWatching();
      try {
        const changed = await journalMemory(prepared.workingDirectory);
        if (changed?.length) {
          console.log(`[Launcher] Journaled config changes: ${changed.join(", ")}`);
        }
      } catch (err) {
        console.warn(`[Launcher] Config journal failed: ${(err as Error).message}`);
      }
    };

    return {
      get sessionId() {
        return session.sessionId;
      },
      get busy() {
        return session.busy;
      },
      get closed() {
        return session.closed;
      },
      async send(prompt, sendOpts = {}) {
        const untold = failures.filter((f) => !told.has(f.name));
        const fullPrompt = composePrompt(prepared, prompt, {
          continuing,
          currentTime: sendOpts.currentTime,
          turnContext: sendOpts.turnContext,
          mountFailures: untold,
        });
        continuing = true;
        for (const f of untold) told.add(f.name);
        // Read before the send, not after: once the message is in, the session
        // is busy either way and the distinction is gone.
        const steered = session.busy;
        try {
          const result = await session.send(fullPrompt);
          const reported = fromRuntimeReport(result.mcpFailures, failures);
          logRuntimeFailures(reported);
          failures.push(...reported);
          return {
            steered,
            result: {
              success: !result.error,
              output: result.output,
              rawText: result.rawText,
              sessionId: result.sessionId,
              error: result.error,
              usage: result.usage,
              ...(failures.length ? { capabilityFailures: [...failures] } : {}),
            },
          };
        } finally {
          if (session.closed) await finish();
        }
      },
      async close(closeOpts) {
        await session.close(closeOpts);
        await finish();
      },
    };
  }

  return { launch, launchSession };
}
