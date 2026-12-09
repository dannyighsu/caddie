/**
 * Harness Integration
 *
 * Creates and caches the runtime + launcher from @caddie/harness.
 * All API routes use getLauncher() to access the shared instance.
 */

import { resolve } from "path";
import {
  createRuntime,
  createLauncher,
  createDispatcher,
  createRemoteDispatcher,
  createMcpProxyHost,
  loadAgentSecrets,
  loadSecretPolicy,
  workspaceDir,
} from "@caddie/harness";
import type {
  AgentConfig,
  AgentInput,
  AgentResult,
  ExecutorClass,
  LaunchedSession,
  RunDispatcher,
  SessionExitReason,
} from "@caddie/harness";
import { mkdir, readFile } from "fs/promises";
import { alertOwnerOnApiFailure } from "./run-alerts";
import { teamRoster } from "./team";
import { getSetting } from "./db";
import { ARTIFACTS_SETTING_KEY, capabilityVarsOf, type ArtifactsSettings } from "./artifacts-settings";
import { linearAccessToken } from "./linear";
import { releaseLaneHead } from "./lane-gate";

// The harness package lives alongside the portal in the monorepo
const repoRoot = resolve(process.cwd(), "..");
const harnessRoot = resolve(repoRoot, "harness");

/** The agent's working directory. */
export const workspace = workspaceDir();

export const resolversDir = resolve(harnessRoot, "resolvers");
/** The agent definition: agent.json, SYSTEM.md, PERSONA.md, skills, seed config. */
export const agentDir = resolve(harnessRoot, "agent");
/** Shared, instance-agnostic skills mounted for the agent. */
export const coreSkillsDir = resolve(harnessRoot, "skills", "core");

/** The agent's agent.json. */
export async function getAgentConfig(): Promise<AgentConfig> {
  const content = await readFile(resolve(agentDir, "agent.json"), "utf-8");
  return JSON.parse(content) as AgentConfig;
}

/**
 * Create (if needed) and return today's run-artifacts directory, scoped by
 * `scope` — e.g. `telegram-<chatId>`, `email-<threadId>`. Inbound attachments
 * land here, kept apart from the agent's own artifacts (feed-scan snapshots and
 * the like) and from each other's conversations.
 *
 * Dated in PST, matching the rest of the run tree.
 */
export async function runArtifactsDir(scope: string): Promise<string> {
  const now = new Date();
  const pst = new Date(now.toLocaleString("en-US", { timeZone: "America/Los_Angeles" }));
  const year = pst.getFullYear();
  const month = String(pst.getMonth() + 1).padStart(2, "0");
  const day = String(pst.getDate());
  const dayName = pst.toLocaleDateString("en-US", { weekday: "long" }).toLowerCase();

  const dir = resolve(
    workspace,
    "runs",
    `${year}-${month}`,
    `${day}_${dayName}`,
    "artifacts",
    scope,
  );
  await mkdir(dir, { recursive: true });
  return dir;
}

/**
 * Capability `${VAR}` values kept in the portal's settings instead of the
 * environment: the `artifacts` capability's (Settings → Artifacts) and the
 * `linear` capability's app token (Settings → Linear), refreshed if it's near
 * expiry. A Linear token that can't be had leaves `linear` unmounted.
 */
export async function capabilityVars(): Promise<Record<string, string>> {
  const linearToken = await linearAccessToken().catch((err) => {
    console.error("[Linear] No access token for this run:", err);
    return null;
  });
  return {
    ...capabilityVarsOf(await getSetting<ArtifactsSettings>(ARTIFACTS_SETTING_KEY)),
    ...(linearToken ? { LINEAR_ACCESS_TOKEN: linearToken } : {}),
  };
}

let launcherInstance: RunDispatcher | null = null;

/**
 * The ephemeral executor, or null on an install that has none configured.
 *
 * Both values are required: an endpoint without a token would mean posting the
 * install's runs at an unauthenticated service. A run that asks for `ephemeral`
 * on an install without one fails with that reason rather than quietly
 * executing on this machine — see the dispatcher.
 */
