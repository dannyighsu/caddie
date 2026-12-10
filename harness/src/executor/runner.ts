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
 *   5. Not let the turn finish while it still has background work nobody
 *      collected — see background-work.ts. A cloud turn is one shot, so
 *      "I'll report back when the suite finishes" is a promise nothing can
 *      keep; the runner continues the same session until the work is
 *      accounted for, or says plainly that it isn't.
 *   6. Get the turn's work onto a remote branch, whether or not the agent
 *      remembered to — see worktree.ts and MAT-164. The disk dies with the
 *      instance; the branch is the only state that survives.
 *   7. Report the branch that work is on, so the conversation can hold the
 *      name and hand it back on the next turn — the agent remembering it is
 *      exactly what must not be depended on.
 *   8. Export the transcript so the result can carry it home.
 *   9. After the result is reported, save the lane's disk — the checkout and
 *      `dev-env`'s state — so a cold start can restore it instead of
 *      re-cloning; and on a cold start, restore it before step 4, if it agrees
 *      with the pushed branch. A cache of the branch, never a substitute for
 *      it: see ./lane-state.ts and MAT-194.
 *
 * It also holds the **control broker** — the queue a run's `reply` or
 * `email_team` lands in, drained by the orchestrator's own poll and answered
 * from there. The container never reaches the control API itself; see
 * ./control-broker.ts and MAT-161.
 *
 * **And it holds the agent process open — for the turn, so it can be steered
 * (MAT-177), and then between turns, for as long as this instance lives
 * (MAT-180).** The run is executed through `launchSession` rather than `launch`:
 * same placement, same policy, same skills, but the engine is fed on stdin
 * instead of by argument, which is the only way a message that arrives
 * mid-turn has anywhere to go. `steer()` injects it into that process as
 * another message in the turn already running — *not* as a second run. The one
 * run at a time invariant is untouched: there is still exactly one run, one
 * clone and one transcript per container. A runtime that cannot hold a session
 * open falls back to the one-shot `launch`, and `steer()` then refuses, which
 * is what the dispatcher's floor is for.
 *
 * Keeping it open *past* the turn is MAT-180. The container is awake anyway —
 * it sleeps after 30 idle minutes, not after a turn — so a second turn landing
 * on this instance continues the conversation in the process that already holds
 * it: no engine restart, no system prompt re-sent, and no transcript written
 * out and read back in to say what the process never forgot. The two kinds of
 * continuity are layered, not alternatives. Within one instance it is the held
 * process; across instances (a container that slept, a turn placed on a fresh
 * one) it is still `--resume` and the exported transcript, which is the floor
 * this optimizes on top of and never replaces — hence the export at the end of
 * every run, held session or not.
 *
 * What it is *not* is a second run. `start` still refuses while a run is in
 * flight, a steer still has to find a turn actually running (`steer` reads the
 * tracked run, and that is cleared the moment the turn ends), and a message
 * arriving between turns is the next run of the lane rather than an injection
 * into an idle process. One run at a time, one clone, one transcript — all
 * untouched.
 *
 * Runs are tracked in memory by `runId` because the container is the thing that
 * holds them: it stays awake between turns (its inactivity timeout), and if it
 * sleeps, its runs are gone — which is exactly what the dispatcher's 404 branch
 * means. Nothing here persists; persistence is the orchestrator's job.
 *
 * Which leaves one thing this side owes the orchestrator when an instance does
 * go away mid-run: the turn's transcript as it stands. `snapshot()` hands over
 * the file the engine is writing as it goes, so a run killed at minute three
 * leaves a partial record on the orchestrator instead of nothing at all. See
 * MAT-181 and `RunStatus.transcript`.
 *
 * **And when the container itself is told to stop, the turn ends on purpose
 * rather than by accident.** A redeploy sends the container `SIGTERM` and gives
 * it fifteen minutes; `interrupt()` uses them to stop the engine, push the
 * turn's work in progress to its branch, and report the run as *interrupted by
 * a runner redeploy* — a named failure the person is told about in plain words
 * — instead of `exited with code 143` and a lost tree. `drained()` then holds
 * the process up until the orchestrator has collected that result. The signal
 * handling itself is ./shutdown.ts; what an interruption says is
 * ./interruption.ts.
 */

