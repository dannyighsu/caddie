/**
 * Runner
 *
 * The other side of the wire: what executes a run *inside* an ephemeral
 * container.
 *
 * It is deliberately thin. The launcher is the harness's one implementation of
 * "run the agent", and it runs here unchanged — the same skills mount, the same
 * placement check, the same run-context assembly, the same permission policy.
 * The runner's whole job is to make the container look like the machine the
 * launcher expects before calling it:
 *
 *   1. Materialize the provisioned environment — as the agent's `.env`, which
 *      is where the launcher reads secrets from and how their names (never
 *      their values) reach the run context, and in `process.env`, which is
 *      where capability `${VAR}` references resolve from.
 *   2. Restore the session transcript, so `claude --resume <sessionId>` finds
 *      the conversation the orchestrator is continuing.
 *   3. Give git a credential, so pushing to the session's branch is possible
 *      at all.
 *   4. Launch.
 *   5. Get the turn's work onto a remote branch, whether or not the agent
 *      remembered to — see worktree.ts and MAT-164. The disk dies with the
 *      instance; the branch is the only state that survives.
 *   6. Report the branch that work is on, so the conversation can hold the
 *      name and hand it back on the next turn — the agent remembering it is
 *      exactly what must not be depended on.
 *   7. Export the transcript so the result can carry it home.
 *
 * Runs are tracked in memory by `runId` because the container is the thing that
 * holds them: it stays awake between turns (its inactivity timeout), and if it
 * sleeps, its runs are gone — which is exactly what the dispatcher's 404 branch
 * means. Nothing here persists; persistence is the orchestrator's job.
 */

import { mkdir, writeFile } from "fs/promises";
import { resolve } from "path";
import { randomUUID } from "crypto";
import { execFile } from "child_process";
import { promisify } from "util";
import type { AgentResult } from "../agent/types.js";
import type { RunDispatcher } from "./dispatch.js";
import { reviveInput, type RunRequest, type RunStatus } from "./protocol.js";
import { SECRETS_FILE } from "./secrets.js";
import { exportSession, restoreSession } from "./transcript.js";
import { secureWorkTree, describeSecuredWork } from "./worktree.js";

export interface RunnerConfig {
  /** The launcher, built for this container's agent dir and workspace. */
  launcher: RunDispatcher;
  /** The agent definition directory inside the container. */
  agentDir: string;
  /** The workspace the run executes in (`/workspace` in the image). */
  workspace: string;
  /** Home directory holding `.claude/projects`. Defaults to the real one. */
  home?: string;
  /**
   * How long a finished run's result is kept for collection. The dispatcher
   * polls every few seconds, so this only has to outlive a brief network
   * problem — not the conversation, which lives on the orchestrator.
   */
  resultTtlMs?: number;
}

const DEFAULT_RESULT_TTL_MS = 10 * 60 * 1000;

/** Quote a value for an `.env` line. */
function envLine(name: string, value: string): string {
  return `${name}="${value.replace(/(["\\$`])/g, "\\$1")}"`;
}

/**
 * Write the provisioned environment into the container.
 *
 * Both halves matter. The file is what the launcher reads (and what makes the
 * run context list the secret names the way a local run does); `process.env` is
 * what the MCP resolver interpolates `${VAR}` from when it builds capability
 * servers. Writing only one of the two produces a run that believes it has a
 * credential it can't use, or can use one it was never told about.
 */