function ephemeralExecutor(): RunDispatcher | null {
  const endpoint = process.env.EXECUTOR_ENDPOINT;
  const token = process.env.EXECUTOR_TOKEN;
  if (!endpoint || !token) return null;
  return createRemoteDispatcher({
    endpoint,
    token,
    workspace,
    // Where a brokered `reply` or `email_team` from the container is executed:
    // this process's own control API, on loopback. The container never reaches
    // it — it queues the call and the dispatcher's poll brings it here, which is
    // the whole of MAT-161. Same default as the agent's tools use locally.
    controlUrl: `${process.env.PORTAL_URL ?? "http://localhost:3000"}/api/control`,
    // The install's own secrets, filtered by harness/secrets.json. The portal's
    // settings-held capability values (artifacts, Linear) are deliberately not
    // included: they are host-only, and the capabilities that need them refuse
    // ephemeral placement anyway. Still true with the MCP proxy below: a
    // proxied capability's token is used *here*, and what reaches the
    // container is the tool result.
    //
    // The one value the portal adds is the model credential. A container has no
    // Claude login and no keychain, so the subscription travels as the
    // long-lived OAuth token `claude setup-token` mints. It is read from the
    // portal's own environment rather than the agent's `.env` on purpose: the
    // runtime's env allowlist refuses to pass it to a local run (claude-code.ts
    // § AGENT_ENV_DENY), so lending the subscription to cloud runs does not
    // also move this machine's runs onto it.
    secrets: async () => ({
      ...(await loadAgentSecrets(agentDir)),
      ...(process.env.CLAUDE_CODE_OAUTH_TOKEN
        ? { CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN }
        : {}),
    }),
    policy: secretPolicy,
    // Release this lane's place in the message queue the moment the run has
    // claimed the lane (or finally failed to), so the next message gets far
    // enough to be steered into this turn rather than racing it there. See
    // ./lane-gate and MAT-177.
    onDispatched: releaseLaneHead,
    // The orchestrator's own MCP servers, for a profile that declares
    // `proxyCapabilities` (MAT-170). It is handed the same `${VAR}`
    // substitutions the launcher uses — including `capabilityVars`, which is
    // where the Linear app token actually lives — because the whole point is
    // that a proxied server runs here, with this machine's credentials, while
    // the container gets only the tools.
    //
    // Wiring it grants nothing: which servers a run may reach is read per run
    // from the profile, and defaults to none.
    mcpProxy: createMcpProxyHost({
      agentDir,
      capabilitiesDir: resolve(harnessRoot, "capabilities"),
      provided: async () => ({
        ...(await capabilityVars().catch((err) => {
          console.warn("[McpProxy] Couldn't read capability settings:", err);
          return {};
        })),
        HARNESS_ROOT: harnessRoot,
        CADDIE_WORKSPACE: workspace,
      }),
    }),
  });
}

/**
 * The export policy, read per cloud run.
 *
 * Read when a run needs it rather than at boot, and it has to be *asked for*
 * by the code that needs it. The previous shape was a module-level snapshot
 * that a boot step filled in, and nothing ever called that step: the
 * dispatcher held a deny-all policy for the life of the process, every secret
 * was withheld, and a cloud run reached the container with no model credential
 * and died inside the agent with "Not logged in". A missing initializer should
 * not be able to look like a policy decision.
 *
 * It was then also memoized, because the policy was one committed file that
 * changed with a deploy. It isn't any more: `harness/secrets.local.json` is
 * this install's own, edited by hand on this machine, and the agent's `.env`
 * beside it is deliberately re-read every run "so a new token needs no
 * restart". A policy that needed one would make that half true — add the token
 * to `.env`, add the name to the overlay, and cloud runs go on withholding it
 * until somebody thinks to restart the portal. Two small file reads per cloud
 * run buys that away.
 */
function secretPolicy(): ReturnType<typeof loadSecretPolicy> {
  return loadSecretPolicy(harnessRoot);
}

