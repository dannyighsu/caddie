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
 *      the conversation the orchestrator is continuing, and write this turn's
 *      inbound attachments into the workspace, repointing the prompt at them —
 *      it names them by a path on the orchestrator's disk.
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
 * It also holds the **control broker** — the queue a run's `reply` or
 * `email_team` lands in, drained by the orchestrator's own poll and answered
 * from there. The container never reaches the control API itself; see
 * ./control-broker.ts and MAT-161.
 *
 * **And it holds the run's agent process open, so the turn can be steered**
 * (MAT-177). The run is executed through `launchSession` rather than `launch`:
 * same placement, same policy, same skills, but the engine is fed on stdin
 * instead of by argument, which is the only way a message that arrives
 * mid-turn has anywhere to go. `steer()` injects it into that process as
 * another message in the turn already running — *not* as a second run. The one
 * run at a time invariant is untouched: there is still exactly one run, one
 * clone and one transcript per container. A runtime that cannot hold a session
 * open falls back to the one-shot `launch`, and `steer()` then refuses, which
 * is what the dispatcher's floor is for.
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
import type { AgentInput, AgentResult } from "../agent/types.js";
import type { LaunchedSession } from "../agent/launcher.js";
import type { RunDispatcher } from "./dispatch.js";
import {
  reviveInput,
  type ControlResult,
  type RunRequest,
  type RunStatus,
  type SteerResult,
} from "./protocol.js";
import {
  describeMissingAttachments,
  materializeAttachments,
  rewriteAttachmentPaths,
  type WireAttachment,
} from "./attachments.js";
import { createControlBroker } from "./control-broker.js";
import { SECRETS_FILE } from "./secrets.js";
import { exportSession, restoreSession } from "./transcript.js";
import { secureWorkTree, describeSecuredWork } from "./worktree.js";
import { trustWorkspace } from "./workspace-trust.js";
import { writeSeededGitExclude } from "./seeded-paths.js";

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
   * Where inside the container the agent's tools post control calls, e.g.
   * `http://127.0.0.1:8081/control`. Written into the run's environment as
   * `CADDIE_CONTROL_URL`, which is what makes `reply` and `email_team` post to
   * the broker instead of to a portal that isn't reachable from here. Omit on
   * a runner with no broker in front of it and those tools fail as they would
   * with no portal — which is the honest outcome, not a silent no-op.
   */
  controlUrl?: string;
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
  /**
   * The live agent process this run is executing in, while it is running. What
   * `steer()` injects into, and null for a run executing one-shot because the
   * runtime cannot hold a session open. Cleared when the run ends, so a steer
   * can never reach a process that has already answered.
   */
  session?: LaunchedSession | null;
}