import { mkdir, readFile, writeFile } from "fs/promises";
import { existsSync } from "fs";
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
import {
  exportSession,
  projectDirFor,
  restoreSession,
  type SessionTranscript,
} from "./transcript.js";
import {
  backgroundWorkNudge,
  describeUnfinishedBackgroundWork,
  MAX_NUDGES_PER_WORK,
  pendingBackgroundWork,
  type PendingBackgroundWork,
} from "./background-work.js";
import { DEFAULT_TIMEOUT_MS } from "../runtime/claude-code.js";
import { secureWorkTree, describeSecuredWork } from "./worktree.js";
import {
  describeInterruption,
  interruptedCommitMessage,
  interruptionError,
  interruptionFrom,
} from "./interruption.js";
import { trustWorkspace } from "./workspace-trust.js";
import { writeSeededGitExclude } from "./seeded-paths.js";
import { stampSessionPullRequests } from "./session-marker.js";
import type { LaneStateHooks } from "./lane-state.js";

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
  /**
   * The run's wall-clock budget, as the continuation loop sees it.
   *
   * Only that loop reads it (see `runTurn`), and only ever to decide whether
   * there is room for one more nudge turn — it imposes no ceiling of its own
   * and cannot extend one. The real hard stop stays where it was: the engine's
   * per-turn timeout, resolved inside the launcher from the agent definition
   * and the run's profile (`AgentConfig.timeoutMs`), which the runner cannot
   * see from here. So this defaults to the same value the runtime defaults to,
   * and is wrong only in the safe directions — a profile with a *longer*
   * ceiling makes the loop stop continuing earlier than it strictly had to,
   * and one with a *shorter* ceiling is enforced by the engine first.
   */
  runTimeoutMs?: number;
  /**
   * The least wall-clock left on the run that is worth starting a continuation
   * turn with. Defaults to `MIN_CONTINUATION_BUDGET_MS`, which is what every
   * real run uses; it is settable so a test can reach the branch where a
   * continuation is abandoned at the ceiling without spending a real minute
   * waiting for it.
   */
  continuationFloorMs?: number;
  /**
   * How long the held agent session may sit idle before its process is shut
   * down. Defaults to this container's own sleep window.
   */
  heldSessionIdleMs?: number;
  /**
   * How long a turn whose engine died of `SIGTERM` waits for `interrupt()` to
   * be called before concluding it was an ordinary crash. Defaults to
   * `SIGNAL_RACE_MS`; settable so a test can make the ordinary-crash case fast.
   */
  signalRaceMs?: number;
  /**
   * The lane's disk cache across container sleeps (MAT-194), or nothing —
   * which is every runner outside a container with `LANE_STATE_URL` set, and
   * behaves exactly as before. With it, every finished turn is followed by a
   * save, and the first run of this process restores the saved state when the
   * workspace has no checkout and the session has a branch to check it
   * against. Neither ever fails a run. See ./lane-state.ts.
   */
  laneState?: LaneStateHooks;
}

/**
 * The platform signals the container, and the engine — a child in this
 * process's group — can see the signal and exit before this process has run its
 * own handler for it. Both are the same event, a few milliseconds apart, but
 * the turn's failure is what reaches `execute` first. So a turn that died *of
 * SIGTERM* waits this long for the shutdown to be announced before it is
 * reported as an ordinary crash. Generous, because the cost is only paid by a
 * run that is dying anyway, and misreporting a redeploy as a crash is exactly
 * what this exists to stop.
 */
const SIGNAL_RACE_MS = 3_000;

/** An engine error that says the process was ended by SIGTERM. */
function diedOfSigterm(error: string | undefined): boolean {
  return !!error && /SIGTERM|code 143\b/.test(error);
}

const DEFAULT_RESULT_TTL_MS = 10 * 60 * 1000;

/**
 * How many synthetic continuation turns the runner will spend getting a turn to
 * collect the background work it walked away from.
 *
 * A bound on the run, alongside the per-item one: `MAX_NUDGES_PER_WORK` caps
 * how often any one piece of work is asked about across the *session*, counted
 * from the nudges already in its transcript so a restart cannot reset it. This
 * caps how many turns one run spends, whatever it is asked about.
 *
 * Two, because this is a nudge and not a negotiation. The first one is the one
 * that works: the agent is told its shells are unread, it reads them, and it
 * finishes. A second covers the case where collecting the first result starts
 * one more job. By the third the agent is either stuck in a loop of its own or
 * the work genuinely doesn't fit in a turn, and both of those are better
 * reported to a person (`describeUnfinishedBackgroundWork`) than paid for
 * again. Every continuation is a full model turn billed to the run, so this
 * number is a cost as much as a bound.
 */
const MAX_CONTINUATION_TURNS = 2;

/**
 * The least wall-clock left on the run that is worth starting a continuation
 * with. Below this a nudge turn cannot realistically read a result, act on it
 * and push, so spending the remaining seconds on one buys nothing and risks
 * being killed mid-tool — reporting the pending work is the better use of them.
 */
const MIN_CONTINUATION_BUDGET_MS = 60_000;

/**
 * How long the held session may sit idle — the container's own 15-minute
 * `sleepAfter` (containers/worker/src/index.ts), deliberately the same figure.
 *
 * This is the ephemeral answer to `SESSION_IDLE_MS` in
 * portal/lib/live-sessions.ts, and it is longer on purpose rather than by
 * oversight. That five minutes bounds a subprocess on the orchestrator, a
 * long-lived machine where an idle conversation holding the install's secrets
 * in a process is a cost worth ending early. Here the process dies with the
 * instance no matter what, and the instance is going to sleep at 15 minutes
 * anyway — so shutting the engine down sooner buys nothing and costs the next
 * turn a cold start. The two numbers are reconciled by each bounding its own
 * host, and only one of them applies to any given session.
 */
const DEFAULT_HELD_SESSION_IDLE_MS = 15 * 60 * 1000;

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

/** The fields of `GET /user` a commit identity is built from. */
export interface GitHubUser {
  login: string;
  id: number;
  name?: string | null;
}

/**
 * The commit identity for the account `GH_TOKEN` belongs to: its display name
 * (its login when it has none) and its GitHub noreply address. The noreply
 * address is what GitHub links commits to the account by without publishing a
 * real email, and the `<id>+<login>` form survives a rename of the login.
 */
export function commitIdentity(user: GitHubUser): { name: string; email: string } {
  return {
    name: user.name?.trim() || user.login,
    email: `${user.id}+${user.login}@users.noreply.github.com`,
  };
}