export async function materializeEnv(
  env: Record<string, string>,
  agentDir: string
): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  const lines = Object.entries(env).map(([name, value]) => envLine(name, value));
  await writeFile(resolve(agentDir, SECRETS_FILE), `${lines.join("\n")}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  for (const [name, value] of Object.entries(env)) process.env[name] = value;
}

/**
 * Give git a credential, so a session can push at all.
 *
 * `GH_TOKEN` in the environment is enough to make `gh` authenticated, but not
 * `git`: a bare `git push` to an https remote has no credential helper in this
 * image and fails on an interactive prompt that nobody can answer. `gh auth
 * setup-git` installs the helper that bridges the two, and it is idempotent.
 *
 * Never fatal. A container with no token is one where a coding session can read
 * but not contribute, and that is a thing to report — at the point a push
 * actually fails, with the git error attached — rather than a reason to refuse
 * every run including the ones that need no remote at all.
 */
export async function setupGitCredential(): Promise<void> {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) return;
  try {
    await promisify(execFile)("gh", ["auth", "setup-git"]);
  } catch (err) {
    console.warn(
      `[Runner] gh auth setup-git failed, so pushing may not work: ` +
        `${(err as Error).message}`
    );
  }
}

/**
 * What to call this session in a WIP commit or a rescue branch. The lane is the
 * conversation, so it is stable across the session's turns — which is what
 * makes a second rescue fast-forward the first one's branch rather than
 * scattering one branch per turn.
 */
function laneLabel(input: { lane?: string; sessionId?: string }): string {
  return input.lane ?? input.sessionId ?? "unknown";
}

interface TrackedRun {
  status: RunStatus;
  finishedAt?: number;
}

export function createRunner(config: RunnerConfig) {
  const {
    launcher,
    agentDir,
    workspace,
    home,
    resultTtlMs = DEFAULT_RESULT_TTL_MS,
  } = config;

  const runs = new Map<string, TrackedRun>();

  function sweep(): void {
    const cutoff = Date.now() - resultTtlMs;
    for (const [id, run] of runs) {
      if (run.finishedAt !== undefined && run.finishedAt < cutoff) runs.delete(id);
    }
  }

  /** Whether a run is in flight. The "don't sleep" signal, and the gate on `start`. */
  function busyNow(): boolean {
    for (const run of runs.values()) {
      if (run.status.status === "running") return true;
    }
    return false;
  }

  /** Execute one run to completion. Never throws: a crash is a failed result. */
  async function execute(runId: string, request: RunRequest): Promise<void> {
    const input = reviveInput(request.input);
    let result: AgentResult;
    try {
      await materializeEnv(request.env, agentDir);
      // After materializeEnv, which is what puts GH_TOKEN in `process.env`.
      await setupGitCredential();
      if (request.transcript) {
        const path = await restoreSession(request.transcript, { workspace, home });
        console.log(`[Runner] Restored session ${request.transcript.sessionId} to ${path}`);
      }
      result = await launcher.launch(input);
    } catch (err) {
      const message = err instanceof Error ? err.stack || err.message : String(err);
      console.error(`[Runner] Run ${runId} threw: ${message}`);
      result = {
        success: false,
        output: null,
        rawText: "",
        sessionId: input.sessionId ?? "",
        error: `The ephemeral runner failed before the agent returned: ${message}`,
      };
    }

    // Get the turn's work somewhere that outlives the container, whether or not
    // the agent remembered to — including when the run threw, which is the case
    // most likely to have left an unpushed tree. Appended to the result rather
    // than logged, because the person reading the turn is the one who needs to
    // know the agent's account of it was incomplete. See worktree.ts.
    const secured = await secureWorkTree(workspace, laneLabel(input));
    const note = describeSecuredWork(secured);
    if (note) {
      console.log(`[Runner] ${secured.kind}: ${note.replace(/\s+/g, " ")}`);
      result = { ...result, rawText: `${result.rawText}\n\n${note}`.trim() };
    }

    // Carry the branch home so the conversation can hold it and the next turn
    // can be handed it instead of recalling it (MAT-164, `AgentResult.branch`).
    // Taken from `secureWorkTree`, which read it off the work tree — so what
    // travels is where the code *is*, including when the turn created the
    // branch, switched to another one, or had its work rescued onto
    // `wip/<lane>`. A run with no repo in its workspace reports none, which is
    // what keeps most cloud runs from recording a branch they never had.
    if (secured.branch) result = { ...result, branch: secured.branch };

    // Export even on failure. A run that errored mid-conversation is one the
    // person may still reply to, and it's the one whose transcript a human most
    // wants to read.
    const transcript = result.sessionId
      ? await exportSession(result.sessionId, { workspace, home }).catch(() => null)
      : null;

    runs.set(runId, {
      status: { status: "done", result, ...(transcript ? { transcript } : {}) },
      finishedAt: Date.now(),
    });
    sweep();
  }

  return {
    /**
     * Accept a run and start it. Returns the id to poll, or `null` when a run
     * is already in flight here.
     *
     * One run at a time, deliberately. This process has one workspace and one
     * Claude config directory, so a second concurrent run would clone into the
     * same tree, resume into the same transcript store, and corrupt the first.
     * The lane, not the runner, is what provides parallelism: two conversations
     * are two lanes are two containers. Refusing is therefore the correct
     * answer rather than a limitation — and it has to be the runner's answer,
     * because the Worker that routes by lane cannot see what a container is
     * doing.
     */
    start(request: RunRequest): string | null {
      if (busyNow()) return null;
      const runId = randomUUID();
      runs.set(runId, { status: { status: "running" } });
      // Deliberately not awaited: `POST /run` answers immediately and the
      // dispatcher polls. `execute` never rejects, so there is nothing to
      // unhandle.
      void execute(runId, request);
      return runId;
    },

    /** The run's status, or null if this container never had it (or forgot it). */
    status(runId: string): RunStatus | null {
      return runs.get(runId)?.status ?? null;
    },

    /** Whether any run is still in flight — the container's "don't sleep" signal. */
    busy: busyNow,
  };
}

export type Runner = ReturnType<typeof createRunner>;