function getRawLauncher(): RunDispatcher {
  if (!launcherInstance) {
    const runtime = createRuntime({
      options: {
        model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
        effort: process.env.CLAUDE_EFFORT ?? "medium",
      },
    });
    // Expose harness root for MCP capability env var resolution
    process.env.HARNESS_ROOT = harnessRoot;

    const launcher = createLauncher(runtime, {
      // A profile may name its own runtime (compliant mode); build it per run.
      runtimeFor: createRuntime,
      agentDir,
      capabilitiesDir: resolve(harnessRoot, "capabilities"),
      resolversDir,
      workspace,
      team: teamRoster,
      capabilityVars,
    });

    // One chokepoint for "which machine runs this?", so every entry point gets
    // the same answer: the launcher for persistent runs, the remote executor
    // for ephemeral ones. See docs/EXECUTORS.md.
    launcherInstance = createDispatcher({
      agentDir,
      persistent: launcher,
      ephemeral: ephemeralExecutor() ?? undefined,
    });
  }
  return launcherInstance;
}

/**
 * The shared launcher, wrapped so that every launch site — inbound channel
 * messages, the console run route, the control API, and the scheduler — routes
 * through one chokepoint that alerts the owner on any API-layer failure. Keeps
 * "detect a failed run and email the owner" in a single place instead of scattered
 * across callers where a new entry point could silently skip it.
 */
export function getLauncher() {
  const launcher = getRawLauncher();
  return {
    /**
     * Open a live session (see lib/live-sessions.ts). Each turn goes through
     * the same owner-alert and workspace-index wrapping a one-shot run gets —
     * a turn is a run as far as those are concerned, and a session that only
     * ever fails must still reach the owner.
     */
    async launchSession(
      input: Omit<AgentInput, "prompt">,
      opts: { idleTimeoutMs?: number; onExit?: (reason: SessionExitReason) => void } = {}
    ): Promise<LaunchedSession> {
      // Optional on RunDispatcher: only an executor with a local agent process
      // can hold a session open. A throw here is handled — lib/live-sessions.ts
      // falls back to one-shot runs — so say why rather than failing opaquely.
      if (!launcher.launchSession) {
        throw new Error("this run's executor cannot hold a session open");
      }
      const session = await launcher.launchSession(input, opts);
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
        async send(prompt, sendOpts) {
          try {
            const turn = await session.send(prompt, sendOpts);
            await alertOwnerOnApiFailure(turn.result);
            return turn;
          } finally {
            import("./workspace-index")
              .then((m) => m.requestIndexSync())
              .catch(() => {});
          }
        },
        close: () => session.close(),
      };
    },
    async launch(input: AgentInput): Promise<AgentResult> {
      try {
        const result = await launcher.launch(input);
        // Best-effort and no-op unless this was an API-layer failure.
        await alertOwnerOnApiFailure(result);
        return result;
      } finally {
        // Whatever the outcome, the run may have written files worth indexing.
        // Imported lazily: the indexer is optional and loads nothing until used.
        import("./workspace-index")
          .then((m) => m.requestIndexSync())
          .catch(() => {});
      }
    },
  };
}

/**
 * The executor class a profile's runs are placed on, from `agent.json` —
 * `undefined` for a run with no profile, which is the base configuration.
 *
 * The inbound path needs this before the first run of a thread exists, because
 * the answer decides how the answer is delivered: a cloud run cannot call
 * `reply()`, so its conversation relays the run's final text instead (see
 * ./messaging). A read failure is not worth failing a message over — the
 * launcher re-reads the same file and is the real authority on placement — so it
 * degrades to "unknown" and the message is handled as a persistent one.
 */
export async function profileExecutor(
  profile: string | undefined
): Promise<ExecutorClass | undefined> {
  if (!profile) return undefined;
  try {
    const agent = await getAgentConfig();
    const declared = agent.profiles?.[profile]?.executor ?? agent.executor;
    return declared as ExecutorClass | undefined;
  } catch (err) {
    console.error(`[Harness] Could not read the executor for profile "${profile}":`, err);
    return undefined;
  }
}