/**
 * Give git an identity, so a session's commits are attributed to the account
 * they are pushed as.
 *
 * The image configures no git user, so without this a session's first commit
 * fails with "please tell me who you are" and each session improvises an
 * identity of its own. This one is the account `GH_TOKEN` authenticates as,
 * read from GitHub rather than configured, so it always matches whoever the
 * branch and the pull request already show as. It goes in the global gitconfig,
 * which the agent's process shares through `HOME`; the runner's own rescue
 * commits still pass `caddie-runner` per command (see ./worktree.ts), which
 * takes precedence over it.
 *
 * Never fatal, for the same reason as `setupGitCredential`: a run that can't
 * commit should fail at the commit, with git's error, not before it starts.
 */
export async function setupGitIdentity(): Promise<void> {
  if (!process.env.GH_TOKEN && !process.env.GITHUB_TOKEN) return;
  const run = promisify(execFile);
  try {
    const { stdout } = await run("gh", ["api", "user"]);
    const { name, email } = commitIdentity(JSON.parse(stdout) as GitHubUser);
    await run("git", ["config", "--global", "user.name", name]);
    await run("git", ["config", "--global", "user.email", email]);
  } catch (err) {
    console.warn(
      `[Runner] Could not set a git identity, so committing may fail: ` +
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

/** Where a turn began in its session's transcript. */
interface TurnStart {
  sessionId: string;
  line: number;
}

/** How many complete lines a JSONL file holds — the index the next entry lands at. */
function completeLines(jsonl: string): number {
  const parts = jsonl.split("\n");
  return jsonl.endsWith("\n") ? parts.length - 1 : parts.length;
}

/** Why the continuation loop gave up with work still pending. */
type ContinuationStop = "cap" | "timeout" | "no-session";

/** What a turn (plus any continuations of it) came to. */
interface TurnOutcome {
  result: AgentResult;
  /** Background work still unaccounted for when the loop stopped. */
  unfinished: PendingBackgroundWork[];
  /** Set only when `unfinished` is non-empty: what ended the loop. */
  stoppedBecause?: ContinuationStop;
  /**
   * True when the continuation loop stopped because the runner is shutting
   * down. The turn itself answered, but what came after it was cut off, so the
   * run is reported as interrupted rather than as finished.
   */
  cutShort?: boolean;
}

/**
 * Await `work`, or give up when `budgetMs` runs out. Exported for tests.
 *
 * Abandoning a turn leaves it running in an engine process that is closed a
 * moment later, so the rejection that follows has nobody to report it to —
 * hence the swallow. What must not happen is the loop holding the run open past
 * its wall-clock ceiling waiting for a nudge turn it asked for.
 */
export async function withinBudget<T>(work: Promise<T>, budgetMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), budgetMs);
  });
  try {
    return await Promise.race([
      work.catch(() => null),
      expired,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Fold a continuation turn's result into the turn's.
 *
 * The continuation **replaces** the account rather than appending to it, and
 * that is the point: the text it replaces is a promise that has just been made
 * false ("waiting on the suite, I'll report both results"). Delivering it
 * alongside the real report would read as both at once. The continuation has
 * the whole conversation in front of it and is asked to end with what it
 * actually has, so its last word is the honest one.
 *
 * A continuation that said nothing replaces nothing — an empty answer is not a
 * better account than the one we have — though an error it hit is still carried
 * forward, because a failed continuation is a fact about the turn.
 */
function supersede(previous: AgentResult, continued: AgentResult): AgentResult {
  if (continued.rawText?.trim()) return continued;
  if (continued.error && !previous.error) {
    return { ...previous, error: continued.error };
  }
  return previous;
}

interface TrackedRun {
  status: RunStatus;
  finishedAt?: number;
  /**
   * The engine session this run's turn is in, as soon as anything knows it.
   *
   * Kept apart from `session` because the two have different lifetimes and
   * this one has to outlive the other: `session` is cleared the moment the turn
   * stops being steerable, while the id is what `snapshot()` needs to find the
   * transcript on disk — including for a one-shot run, which never has a
   * `session` at all. Seeded from the conversation being resumed and replaced
   * with the engine's own id once there is one.
   */
  sessionId?: string;
  /**
   * The live agent process this run is executing in, while it is running. What
   * `steer()` injects into, and null for a run executing one-shot because the
   * runtime cannot hold a session open. Cleared when the run ends, so a steer
   * can never reach a process that has already answered — which is what keeps
   * a session held open between turns (MAT-180) from being steerable while it
   * sits idle. The process outlives the run; its *steerability* does not.
   */
  session?: LaunchedSession | null;
  /**
   * Whether the orchestrator has been handed this run's finished status. What
   * `drained()` waits on during a shutdown: the result of an interrupted turn
   * exists only in this process's memory, so exiting before it is collected
   * would turn a reported interruption back into a lost run.
   */
  collected?: boolean;
}

/** The engine process this container is holding, and what it may be reused for. */
interface HeldSession {
  session: LaunchedSession;
  key: string;
}

/** Why a held session was not the one this run could continue. */
interface HeldDecision {
  reuse: boolean;
  /** Null when there was nothing to refuse — no held session at all. */
  refusal: string | null;
}

export function createRunner(config: RunnerConfig) {
  const {
    launcher,
    agentDir,
    workspace,
    home,
    controlUrl,
    resultTtlMs = DEFAULT_RESULT_TTL_MS,
    runTimeoutMs = DEFAULT_TIMEOUT_MS,
    continuationFloorMs = MIN_CONTINUATION_BUDGET_MS,
    heldSessionIdleMs = DEFAULT_HELD_SESSION_IDLE_MS,
    signalRaceMs = SIGNAL_RACE_MS,
    laneState,
  } = config;

  const runs = new Map<string, TrackedRun>();
  const control = createControlBroker();

  /**
   * The lane's disk cache (./lane-state.ts). `restoreTried` makes the restore a
   * cold-start thing: only the first run this process executes is a candidate,
   * because every later one finds the disk the previous turn left. `saving` is
   * the save a finished turn started, which the next run waits out before it
   * touches the workspace — the save stops the dev environment's services and
   * reads the tree, and a run must not start underneath it.
   */
  let restoreTried = false;
  let saving: Promise<void> | null = null;

  /** Each run's `execute`, while it is in flight — what `interrupt()` waits on. */
  const executing = new Map<string, Promise<void>>();

  /**
   * Set once the container has been told to shut down (`interrupt()`). From
   * then on no run starts, no continuation is begun, and any turn that ends
   * badly is reported as interrupted rather than as a crash.
   */
  let shuttingDown = false;
  let announceShutdown!: () => void;
  const shutdownAnnounced = new Promise<void>((resolve) => (announceShutdown = resolve));

  /**
   * Was this turn ended by the shutdown, rather than failing on its own?
   *
   * A successful turn never is: it answered, and its answer is delivered as
   * usual. A failed one is when the shutdown has been announced — or is
   * announced within `signalRaceMs` of an engine that died of SIGTERM, which is
   * the order things arrive in when the platform signals the whole container.
   */
  async function endedByShutdown(result: AgentResult): Promise<boolean> {
    if (result.success) return false;
    if (shuttingDown) return true;
    if (!diedOfSigterm(result.error)) return false;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      shutdownAnnounced,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, signalRaceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    return shuttingDown;
  }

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
   * The engine process this container is holding between turns, or null.
   *
   * One, not a map: the container has one workspace and one Claude config
   * directory, so it can only ever hold the conversation of the lane it serves.
   * Nothing here persists — the instance sleeping is what ends it, and the
   * orchestrator's transcript is what continues it afterwards.
   */
  let held: HeldSession | null = null;

  /**
   * What the held session may be reused for.
   *
   * The ephemeral counterpart of `SessionKey` in portal/lib/live-sessions.ts,
   * and for the same reason: the trust tier and the profile chose the
   * capabilities, the secrets, the permission policy and the system prompt that
   * were baked into this process when it started, and none of them can be
   * changed afterwards. A run under a different key is therefore not this
   * process's to execute, however convenient the reuse would be. The lane is in
   * the key as a floor rather than because it is expected to vary: one lane is
   * one container, so a differing lane means something upstream is wrong and
   * the right response is a fresh process, not a shared one.
   *
   * Delivery mode and executor, the other two halves of `SessionKey`, are
   * constant here — the portal forces `auto` for every ephemeral conversation,
   * and everything in this file is `ephemeral` by definition.
   */
  function heldSessionKey(input: AgentInput): string {
    return [
      input.identity.trustTier,
      input.profile ?? "(base)",
      input.lane ?? "(default)",
    ].join("|");
  }

  /**
   * Is the session this container is holding the one this run asks to continue?
   *
   * Three conditions, each necessary:
   *
   *   - **The orchestrator asked to resume a session at all.** `sessionId` is
   *     the authority on what this turn is carrying: the portal sends the new
   *     message alone *because* it decided to resume, and sends the thread
   *     rendered as text when it didn't (portal/lib/session-resume.ts). So a
   *     run that arrives cold must get a cold process — feeding a rendered
   *     thread to the process that lived through it replays the conversation at
   *     itself, which is the one way to make continuity worse than not having
   *     it. The prompt and the process are one decision, taken on the
   *     orchestrator; this only honours it.
   *   - **It is this very session.** The held process *is* its transcript. A
   *     different session id is a different conversation, and it has to be
   *     resumed from the file the request brought.
   *   - **The key matches.** See `heldSessionKey`.
   */
  function heldSessionFor(input: AgentInput): HeldDecision {
    if (!held) return { reuse: false, refusal: null };
    if (held.session.closed) return { reuse: false, refusal: "its process has exited" };
    if (!input.sessionId) {
      return {
        reuse: false,
        refusal:
          "this turn arrived with no session to continue, so it carries the " +
          "thread as text and needs a process that hasn't heard it",
      };
    }
    if (input.sessionId !== held.session.sessionId) {
      return {
        reuse: false,
        refusal: `it is session ${held.session.sessionId}, and this turn continues ${input.sessionId}`,
      };
    }
    const key = heldSessionKey(input);
    if (held.key !== key) {
      return { reuse: false, refusal: `it ran as ${held.key}, and this turn is ${key}` };
    }
    return { reuse: true, refusal: null };
  }

  /**
   * Close the held session and forget it. Never throws. `interrupt` stops a
   * turn in flight instead of letting it finish — see `SessionCloseOpts`.
   */
  async function dropHeldSession(why: string, opts: { interrupt?: boolean } = {}): Promise<void> {
    const current = held;
    held = null;
    if (!current) return;
    console.log(
      `[Runner] ${opts.interrupt ? "Stopping" : "Closing"} the held session ` +
        `${current.session.sessionId}: ${why}`
    );
    await current.session.close(opts).catch((err) => {
      console.warn(
        `[Runner] Couldn't close the held session: ` +
          `${err instanceof Error ? err.message : err}`
      );
    });
  }

  /**
   * Run the turn, in the engine process this container holds open.
   *
   * `launchSession` is the same run as `launch` — same placement check, same
   * capabilities, same permission policy, same prompt composition — differing
   * only in that the engine reads its messages from stdin. That difference
   * buys two things: a message arriving while this turn works has somewhere to
   * go (`steer`) instead of being refused and dropped, and the process can be
   * left running afterwards for the lane's next turn (MAT-180).
   *
   * Which is this turn's first job: decide whether the session already here is
   * the one to continue, and *restore the transcript only if it isn't*. Those
   * are deliberately one step, in this order, with no await between the check
   * and the use of what it found. Restoring a transcript over a session whose
   * engine is still appending to that same file would corrupt the conversation
   * it is trying to preserve — so a reused session doesn't restore, and a
   * session that is dropped is closed before the file is written.
   *
   * The session is registered on the tracked run *before* the first message, so
   * a steer that arrives in the first seconds of a long turn finds it, and
   * unregistered in the `finally` — a run that has answered must not be
   * steerable, even though its process is still up.
   *
   * Then it does not let the turn end while background work it started is
   * still uncollected: `pendingFor` reads that off the transcript the engine is
   * writing as it goes, and each nudge is another `send` into this same
   * process, which is where those shells actually live. Bounded by
   * `MAX_CONTINUATION_TURNS` and by the run's own ceiling, and whatever is
   * still pending when it stops is reported rather than dropped.
   *
   * One of those bounds has to reach back into the held process. A continuation
   * abandoned at the ceiling leaves the engine still running that turn, so the
   * session stays `busy` — and a `send()` into a busy session steers the turn
   * in flight instead of starting a new one. Holding it for the lane's next
   * turn would feed that turn's message into a turn nobody is reading, which is
   * MAT-177 by another route, so that one case drops the process instead.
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
  async function runTurn(
    runId: string,
    input: AgentInput,
    deadline: number,
    transcript?: SessionTranscript
  ): Promise<TurnOutcome> {
    const { prompt, ...sessionInput } = input;
    const decision = heldSessionFor(input);
    let session: LaunchedSession | null = null;

    if (decision.reuse && held) {
      console.log(
        `[Runner] Run ${runId} continues the session this container is already ` +
          `holding (${held.session.sessionId})` +
          (transcript ? " — not restoring the transcript it travelled with" : "")
      );
      session = held.session;
    } else {
      if (decision.refusal) await dropHeldSession(decision.refusal);
      if (transcript) {
        const path = await restoreSession(transcript, { workspace, home });
        console.log(`[Runner] Restored session ${transcript.sessionId} to ${path}`);
      }
      try {
        // The idle bound is the container's, not the turn's: this process is
        // meant to outlive the run. The launcher's own timer never fires with a
        // turn in flight, so it cannot race the turn's completion the way a
        // short timeout once could.
        const opened =
          (await launcher.launchSession?.(sessionInput, {
            idleTimeoutMs: heldSessionIdleMs,
            onExit: (reason) => {
              console.log(
                `[Runner] The held session ended (${reason}); the next turn ` +
                  `will start a fresh one`
              );
              if (held?.session.closed) held = null;
            },
          })) ?? null;
        if (opened) {
          held = { session: opened, key: heldSessionKey(input) };
          session = opened;
        }
      } catch (err) {
        console.warn(
          `[Runner] Run ${runId} could not hold a session open, so this turn ` +
            `cannot be steered: ${err instanceof Error ? err.message : err}`
        );
      }
    }
    if (!session) return oneShotOutcome(input);

    // The held session's idle timer could in principle have fired in the
    // moment between the check above and here. One-shot is then the honest
    // answer, and a correct one: the engine wrote its transcript to this
    // container's own disk as it went, so `--resume` inside `launch` finds the
    // conversation without anything being restored.
    if (session.closed) {
      console.warn(
        `[Runner] The held session closed before run ${runId} could send to ` +
          `it; running one-shot against the transcript it left on disk`
      );
      held = null;
      return oneShotOutcome(input);
    }

    // The shutdown can land while the session was being opened. Sending into
    // it now would start a turn that `interrupt()` has already decided to stop.
    if (shuttingDown) {
      throw new Error("the runner was told to shut down before this turn could start");
    }

    const tracked = runs.get(runId);
    // The session id as well as the process: `snapshot()` reads the transcript
    // this engine is writing as it goes, and a run whose container disappears
    // before it finishes is the only reason anyone asks for it (MAT-181).
    if (tracked) runs.set(runId, { ...tracked, session, sessionId: session.sessionId });
    try {
      // Where this turn begins in the session's transcript, so only work it
      // launched is chased — not a launch from a turn the person has since
      // moved on from (MAT-186).
      const start = await turnStart(input.sessionId || session.sessionId);
      let result = (
        await session.send(prompt, { currentTime: input.context?.currentTime })
      ).result;

      let pending = await pendingFor(result.sessionId, start);
      let stoppedBecause: ContinuationStop | undefined;
      let cutShort = false;
      for (let spent = 0; pending.length > 0; spent++) {
        // No new continuation once the container is going away: there is no
        // time to finish one, and the work tree has to be saved now.
        if (shuttingDown) {
          cutShort = true;
          break;
        }
        // Only what has not already had its two nudges this session. The rest
        // goes to the note: asking a third time is a turn billed for nothing.
        const nudgeable = pending.filter((w) => w.nudges < MAX_NUDGES_PER_WORK);
        if (spent >= MAX_CONTINUATION_TURNS || nudgeable.length === 0) {
          stoppedBecause = "cap";
          break;
        }
        const remaining = deadline - Date.now();
        if (remaining < continuationFloorMs) {
          stoppedBecause = "timeout";
          break;
        }
        console.log(
          `[Runner] Run ${runId} ended a turn with ${nudgeable.length} background ` +
            `task(s) nobody collected (${nudgeable
              .map((w) => w.id ?? w.tool)
              .join(", ")}); continuation ${spent + 1}/${MAX_CONTINUATION_TURNS}`
        );
        const continued = await withinBudget(
          session.send(backgroundWorkNudge(nudgeable)),
          remaining
        );
        if (!continued && shuttingDown) {
          // Not the ceiling: `interrupt()` stopped the engine under this turn.
          cutShort = true;
          break;
        }
        if (!continued) {
          // The nudge turn would have run past the run's own ceiling. The hard
          // stop is the ceiling, never this loop, so it is abandoned here and
          // the pending work is reported instead.
          //
          // And the process it was abandoned in cannot be held for the lane's
          // next turn (MAT-180). We stopped waiting on that turn but the engine
          // did not stop running it, so the session is still `busy` — and a
          // `send()` into a busy session steers the turn in flight rather than
          // starting a new one. The next turn's message would be absorbed into
          // a turn nobody is reading and silently lost, which is MAT-177 again.
          // A dropped process costs that turn a cold start; this is the only
          // case where the turn ends without knowing where its session is.
          stoppedBecause = "timeout";
          await dropHeldSession(
            "a continuation turn was abandoned at the run's ceiling, so its " +
              "turn is still in flight and a later send would steer it"
          );
          break;
        }
        result = supersede(result, continued.result);
        pending = await pendingFor(result.sessionId, start);
      }

      return {
        result,
        unfinished: pending,
        ...(pending.length > 0 && stoppedBecause ? { stoppedBecause } : {}),
        ...(cutShort ? { cutShort } : {}),
      };
    } finally {
      // Unregistered, not closed. The process stays up for the lane's next
      // turn; what ends here is this run's claim on it. The session id is
      // refreshed on the way out: a fresh session only learns its id once the
      // engine has spoken, and a turn that then fails still has to report it,
      // or the next turn cannot resume the conversation it was cut out of.
      const current = runs.get(runId);
      if (current) {
        runs.set(runId, {
          ...current,
          session: null,
          sessionId: session.sessionId || current.sessionId,
        });
      }
    }
  }

  /**
   * Run the turn one-shot, because there is no session to hold.
   *
   * The engine process is gone by the time `launch` returns, and with it any
   * background shell it started, so there is nothing to continue *in* — a
   * continuation turn here would point the agent at `BashOutput` for a shell
   * that no longer exists. But the turn can still have walked away from work it
   * promised to report, and saying so is the whole point of this machinery, so
   * the detection still runs and the pending work is still reported as
   * `no-session`.
   */
  async function oneShotOutcome(input: AgentInput): Promise<TurnOutcome> {
    const start = await turnStart(input.sessionId ?? "");
    const result = await launcher.launch(input);
    const unfinished = await pendingFor(result.sessionId, start);
    return {
      result,
      unfinished,
      ...(unfinished.length > 0 ? { stoppedBecause: "no-session" as const } : {}),
    };
  }

  /**
   * The background work the session has left unaccounted for, read off the
   * transcript the engine is writing as it goes.
   *
   * The same file `exportSession` carries home at the end of the run, read
   * mid-run — which is the whole reason this needs no new plumbing. A run with
   * no session id, or one whose transcript isn't on disk yet, reports nothing
   * pending: silence is the right answer when there is nothing to read, since
   * the alternative is nudging a turn over work we cannot name.
   */
  async function pendingFor(
    sessionId: string,
    start?: TurnStart
  ): Promise<PendingBackgroundWork[]> {
    if (!sessionId) return [];
    const transcript = await exportSession(sessionId, { workspace, home }).catch(() => null);
    if (!transcript) return [];
    // A turn that began in a different session (a fresh one minted this turn)
    // owns the whole of the one it ended in.
    const fromLine = start && start.sessionId === sessionId ? start.line : 0;
    try {
      const pending = pendingBackgroundWork(transcript.jsonl, { fromLine });
      // A subagent still pending may simply have finished: its own transcript
      // says so, even when nothing in the main one does.
      const subagentTranscripts = await readSubagentTranscripts(sessionId, pending);
      return subagentTranscripts.size > 0
        ? pendingBackgroundWork(transcript.jsonl, { fromLine, subagentTranscripts })
        : pending;
    } catch (err) {
      console.warn(
        `[Runner] Couldn't scan the transcript for background work: ` +
          `${err instanceof Error ? err.message : err}`
      );
      return [];
    }
  }

  /** Where a turn began: its session, and how many transcript lines preceded it. */
  async function turnStart(sessionId: string): Promise<TurnStart> {
    if (!sessionId) return { sessionId, line: 0 };
    const transcript = await exportSession(sessionId, { workspace, home }).catch(() => null);
    return { sessionId, line: transcript ? completeLines(transcript.jsonl) : 0 };
  }

  /** The engine's own transcripts for the pending subagents it kept one for. */
  async function readSubagentTranscripts(
    sessionId: string,
    pending: PendingBackgroundWork[]
  ): Promise<Map<string, string>> {
    const found = new Map<string, string>();
    const dir = resolve(projectDirFor(workspace, home), sessionId, "subagents");
    for (const work of pending) {
      if (!work.id || (work.tool !== "Agent" && work.tool !== "Task")) continue;
      // The id is the engine's, but it becomes a path here: refuse anything
      // that could step outside the directory.
      if (!/^[A-Za-z0-9_-]+$/.test(work.id)) continue;
      const jsonl = await readFile(resolve(dir, `agent-${work.id}.jsonl`), "utf-8").catch(
        () => null
      );
      if (jsonl) found.set(work.id, jsonl);
    }
    return found;
  }

  /** Execute one run to completion. Never throws: a crash is a failed result. */
  async function execute(runId: string, request: RunRequest): Promise<void> {
    // The previous turn's save, still running. It never rejects.
    if (saving) await saving;
    let input = reviveInput(request.input);
    let result: AgentResult;
    // The run's wall-clock ceiling, as a moment rather than a duration, so the
    // continuation loop measures what is left of the *run* and not of its own
    // turn. Taken before any setup work, because that work spends the budget
    // too.
    const deadline = Date.now() + runTimeoutMs;
    // For finding what this turn pushed (./session-marker.ts); a little slack
    // for a clock that reads a push's reflog second before this one.
    const startedSec = Math.floor(Date.now() / 1000) - 5;
    let unfinished: PendingBackgroundWork[] = [];
    let stoppedBecause: ContinuationStop | undefined;
    let cutShort = false;
    try {
      await materializeEnv(request.env, agentDir);
      // Deliberately `process.env` and not the agent's `.env`: it is a local
      // address, not a secret, and everything in that file is listed to the run
      // as a secret it holds. The runtime's environment allowlist carries it
      // through to the agent's process (see runtime/claude-code.ts).
      if (controlUrl) process.env.CADDIE_CONTROL_URL = controlUrl;
      // After materializeEnv, which is what puts GH_TOKEN in `process.env`.
      await setupGitCredential();
      await setupGitIdentity();
      // A cold container: put back what the lane saved at the end of its last
      // turn, before anything else looks at the workspace. After the
      // credential, because deciding whether the saved checkout is still good
      // means fetching the branch. Only when the session has a branch — a first
      // turn has nothing saved worth checking — and the workspace has no
      // checkout yet. Never throws; a restore that doesn't happen is today's
      // fresh clone.
      if (laneState && !restoreTried) {
        restoreTried = true;
        if (input.branch && !existsSync(resolve(workspace, ".git"))) {
          await laneState.restore(input.branch);
        }
      }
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
      // The transcript is handed to `runTurn` rather than restored here: it is
      // only needed when the session isn't already open in this container, and
      // writing it over a live engine's own file is the one thing that would
      // lose the conversation. See `runTurn`.
      const outcome = await runTurn(runId, input, deadline, request.transcript);
      result = outcome.result;
      unfinished = outcome.unfinished;
      stoppedBecause = outcome.stoppedBecause;
      cutShort = outcome.cutShort ?? false;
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

    // Was it the container being shut down that ended this turn? Decided
    // before anything is appended to the result, because an interrupted turn
    // is described differently from start to finish. See ./interruption.ts.
    const interrupted = cutShort || (await endedByShutdown(result));

    // Background work the turn walked away from and the continuation loop
    // couldn't get it to collect. Same treatment and same reason as the
    // branch note below: a turn whose account of itself is incomplete is a
    // thing the *person* needs told, and giving up on it silently is how a
    // session stalls with nobody the wiser. See background-work.ts.
    if (!interrupted && unfinished.length > 0 && stoppedBecause) {
      const pendingNote = describeUnfinishedBackgroundWork(unfinished, stoppedBecause);
      console.log(`[Runner] ${pendingNote.replace(/\s+/g, " ")}`);
      result = { ...result, rawText: `${result.rawText}\n\n${pendingNote}`.trim() };
    }

    // Get the turn's work somewhere that outlives the container, whether or not
    // the agent remembered to — including when the run threw, which is the case
    // most likely to have left an unpushed tree. Appended to the result rather
    // than logged, because the person reading the turn is the one who needs to
    // know the agent's account of it was incomplete. See worktree.ts.
    const label = laneLabel(input);
    const secured = await secureWorkTree(
      workspace,
      label,
      interrupted ? { commitMessage: interruptedCommitMessage(label) } : {}
    );
    if (interrupted) {
      // A named failure, not a generic one. The person is told it was a
      // redeploy, whether their work was saved and where, and that replying
      // resumes the turn; the orchestrator gets the same facts as data. Any
      // text the turn had already produced is kept above it — it is the most
      // recent account of what the turn was doing.
      const interruption = interruptionFrom(secured);
      const cause = result.error?.replace(
        /^The ephemeral runner failed before the agent returned: /,
        ""
      );
      result = {
        ...result,
        success: false,
        // The session the turn was cut out of, so a reply `--resume`s it rather
        // than starting cold. On a first turn `input` has none to offer.
        sessionId: result.sessionId || runs.get(runId)?.sessionId || "",
        error: interruptionError(interruption, cause?.split("\n")[0]),
        rawText: [result.rawText?.trim(), describeInterruption(interruption)]
          .filter(Boolean)
          .join("\n\n---\n\n"),
        interruption,
      };
      console.log(`[Runner] Run ${runId}: ${result.error}`);
    } else {
      const note = describeSecuredWork(secured);
      if (note) {
        console.log(`[Runner] ${secured.kind}: ${note.replace(/\s+/g, " ")}`);
        result = { ...result, rawText: `${result.rawText}\n\n${note}`.trim() };
      }
    }

    // Carry the branch home so the conversation can hold it and the next turn
    // can be handed it instead of recalling it (MAT-164, `AgentResult.branch`).
    // Taken from `secureWorkTree`, which read it off the work tree — so what
    // travels is where the code *is*, including when the turn created the
    // branch, switched to another one, or had its work rescued onto
    // `wip/<lane>`. A run with no repo in its workspace reports none, which is
    // what keeps most cloud runs from recording a branch they never had.
    if (secured.branch) result = { ...result, branch: secured.branch };

    // And make sure the session's pull requests say whose they are, so the
    // portal hears about their reviews and merges from GitHub even if nothing
    // of this run ever reaches it — the case a portal redeploy mid-turn makes.
    // After securing, so a branch the runner itself pushed is included.
    if (input.sessionMarker) {
      await stampSessionPullRequests(workspace, input.sessionMarker, startedSec);
    }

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

    // Save the lane's disk for the next cold start — after the result is
    // reported, so the person's answer never waits on an upload. Not for an
    // interrupted turn: the container is going away and its fifteen minutes
    // belong to getting the result home. See ./lane-state.ts.
    if (laneState && !interrupted) {
      const save: Promise<void> = laneState
        .save()
        .then(
          () => undefined,
          (err: unknown) => console.warn(`[Runner] Lane state save threw: ${(err as Error).message}`)
        )
        .finally(() => {
          if (saving === save) saving = null;
        });
      saving = save;
    }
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
      // A container that is shutting down starts nothing: the turn would be
      // interrupted before it began. The server answers that with a 503 the
      // dispatcher retries until the replacement instance is up.
      if (shuttingDown || busyNow()) return null;
      const runId = randomUUID();
      runs.set(runId, {
        status: { status: "running" },
        // The conversation being resumed, which is the only session id anything
        // knows this early. Replaced by the engine's own in `runTurn`.
        ...(request.input.sessionId ? { sessionId: request.input.sessionId } : {}),
      });
      // Deliberately not awaited: `POST /run` answers immediately and the
      // dispatcher polls. `execute` never rejects, so there is nothing to
      // unhandle — but `interrupt()` does need to wait on it.
      const done = execute(runId, request).finally(() => executing.delete(runId));
      executing.set(runId, done);
      return runId;
    },

    /** Whether `interrupt()` has been called. The server's cue to refuse new runs. */
    shuttingDown(): boolean {
      return shuttingDown;
    },

    /**
     * The container is being shut down: end the turn in flight cleanly.
     *
     * Stops the engine (mid-turn — there is no time to let it finish), and
     * waits for the run to do what every run does on the way out, which now
     * includes saying it was interrupted: secure the work tree onto the
     * session's branch with a WIP commit, export the transcript, and post a
     * result naming the interruption. Resolves when no run is in flight.
     * Idempotent; a second call just waits again.
     *
     * A run executing one-shot (no held session) has no process here to stop;
     * it is waited for, and is reported as interrupted if the platform's signal
     * ended its engine. The caller bounds the wait — see ./shutdown.ts.
     */
    async interrupt(): Promise<void> {
      if (!shuttingDown) {
        shuttingDown = true;
        announceShutdown();
        const running = [...runs.entries()].find(([, r]) => r.status.status === "running");
        console.log(
          `[Runner] Shutting down` +
            (running ? ` with run ${running[0]} in flight — interrupting it` : " — no run in flight")
        );
        await dropHeldSession("the container is shutting down", { interrupt: true });
      }
      await Promise.all([...executing.values()]);
    },

    /**
     * Resolves once every finished run's result has been handed to the
     * orchestrator, or after `timeoutMs` — whichever is first. Returns whether
     * everything was collected.
     *
     * The interrupted turn's result lives only in this process's memory. Exiting
     * the moment it is written would make the orchestrator's next poll a 404
     * and turn a clearly-reported interruption back into a lost run; so the
     * shutdown keeps serving polls until the result has gone out.
     */
    async drained(timeoutMs: number): Promise<boolean> {
      const until = Date.now() + timeoutMs;
      const uncollected = () =>
        [...runs.values()].some((r) => r.status.status === "done" && !r.collected);
      while (busyNow() || uncollected()) {
        if (Date.now() >= until) return false;
        await new Promise((r) => setTimeout(r, 100));
      }
      return true;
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
      if (tracked.status.status === "done") tracked.collected = true;
      const pending = control.drain();
      return pending.length > 0 ? { ...tracked.status, pending } : tracked.status;
    },

    /**
     * The transcript of a run that is still going, or null.
     *
     * The same file `exportSession` carries home at the end of the run, read
     * mid-run — exactly as `pendingFor` already reads it, and for a related
     * reason: the engine writes the conversation to disk as it goes, so the
     * record of an unfinished turn already exists and only has to be handed
     * over.
     *
     * This is the container's half of MAT-181. An instance that disappears
     * mid-run takes its in-memory run table with it and the orchestrator's
     * next poll 404s, so **nothing** of that turn survived: no answer, no
     * transcript, no timings. Handing the snapshot over on request means the
     * orchestrator holds a copy from at most a minute ago when that happens.
     *
     * Null for a finished run (its status carries the real transcript), for a
     * run nobody here has, and for one whose engine has not written anything
     * yet — all ordinary outcomes, none of them errors.
     */
    async snapshot(runId: string): Promise<SessionTranscript | null> {
      const tracked = runs.get(runId);
      if (!tracked || tracked.status.status !== "running") return null;
      const sessionId = tracked.session?.sessionId ?? tracked.sessionId;
      if (!sessionId) return null;
      return exportSession(sessionId, { workspace, home }).catch(() => null);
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
      if (current.status.status === "done") current.collected = true;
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