export function createRunner(config: RunnerConfig) {
  const {
    launcher,
    agentDir,
    workspace,
    home,
    controlUrl,
    resultTtlMs = DEFAULT_RESULT_TTL_MS,
  } = config;

  const runs = new Map<string, TrackedRun>();
  const control = createControlBroker();

  /**
   * Polls parked on `statusAwait`, woken when a run finishes.
   *
   * A long poll waits on two things — a queued control call, or the run ending
   * — and only the broker can signal the first. Without this the poll that
   * happens to be parked when a run completes waits out its full hold before
   * reporting a result that was ready immediately, which lands as seconds of
   * dead air at the end of every cloud turn.
   */
  let finishWatchers: Array<() => void> = [];

  function announceFinished(): void {
    const waiting = finishWatchers;
    finishWatchers = [];
    for (const wake of waiting) wake();
  }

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

  /**
   * Run the turn, with the engine process held open so it can be steered.
   *
   * `launchSession` is the same run as `launch` — same placement check, same
   * capabilities, same permission policy, same prompt composition — differing
   * only in that the engine reads its messages from stdin. That difference is
   * the entire feature: a message arriving while this turn works has somewhere
   * to go (`steer`), instead of being refused and dropped.
   *
   * The session is registered on the tracked run *before* the first message, so
   * a steer that arrives in the first seconds of a long turn finds it. It is
   * closed, and unregistered, in the `finally` — a run that has answered must
   * not be steerable.
   *
   * Falls back to the one-shot `launch` when a session can't be opened at all:
   * a runtime with no streaming input, an engine that wouldn't start, or a run
   * the placement check refuses. The turn still runs; it just can't be steered,
   * and `steer()` says so rather than pretending. The fallback is
   * unconditional on purpose — a run that was refused placement reaches the
   * same refusal inside `launch` a moment later, and returns it as a failed
   * result with its own message, which is better than this guessing which kind
   * of throw it was holding.
   */
  async function runTurn(runId: string, input: AgentInput): Promise<AgentResult> {
    const { prompt, ...sessionInput } = input;
    let session: LaunchedSession | null = null;
    try {
      // `idleTimeoutMs: 0` disables the idle shutdown: this session's lifetime
      // is exactly this run's, and it is closed below. An idle timer would
      // otherwise race the turn's own completion.
      session = (await launcher.launchSession?.(sessionInput, { idleTimeoutMs: 0 })) ?? null;
    } catch (err) {
      console.warn(
        `[Runner] Run ${runId} could not hold a session open, so this turn ` +
          `cannot be steered: ${err instanceof Error ? err.message : err}`
      );
    }
    if (!session) return launcher.launch(input);

    const tracked = runs.get(runId);
    if (tracked) runs.set(runId, { ...tracked, session });
    try {
      const turn = await session.send(prompt, {
        currentTime: input.context?.currentTime,
      });
      return turn.result;
    } finally {
      const current = runs.get(runId);
      if (current) runs.set(runId, { ...current, session: null });
      await session.close().catch((err) => {
        console.warn(
          `[Runner] Couldn't close the session for run ${runId}: ` +
            `${err instanceof Error ? err.message : err}`
        );
      });
    }
  }

  /** Execute one run to completion. Never throws: a crash is a failed result. */
  async function execute(runId: string, request: RunRequest): Promise<void> {
    let input = reviveInput(request.input);
    let result: AgentResult;
    try {
      await materializeEnv(request.env, agentDir);
      // Deliberately `process.env` and not the agent's `.env`: it is a local
      // address, not a secret, and everything in that file is listed to the run
      // as a secret it holds. The runtime's environment allowlist carries it
      // through to the agent's process (see runtime/claude-code.ts).
      if (controlUrl) process.env.CADDIE_CONTROL_URL = controlUrl;
      // After materializeEnv, which is what puts GH_TOKEN in `process.env`.
      await setupGitCredential();
      // Answer the trust dialog nobody is here to answer, so the repo cloned
      // into the workspace gets its own `.claude/settings.json` honoured
      // instead of silently discarded. Never fatal: a run whose project
      // settings are ignored is degraded, not impossible, and refusing to
      // start is the worse of the two. See ./workspace-trust.ts.
      try {
        if (await trustWorkspace({ workspace, home })) {
          console.log(`[Runner] Recorded trust for ${workspace}`);
        }
      } catch (err) {
        console.warn(
          `[Runner] Could not record workspace trust, so the repo's own ` +
            `.claude/settings.json will be ignored: ${(err as Error).message}`
        );
      }
      // Keep the agent's seeded home out of the checkout's `git status`, so the
      // session's own `git add -A` is as safe as the runner's. A no-op when the
      // workspace isn't a repo, which is every run that isn't a coding session.
      // The turn that *clones* does it itself (`cloud-coding-session`), because
      // the clone happens after this point; this covers every turn after it.
      await writeSeededGitExclude(workspace);
      // The inbound files this turn's prompt names: written here, and the
      // prompt repointed at them. The paths in it are the orchestrator's,
      // which is a disk this process cannot see — see ./attachments.ts.
      if (request.attachments?.length) {
        const { paths, missing } = await materializeAttachments(
          request.attachments,
          workspace
        );
        const note = describeMissingAttachments(missing);
        input = {
          ...input,
          prompt:
            rewriteAttachmentPaths(input.prompt, paths) +
            (note ? `\n\n---\n\n${note}` : ""),
          ...(input.attachments
            ? {
                attachments: input.attachments.map((a) => ({
                  ...a,
                  path: paths.get(a.path) ?? a.path,
                })),
              }
            : {}),
        };
        console.log(
          `[Runner] Materialized ${paths.size}/${request.attachments.length} ` +
            `attachment(s) for run ${runId}` +
            (missing.length > 0
              ? `; absent: ${missing.map((m) => m.fileName).join(", ")}`
              : "")
        );
      }
      if (request.transcript) {
        const path = await restoreSession(request.transcript, { workspace, home });
        console.log(`[Runner] Restored session ${request.transcript.sessionId} to ${path}`);
      }
      result = await runTurn(runId, input);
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
    // Anything the agent queued and never got an answer to is dead now: the
    // run that would have authorized it has ended, so no poll will collect it.
    // Failing it is kinder than leaving a tool blocked until the container
    // sleeps, and it is the orchestrator's refusal message in miniature.
    control.abortAll(
      "The run ended before the orchestrator answered this call, so it was not performed."
    );
    announceFinished();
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
     *
     * What the refusal must not be is the *end* of the message. The caller
     * reads `busyRunId()` off the 409 and `steer()`s that run instead, so the
     * second message joins the turn that already owns the clone. One run at a
     * time, still; one message per run, no longer. See MAT-177.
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

    /**
     * The run holding this container right now, or null when nothing is.
     *
     * This is what makes the 409 on `POST /run` actionable rather than a dead
     * end: the dispatcher is told *which* run owns the lane's one workspace, so
     * it can send the message there instead of dropping it (MAT-177).
     */
    busyRunId(): string | null {
      for (const [id, run] of runs) {
        if (run.status.status === "running") return id;
      }
      return null;
    },

    /**
     * Inject a message into the turn `runId` is running.
     *
     * This adds no second run. There is one engine process, one clone and one
     * transcript, and this is another message in the turn that already owns
     * them — the same thing `ClaudeCodeStreamSession` does for the persistent
     * executor (MAT-155), reached over HTTP because the orchestrator is on
     * another machine. The engine picks it up at its next tool boundary, so a
     * mid-turn correction lands promptly rather than instantly.
     *
     * Refuses, with a reason, when there is nothing to steer: an unknown or
     * finished run, a turn that is between messages rather than working, or a
     * run executing one-shot because no session could be opened. A refusal is
     * the dispatcher's cue to hold the message and run it next, which is why
     * the reason is written for a person to read.
     *
     * The busy check and the injection are deliberately in one synchronous
     * step. `session.busy` going false is what makes an injection a *new* turn
     * whose result nobody collects, and only an IO callback can flip it — so
     * reading it and writing the message without an `await` in between is what
     * makes "steer, or refuse" an honest choice rather than a race. The files
     * this message brought are written *before* that step and never inside it,
     * which is why they are the only `await` here and why the run is looked up
     * again afterwards: a turn can finish while bytes are hitting the disk.
     */
    async steer(
      runId: string,
      prompt: string,
      attachments: WireAttachment[] = []
    ): Promise<SteerResult> {
      const existing = runs.get(runId);
      if (!existing) {
        return { steered: false, reason: "this container has no run by that id" };
      }
      if (existing.status.status !== "running") {
        return { steered: false, reason: "that run has already finished" };
      }

      // The uploads this message came with. Same treatment as a run's (see
      // `execute`): written into this workspace, and the text repointed at them,
      // because the paths in it are the orchestrator's.
      let message = prompt;
      if (attachments.length > 0) {
        const { paths, missing } = await materializeAttachments(attachments, workspace);
        const note = describeMissingAttachments(missing);
        message = rewriteAttachmentPaths(prompt, paths) + (note ? `\n\n---\n\n${note}` : "");
        console.log(
          `[Runner] Materialized ${paths.size}/${attachments.length} attachment(s) ` +
            `for a steer of run ${runId}` +
            (missing.length > 0
              ? `; absent: ${missing.map((m) => m.fileName).join(", ")}`
              : "")
        );
      }

      // --- No `await` past this line. ---
      const tracked = runs.get(runId);
      if (!tracked) {
        return { steered: false, reason: "this container has no run by that id" };
      }
      if (tracked.status.status !== "running") {
        return { steered: false, reason: "that run has already finished" };
      }
      const session = tracked.session;
      if (!session) {
        return {
          steered: false,
          reason:
            "that run is executing one-shot — no agent session could be held " +
            "open for it, so there is no input to inject into",
        };
      }
      if (session.closed) {
        return { steered: false, reason: "that run's agent session has ended" };
      }
      if (!session.busy) {
        return {
          steered: false,
          reason: "that run has no turn in flight to join right now",
        };
      }
      // Not awaited: this settles when the *turn* ends, and the turn's own
      // caller in `execute` is what collects that result. Both promises are the
      // same promise — there is one turn — so awaiting here would hold the HTTP
      // response open for the rest of the run. The rejection is already
      // reported through `execute`; swallow it so this doesn't surface as an
      // unhandled rejection.
      void session.send(message).catch(() => {});
      console.log(`[Runner] Steered run ${runId} with a message from the orchestrator`);
      return { steered: true, runId };
    },

    /** The run's status, or null if this container never had it (or forgot it). */
    status(runId: string): RunStatus | null {
      const tracked = runs.get(runId);
      if (!tracked) return null;
      const pending = control.drain();
      return pending.length > 0 ? { ...tracked.status, pending } : tracked.status;
    },

    /**
     * The run's status, held until there is something to say: a queued control
     * call, the run finishing, or `timeoutMs`.
     *
     * This is what makes a brokered `reply` feel like a local one. The
     * dispatcher's plain poll runs on a multi-second timer, and a person
     * waiting on an answer notices that; holding the request open instead means
     * the call is collected as soon as the tool makes it.
     */
    async statusAwait(runId: string, timeoutMs: number): Promise<RunStatus | null> {
      const tracked = runs.get(runId);
      if (!tracked) return null;
      if (tracked.status.status === "running" && control.queued() === 0) {
        await Promise.race([
          control.waitForWork(timeoutMs),
          new Promise<void>((resolve) => finishWatchers.push(resolve)),
        ]);
      }
      const current = runs.get(runId);
      if (!current) return null;
      const pending = control.drain();
      return pending.length > 0 ? { ...current.status, pending } : current.status;
    },

    /**
     * Queue a control call from inside the container and wait for the
     * orchestrator's answer. Refused when nothing is running: a call with no
     * run behind it has no identity to authorize it against.
     */
    submitControl(action: string, payload: Record<string, unknown>) {
      if (!busyNow()) {
        return Promise.resolve({
          callId: "",
          status: 409,
          body: {
            error:
              "No run is in flight in this container, so there is nothing to " +
              "authorize this call against.",
          },
        } satisfies ControlResult);
      }
      return control.submit(action, payload);
    },

    /** Deliver the orchestrator's answers to the calls it collected. */
    settleControl(results: ControlResult[]): void {
      control.settle(results);
    },

    /** Whether any run is still in flight — the container's "don't sleep" signal. */
    busy: busyNow,
  };
}

export type Runner = ReturnType<typeof createRunner>;
