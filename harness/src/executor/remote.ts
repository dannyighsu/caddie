/**
 * Remote Dispatcher
 *
 * The orchestrator's client for an ephemeral executor. Builds the run's
 * environment from the export policy, carries the session transcript out and
 * back, posts the run, polls until it finishes, and returns an `AgentResult`
 * indistinguishable from a local one.
 *
 * Three things it does that are easy to miss, and are the point:
 *
 * 1. **It provisions rather than inherits.** A local run inherits the machine's
 *    environment; this one is handed exactly what `harness/secrets.json`
 *    permits, and logs what it withheld. See ./secrets.ts.
 * 2. **It brings the conversation with it.** `input.sessionId` means the agent
 *    expects to continue a conversation whose transcript is on this disk and
 *    not in the container. It travels in the request. See ./transcript.ts.
 * 3. **It brings this turn's attachments.** A message's files are on this
 *    machine's disk and the prompt names them by absolute path. The bytes go
 *    out with the run and the runner repoints the prompt, so a screenshot
 *    someone dropped in a thread is readable in the container too. See
 *    ./attachments.ts.
 * 4. **It brings the results home.** The finished run's transcript is written
 *    back into the orchestrator's `~/.claude/projects`, which is what makes a
 *    cloud run visible to `introspect`, to the portal's transcript view, and to
 *    the next turn of the same conversation.
 * 5. **The state the container can't keep travels both ways.** `input.branch`
 *    goes out, telling the turn which branch its work is on; `result.branch`
 *    comes back, read off the work tree by the runner. The caller persists it
 *    on the conversation, so recovering a session whose disk is gone doesn't
 *    depend on the agent recalling a branch name. See ./protocol.ts and
 *    MAT-164.
 *
 * 6. **It brokers the control API.** A container cannot reach `/api/control`,
 *    and that API must not become reachable — it is unauthenticated and its
 *    actions include `run`, `schedule` and `purge`. So the poll carries the
 *    control channel: the run queues a `reply` or an `email_team` inside the
 *    container, this loop collects it, authorizes it against the run it holds,
 *    executes it locally, and posts the answer back. The destination of a
 *    `reply` is supplied *here*, from the orchestrator's own record, and never
 *    travels into the container. See ./control-broker.ts and MAT-161.
 *
 * 7. **It proxies this machine's MCP servers.** The same poll carries a second
 *    kind of call: `tools/list` and `tools/call` from the container's stub
 *    server, resolved against the capability declarations *here* and executed
 *    with the install's own credentials. Which servers a run may reach is its
 *    profile's `proxyCapabilities` declaration, which defaults to none — so
 *    this does nothing at all unless a profile asked for it. See ./mcp-proxy.ts
 *    and MAT-170.
 *
 * 8. **A message for a turn in flight steers it.** A lane runs one run at a
 *    time, and the runner's 409 says so — but that is an answer about *runs*,
 *    not about messages. The 409 names the run holding the lane, and this
 *    dispatcher adds the message to that turn (`POST /run/{id}/steer`) rather
 *    than failing it, the way the persistent executor has since MAT-155. When
 *    it genuinely cannot — the turn is finishing, the runner is an older build
 *    — the result says `laneBusy` so the caller can hold the message and run it
 *    next. What must never happen is the message disappearing; see `steer` and
 *    MAT-177. A steer carries its own attachments, for the same reason a run
 *    does: the files it names were downloaded here.
 *
 * 9. **It waits out a cold start instead of failing it.** A run that needs a
 *    lane nobody has warmed can be refused by the platform before the
 *    container exists, with a 503 that is true for about two minutes and then
 *    isn't — the time it takes to pull the image onto a replacement instance.
 *    That one refusal is retried, with one notice into the conversation so the
 *    wait isn't silence; every other refusal still fails immediately,
 *    including the concurrency ceiling it is easily mistaken for. See
 *    `isContainerWarmupRefusal`.
 *
 * 10. **A turn whose container disappears mid-run is not thrown away.** The
 *    instance holding a run can be replaced at any moment, and the
 *    replacement's 404 is honest — the runner's run table is in memory. The
 *    turn's input never left this machine, so it is dispatched once more, told
 *    that an earlier attempt was lost and to read the branch before redoing
 *    work. Meanwhile the poll keeps a periodic snapshot of the transcript, so
 *    a run killed at minute three leaves a partial record and a partial answer
 *    instead of total silence, and the lane's recorded container stop reason
 *    goes into this log. See `launch`, `poll` and MAT-181.
 *
 * A run that never gets off the ground (endpoint down, auth rejected, poll
 * timeout) comes back as a failed `AgentResult` with the reason, never as a
 * thrown error: a cloud outage should fail one run the way any other run fails,
 * not take down the caller.
 */

import type { AgentInput, AgentResult } from "../agent/types.js";
import type { RunDispatcher } from "./dispatch.js";
import {
  serializeInput,
  BROKERED_REPLY_TARGET,
  BROKERED_SESSION_CHANNEL,
  PARTIAL_TRANSCRIPT_INTERVAL_MS,
  type ControlCall,
  type LaneStop,
  type ControlResult,
  type RunAccepted,
  type RunBusy,
  type RunRequest,
  type RunStatus,
  type SteerResult,
} from "./protocol.js";
import { executeControlCall, type BrokerScope } from "./control-broker.js";
import {
  executeProxyCall,
  isMcpProxyAction,
  type McpProxyHost,
  type McpProxySession,
} from "./mcp-proxy.js";
import { collectAttachments } from "./attachments.js";
import { provisionRunEnv, type SecretPolicy } from "./secrets.js";
import {
  exportSession,
  lastAssistantText,
  restoreSession,
  type SessionTranscript,
} from "./transcript.js";

/**
 * The lane a run with no conversation goes to. Shared on purpose: scheduled and
 * one-off runs bring their own state and leave none behind, so they have no
 * reason to each hold an instance.
 */
export const DEFAULT_LANE = "default";

/** How often to ask whether the run has finished. */
const DEFAULT_POLL_INTERVAL_MS = 5_000;
/**
 * How long to keep asking. Comfortably past the runtime's own 60-minute
 * ceiling (`DEFAULT_TIMEOUT_MS` in `runtime/claude-code.ts`): the container
 * kills the run at its deadline and reports it, and this should only ever fire
 * when the executor itself has stopped answering. Keep the margin when that
 * ceiling moves — the two crossing turns a reported timeout into a silent one.
 */
const DEFAULT_RUN_CEILING_MS = 70 * 60 * 1000;

/**
 * How long to keep retrying a dispatch the container platform refused for want
 * of a warm instance.
 *
 * Measured, not guessed. Cloudflare's `default` scheduling policy keeps about
 * one pre-warmed spare; when a Durable Object claims it a replacement is placed
 * straight away, but it is not usable until its image has been pulled, and
 * nearly all of the gap is that pull. Placement events for
 * `caddie-runner-caddierunner` on 2026-12-09 UTC (`GET
 * /accounts/{id}/containers/applications/{app}/deployments`): SchedulerPlaced
 * 06:15:25 → ImagePulled 06:17:36 → VMStarted 06:17:40, a 2m11s pull;
 * 06:20:16 → 06:22:39 → 06:22:42, a 2m23s pull; earlier placements 1m46s to
 * 2m27s, with a ~3s VM boot after each. Four real dispatch failures that
 * evening (06:15:41, 06:20:10, 06:20:11, 06:20:33) all fell inside those gaps,
 * so a 30–60s window would have recovered none of them. Four minutes clears
 * the slowest measured pull with margin.
 *
 * It bounds the time spent *waiting* between attempts, not wall clock, so the
 * requests themselves push the real total slightly past it. Shrinking the
 * runner image (containers/) is what makes this number smaller; raising it is
 * not a fix.
 */
const CONTAINER_WARMUP_BUDGET_MS = 4 * 60 * 1000;

/** First backoff step, doubling up to `CONTAINER_WARMUP_MAX_DELAY_MS`. */
const CONTAINER_WARMUP_INITIAL_DELAY_MS = 5_000;
/**
 * The ceiling on one backoff step. Small relative to the budget on purpose: a
 * replacement instance becomes usable at a moment nothing here can observe, and
 * the cost of noticing late is a person waiting.
 */
const CONTAINER_WARMUP_MAX_DELAY_MS = 20_000;

/**
 * Don't say anything about a wait shorter than this. Most dispatches that hit
 * the 503 at all recover on the first or second retry, and a notice for a
 * five-second wait is noise in the conversation the moment before the answer
 * arrives.
 */
const CONTAINER_WARMUP_NOTICE_AFTER_MS = 15_000;

/**
 * How many times a turn whose container disappeared mid-run is dispatched
 * again. Exactly one, deliberately.
 *
 * The input to the turn is still in hand on this machine and re-dispatching is
 * cheap, so giving up on the first loss — which is what happened until MAT-181
 * — threw away a whole turn over a platform event that clears by itself. But a
 * run lost twice is no longer evidence of a replaced instance; it is evidence
 * of something that will keep losing runs, and a loop against that burns model
 * spend and a person's time in equal measure. One retry recovers the observed
 * failure and bounds the bad case.
 */
const MAX_LOST_RUN_REDISPATCHES = 1;

/**
 * What the conversation is told when its turn is lost and being tried again.
 *
 * Posted through the broker, once, exactly as the warm-up notice is and for
 * the same reason: the alternative is several more minutes of silence on top of
 * however long the lost attempt already ran.
 */
export const LOST_RUN_NOTICE =
  "The container running this turn went away before it finished — starting it " +
  "again. Anything the lost attempt pushed is still on its branch.";

/**
 * What the retried run is told, ahead of the turn's own prompt.
 *
 * The lost attempt may have got a long way: committed, pushed, opened a pull
 * request, even posted a reply through the broker. None of that is visible to
 * the retry, which sees the same prompt it saw the first time and will happily
 * redo work that already exists — or open a second pull request for it. The
 * branch is the thing that survived, so the retry is pointed at it first. Same
 * reasoning as the "push before every turn ends" rule in
 * `harness/agent/CODING.md`, applied from the other end.
 */
export const LOST_RUN_PROMPT_PREFIX =
  "A previous attempt at this exact turn was lost: its container instance went " +
  "away mid-run, so no reply was delivered and no result was recorded. It may " +
  "nonetheless have done real work — commits, a push, a pull request, a comment " +
  "on a ticket. Before redoing anything, check the current state: the task " +
  "branch's log, whether a pull request is already open, and whether the ticket " +
  "already says what you were about to say. Continue from what you find rather " +
  "than starting over.";

/** What the conversation is told while it waits. One line, once per dispatch. */
const CONTAINER_WARMUP_NOTICE =
  "Warming up a container for this conversation — it can take a couple of " +
  "minutes before the turn starts.";

export interface RemoteDispatcherConfig {
  /** Base URL of the executor service, e.g. `https://caddie-runner.example.workers.dev`. */
  endpoint: string;
  /** Bearer token the service requires. */
  token: string;
  /** The install's secrets, as the policy's input. */
  secrets: () => Promise<Record<string, string>>;
  /**
   * Which of them may travel (`harness/secrets.json`), read per run.
   *
   * A function rather than a value on purpose. A snapshot taken at
   * construction has to be filled in by a separate boot step, and when that
   * step is missing the dispatcher silently holds a deny-all policy: every
   * secret is withheld, the container starts with no model credential, and the
   * run dies inside the agent with "Not logged in". Resolving it here, beside
   * `secrets`, means the policy is read on the run that needs it and there is
   * no initialization order to get wrong.
   */
  policy: () => Promise<SecretPolicy>;
  /**
   * Per-run values minted by the caller rather than read from the install — a
   * short-lived scoped git token, for instance. Called once per run.
   */
  perRunEnv?: (input: AgentInput) => Promise<Record<string, string>>;
  /**
   * The local control API, which brokered calls are executed against. Loopback
   * by definition: if this were reachable from anywhere else there would be no
   * need for a broker. Defaults to the portal on this machine.
   */
  controlUrl?: string;
  /**
   * The orchestrator's own MCP servers, for runs whose profile declares it may
   * proxy some of them (MAT-170). Omit on an install that proxies nothing, and
   * every proxied call a container makes is refused — which is also what
   * happens when it is present and the profile declares nothing. Default deny
   * does not depend on this being wired. See ./mcp-proxy.ts.
   */
  mcpProxy?: McpProxyHost;
  /** The orchestrator's workspace, where transcripts are read and written. */
  workspace: string;
  /** Home directory holding `.claude/projects`. Defaults to the real one. */
  home?: string;
  pollIntervalMs?: number;
  runCeilingMs?: number;
  /**
   * How often a poll asks the container for the transcript of the turn so far,
   * so that an instance which disappears mid-run leaves a partial record
   * (MAT-181). Defaults to `PARTIAL_TRANSCRIPT_INTERVAL_MS`.
   *
   * Injectable for the same reason `sleep` is: the schedule is the behaviour
   * under test, and a test should not have to wait a real minute to see one
   * snapshot.
   */
  partialSnapshotIntervalMs?: number;
  /**
   * Called when a lane has accepted a run, or finally failed to start one on
   * it. The orchestrator uses it to know when a lane is claimed, which is what
   * lets two messages that arrive in the same second be *ordered* rather than
   * raced — the loser of that race used to be discarded, and on 2026-12-08 the
   * loser was a session's own opening brief. See `portal/lib/lane-gate.ts` and
   * MAT-177.
   *
   * Fired exactly once per `launch`, before the poll loop begins, whatever the
   * outcome: a hook that only fired on success would wedge the next message
   * behind a run that never started. Never awaited and never allowed to throw
   * into the run.
   */
  onDispatched?: (lane: string) => void;
  /** Injectable for tests. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Injectable for tests. Defaults to a real sleep. */
  sleep?: (ms: number) => Promise<void>;
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * How much of an error body the executor sent is worth keeping when it isn't
 * this protocol's own `{ error }` JSON.
 */
const MAX_ERROR_BODY_CHARS = 200;

/**
 * What the executor's error body actually says, in one line.
 *
 * The endpoint is a URL in a `.env` file, so the likeliest failure is that
 * nothing is listening at it — and what answers then is a CDN's HTML error
 * page, not this protocol. Inlining that verbatim put kilobytes of markup into
 * the run's `error`, the run ledger and the portal's view of the failure,
 * burying the one fact that mattered. So: read the runner's own `{ error }`
 * JSON when that is what came back, name an HTML page as an HTML page, and
 * truncate anything else.
 */
function describeErrorBody(body: string): string | null {
  const text = body.trim();
  if (!text) return null;
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      const message = parsed?.error ?? parsed?.message;
      if (typeof message === "string" && message.trim()) return message.trim();
    } catch {
      // Not the protocol's JSON after all; fall through and treat it as text.
    }
  }
  if (text.startsWith("<")) {
    return "the endpoint answered with an HTML error page, not this protocol";
  }
  return text.length > MAX_ERROR_BODY_CHARS
    ? `${text.slice(0, MAX_ERROR_BODY_CHARS)}\u2026`
    : text;
}

/**
 * The names Claude Code will authenticate with, in its own order of
 * precedence. A container has no interactive login and no keychain, so one of
 * these has to travel with the run or the agent cannot talk to the model at
 * all.
 */
const MODEL_CREDENTIALS = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY"];

/**
 * Why this run cannot authenticate to the model, or null if it can.
 *
 * Checked before dispatch because the failure is otherwise expensive and
 * opaque: the container starts, the launcher assembles the run, and `claude`
 * exits with "Not logged in · Please run /login" — which reads like a broken
 * image rather than a missing environment value. The two causes are distinct
 * and the message says which one it is: the install never set a credential, or
 * the export policy withheld the one it has.
 */
export function describeMissingModelCredential(
  env: Record<string, string>,
  withheld: string[]
): string | null {
  if (MODEL_CREDENTIALS.some((name) => env[name])) return null;
  const blocked = MODEL_CREDENTIALS.filter((name) => withheld.includes(name));
  if (blocked.length > 0) {
    return (
      `No model credential reached the container: ${blocked.join(" and ")} ` +
      `${blocked.length > 1 ? "are" : "is"} set on this install but withheld by the ` +
      `export policy. Add ${blocked.length > 1 ? "one of them" : "it"} to ` +
      `harness/secrets.json § exportable, with the reason it may leave the machine.`
    );
  }
  return (
    `No model credential to send to the container. A container has no Claude ` +
    `login, so set CLAUDE_CODE_OAUTH_TOKEN (from \`claude setup-token\`) or ` +
    `ANTHROPIC_API_KEY where the orchestrator reads it — see ` +
    `docs/EXECUTORS.md § Model credentials.`
  );
}

/**
 * The failure message for an executor that answered, but refused. The two
 * statuses worth a hint are the two misconfigurations: a 404 means the URL has
 * no runner behind it, and a 401/403 means the two halves of the shared token
 * disagree. Both are a `.env` fix, and saying so beats making someone read a
 * status code.
 */
export function describeExecutorRefusal(
  status: number,
  body: string,
  endpoint: string
): string {
  const detail = describeErrorBody(body);
  const hint =
    status === 404
      ? ` There is no runner at ${endpoint} — check EXECUTOR_ENDPOINT, and that the Worker is deployed.`
      : status === 401 || status === 403
        ? " The executor rejected the bearer token: EXECUTOR_TOKEN has to match the secret set on the runner."
        : "";
  return `Executor refused the run: ${status}${detail ? ` (${detail})` : ""}.${hint}`;
}

/**
 * Whether this refusal is the platform saying "come back in a moment", as
 * opposed to anything that will still be true in four minutes.
 *
 * Two refusals qualify, both conditions that clear on their own, which nothing
 * else here does:
 *
 *   - A 503 whose body says there is no container instance available. That is
 *     Cloudflare's scheduler reporting that the pre-warmed spare has been
 *     claimed and the replacement is still pulling its image.
 *   - The runner's own 503 `runner is shutting down`: the lane's instance has
 *     been sent SIGTERM (a redeploy) and is finishing the turn it had before it
 *     exits. Once it has, the next attempt starts a replacement. See
 *     harness/src/executor/shutdown.ts.
 *
 * Two near neighbours deliberately do **not** match, because retrying them
 * would turn a fast, legible failure into a four-minute one:
 *
 *   - The real concurrency ceiling, which arrives as `500 (Failed to start
 *     container: Maximum number of running container instances exceeded)`. The
 *     fix is `max_instances` or fewer lanes, and no amount of waiting helps.
 *   - The Worker's own `503 {"error":"executor not configured"}`, which means
 *     `EXECUTOR_TOKEN` is unset on the runner. A `.env` fix, not a wait.
 *
 * Note the body's own guess ("likely because you have reached your max
 * concurrent instance count…") is not to be believed: it was wrong for every
 * observed occurrence — the app's `max_instances` is 20 and 7 lanes were
 * active. The status code is what distinguishes the two cases.
 *
 * **Safe to repeat.** The platform's 503 comes from `getContainer(...).fetch()`
 * in `containers/worker/src/index.ts`, which fails before the request reaches
 * `containers/runner/server.mjs` at all; the runner's is answered before
 * `runner.start` — so either way there is no run id, no workspace claim and
 * nothing started. A retry cannot double-start a run because the
 * executor never accepted the first one. Any refusal that might have been
 * accepted-then-reported fails through the path above instead.
 */
export function isContainerWarmupRefusal(status: number, body: string): boolean {
  return (
    status === 503 &&
    /no container instance available|runner is shutting down/i.test(body)
  );
}

/**
 * The waits between dispatch attempts: exponential from
 * `CONTAINER_WARMUP_INITIAL_DELAY_MS`, capped at
 * `CONTAINER_WARMUP_MAX_DELAY_MS`, and cut off so the total never exceeds the
 * budget.
 *
 * A schedule rather than a wall-clock deadline, so the number of attempts is
 * fixed and the loop is bounded by something a test can assert on without
 * owning the clock.
 */
export function containerWarmupBackoff(
  budgetMs: number = CONTAINER_WARMUP_BUDGET_MS,
  initialMs: number = CONTAINER_WARMUP_INITIAL_DELAY_MS,
  maxMs: number = CONTAINER_WARMUP_MAX_DELAY_MS
): number[] {
  const delays: number[] = [];
  let total = 0;
  let delay = initialMs;
  while (total + delay <= budgetMs) {
    delays.push(delay);
    total += delay;
    delay = Math.min(delay * 2, maxMs);
  }
  return delays;
}

/** A duration a person reads, for the message a timed-out retry fails with. */
function formatWaited(ms: number): string {
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes}m${rest}s` : `${minutes}m`;
}

/**
 * The lane name a conversation's runs travel under, exactly as `X-Caddie-Lane`
 * carries it. Sanitized because it is an HTTP header and names a Durable
 * Object; shared with `discardLaneState` so a discard names the same lane the
 * runs did.
 */
export function laneName(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) return DEFAULT_LANE;
  return trimmed.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 128) || DEFAULT_LANE;
}

export type DiscardLaneStateOutcome =
  | { discarded: true; deleted: boolean }
  | { discarded: false; reason: string };

/**
 * Ask the executor to discard a lane's saved disk state, because the coding
 * session that owned the lane has closed (MAT-194's archive in R2;
 * `DELETE /lane/saved-state` in containers/worker/src/index.ts). The Worker
 * leaves a closed marker so the lane's last end-of-turn save can't put the
 * archive back.
 *
 * Never throws, and never refuses to be called: what comes back says whether
 * it happened. The caller logs a failure and carries on — the bucket's
 * lifecycle rule removes the archive a few days later regardless.
 *
 * The shared default lane is never discarded: it belongs to no session.
 */
export async function discardLaneState(opts: {
  endpoint: string;
  token: string;
  lane: string;
  fetchImpl?: typeof fetch;
}): Promise<DiscardLaneStateOutcome> {
  const lane = laneName(opts.lane);
  if (lane === DEFAULT_LANE) return { discarded: false, reason: "the shared default lane is never discarded" };
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.endpoint.replace(/\/+$/, "")}/lane/saved-state`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${opts.token}`, "x-caddie-lane": lane },
    });
    if (!res.ok) {
      const detail = describeErrorBody(await res.text().catch(() => ""));
      return { discarded: false, reason: `the executor answered ${res.status}${detail ? ` (${detail})` : ""}` };
    }
    const body = (await res.json().catch(() => null)) as { deleted?: unknown } | null;
    return { discarded: true, deleted: body?.deleted === true };
  } catch (err) {
    return { discarded: false, reason: `the executor could not be reached: ${(err as Error).message}` };
  }
}

export function createRemoteDispatcher(config: RemoteDispatcherConfig): RunDispatcher {
  const {
    endpoint,
    token,
    secrets,
    policy,
    perRunEnv,
    mcpProxy,
    controlUrl = `${process.env.PORTAL_URL ?? "http://localhost:3000"}/api/control`,
    workspace,
    home,
    onDispatched,
    pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
    runCeilingMs = DEFAULT_RUN_CEILING_MS,
    partialSnapshotIntervalMs = PARTIAL_TRANSCRIPT_INTERVAL_MS,
    fetchImpl = fetch,
    sleep = realSleep,
  } = config;

  const base = endpoint.replace(/\/+$/, "");

  function failed(
    input: AgentInput,
    error: string,
    extra: Partial<AgentResult> = {}
  ): AgentResult {
    console.error(`[RemoteExecutor] ${error}`);
    return {
      success: false,
      output: null,
      rawText: "",
      sessionId: input.sessionId ?? "",
      error,
      executor: "ephemeral",
      ...extra,
    };
  }

  /**
   * One request to the executor.
   *
   * `lane` picks the container instance. The Worker routes on it, so every
   * request for one run — the POST and all its polls — has to carry the same
   * value, or a poll lands on an instance that never had the run and reads as
   * "the container slept mid-run".
   */
  async function call(path: string, lane: string, init?: RequestInit): Promise<Response> {
    return fetchImpl(`${base}${path}`, {
      ...init,
      headers: {
        ...init?.headers,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-caddie-lane": lane,
      },
    });
  }

  /**
   * The container lane for a run. The conversation's lane when it has one,
   * else the shared default — see `AgentInput.lane`. Sanitized because it
   * travels as an HTTP header and names a Durable Object.
   */
  function laneOf(input: AgentInput): string {
    return laneName(input.lane);
  }

  /**
   * Take the reply target off the run and keep it here.
   *
   * `CADDIE_REPLY_TARGET` is how the `reply` tool learns the destination on the
   * orchestrator, and the tool refuses to run without it — on a local run an
   * absent one means a scheduled or portal run with nowhere to answer. A
   * container gets the placeholder instead: enough for the tool to know a reply
   * is possible, and nothing about who it reaches. Nothing depends on the
   * container respecting it; `authorizeControlCall` overwrites whatever comes
   * back.
   */
  function withheldReplyTarget(input: AgentInput): {
    scope: BrokerScope;
    input: AgentInput;
  } {
    const injected = input.additionalEnv?.CADDIE_REPLY_TARGET;
    if (!injected) return { scope: {}, input };
    let replyTarget: unknown;
    try {
      replyTarget = JSON.parse(injected);
    } catch {
      // A malformed target is one `reply` would have refused locally too.
      console.warn("[RemoteExecutor] CADDIE_REPLY_TARGET is not JSON; not brokering replies.");
      return { scope: {}, input };
    }
    return {
      scope: { replyTarget },
      input: {
        ...input,
        additionalEnv: {
          ...input.additionalEnv,
          CADDIE_REPLY_TARGET: JSON.stringify(BROKERED_REPLY_TARGET),
        },
      },
    };
  }

  /**
   * Take the coding session off the run and keep it here.
   *
   * The session a run may close is the conversation it IS — a Slack Code
   * channel, recorded by the portal when the session was opened. It stays on
   * this side for the same reason the reply target does: a container that can
   * name the session it closes is a container that can archive someone else's,
   * and the only thing it gains by being told is the ability to get it wrong.
   *
   * So the container is handed only a placeholder (`BROKERED_SESSION_CHANNEL`,
   * which is how `post_update` knows it is in a session), `close_session` and
   * `post_update` carry no channel, and the broker substitutes this when it
   * executes the call. A run that is not a
   * code-channel session leaves it unset, and the call is refused with a reason
   * rather than archiving a guess. See ./control-broker.ts.
   */
  function withheldSessionChannel(input: AgentInput): {
    scope: BrokerScope;
    input: AgentInput;
  } {
    const { sessionChannel, ...rest } = input;
    if (!sessionChannel) return { scope: {}, input };
    // Told that it is a session, not which: enough for `post_update` to list
    // itself. See `BROKERED_SESSION_CHANNEL`.
    return {
      scope: { sessionChannel },
      input: {
        ...rest,
        additionalEnv: { ...rest.additionalEnv, CADDIE_SESSION_CHANNEL: BROKERED_SESSION_CHANNEL },
      },
    };
  }

  /**
   * What this run may proxy, and the live session it proxies through.
   *
   * `granted` travels alongside `session` rather than being read off it,
   * because the empty case has to be representable without a session existing:
   * a run that proxies nothing gets `{ granted: [], session: null }`, and every
   * proxied call it makes is refused.
   */
  interface ProxyGrant {
    granted: string[];
    session: McpProxySession | null;
  }

  const NO_PROXY: ProxyGrant = { granted: [], session: null };

  /**
   * Open the proxy for this run, or don't.
   *
   * Nothing is started for a profile that declares nothing — no client, no
   * subprocess, no cost. The servers themselves connect lazily inside the
   * session, on the first `tools/list`, which is what the stub asks for at
   * container start.
   */
  async function openProxy(input: AgentInput): Promise<ProxyGrant> {
    if (!mcpProxy) return NO_PROXY;
    const granted = await mcpProxy.grantedFor(input);
    if (granted.length === 0) return NO_PROXY;
    console.log(
      `[RemoteExecutor] Profile "${input.profile ?? "(base)"}" may proxy MCP ` +
        `servers: ${granted.join(", ")}`
    );
    return { granted, session: mcpProxy.open(granted) };
  }

  /**
   * Execute the control calls one poll collected, and post the answers back.
   *
   * Sequentially, in the order the container queued them: two `reply` calls
   * from one turn are two messages in a thread, and a thread has an order.
   *
   * A failure to deliver the answers is logged and nothing more. The calls
   * themselves have already happened — the reply was sent — so the run should
   * not be failed over it; the tool inside the container will hang until the
   * run ends and then be told the call went unanswered, which is the honest
   * report of exactly this situation.
   */
  async function brokerCalls(
    runId: string,
    lane: string,
    pending: ControlCall[],
    scope: BrokerScope,
    proxy: ProxyGrant
  ): Promise<void> {
    const results: ControlResult[] = [];
    for (const pendingCall of pending) {
      console.log(
        `[RemoteExecutor] Brokering "${pendingCall.action}" for run ${runId} ` +
          `(call ${pendingCall.callId})`
      );
      // Two destinations on one queue. A control action goes to the local
      // control API through the broker's allowlist; an MCP proxy action never
      // touches that API at all and is resolved against this machine's own
      // mounted servers instead. The split is on the action name because the
      // two authorize against different things — a verb allowlist, and a
      // per-profile capability grant. See ./mcp-proxy.ts.
      results.push(
        isMcpProxyAction(pendingCall.action)
          ? await executeProxyCall(pendingCall, proxy.session, proxy.granted)
          : await executeControlCall(pendingCall, scope, { controlUrl, fetchImpl })
      );
    }
    try {
      const res = await call(`/run/${runId}/control-results`, lane, {
        method: "POST",
        body: JSON.stringify({ results }),
      });
      if (!res.ok) {
        console.warn(
          `[RemoteExecutor] Couldn't return ${results.length} control result(s) ` +
            `for run ${runId}: ${res.status}`
        );
      }
    } catch (err) {
      console.warn(
        `[RemoteExecutor] Couldn't return control results for run ${runId}: ${
          err instanceof Error ? err.message : err
        }`
      );
    }
  }

  /**
   * What to do with a message the lane was too busy to take: put it into the
   * turn that is already running (MAT-177).
   *
   * This is the whole of the bug it fixes. The 409 used to end here as a failed
   * run — `failed()` records the failure and delivers nothing, so the person
   * who sent the message got total silence while a comment in this file and a
   * paragraph in docs/EXECUTORS.md both claimed they were told their earlier
   * turn was still working. Four of one evening's Slack messages went that way,
   * including one carrying a behaviour request that was therefore never acted
   * on.
   *
   * It does not lift the lane invariant. A lane still runs one run at a time;
   * there is still one clone, one engine process and one transcript in that
   * container. The message becomes another message in the run that holds them,
   * which is exactly what the persistent executor has done since MAT-155.
   *
   * Two outcomes, and the second one matters as much as the first:
   *
   *   - **Steered.** The result carries `steered: true` and no text. The turn
   *     it joined settles once, in the handler that started it, and that
   *     handler delivers the answer — so the caller must not treat this as a
   *     run of its own.
   *   - **Not steerable.** The run was finishing, the injection was refused, or
   *     the runner is an older build with no steer endpoint. The result carries
   *     `laneBusy: true`, which is the caller's cue to hold the message and run
   *     it as the conversation's next turn. Dropping it is the one unacceptable
   *     outcome.
   */
  async function steer(input: AgentInput, lane: string, busy: Response): Promise<AgentResult> {
    const stillRunning =
      `The "${lane}" lane is still running an earlier turn. A lane runs one run ` +
      `at a time — its container has one workspace`;

    let busyRunId: string | undefined;
    try {
      ({ runId: busyRunId } = (await busy.json()) as RunBusy);
    } catch {
      // An older runner, or a proxy's own 409 page. Either way there is no run
      // id to steer, which the floor below handles.
    }
    if (!busyRunId) {
      return failed(
        input,
        `${stillRunning} — and it did not say which run holds the lane, so this ` +
          `message could not be added to it. It will run as the next turn instead.`,
        { laneBusy: true }
      );
    }

    // A steer is a message, so it has the same cargo a run does: the files it
    // names were downloaded here and the text points at them here. Carried the
    // same way, because a screenshot sent while the agent is working is still
    // a screenshot it has to be able to open — see ./attachments.ts.
    const attachments = await collectAttachments(input.attachments ?? [], workspace);
    if (attachments.length > 0) {
      const carried = attachments.filter((a) => a.content !== undefined).length;
      console.log(
        `[RemoteExecutor] Sending ${carried}/${attachments.length} attachment(s) ` +
          `with a steer for run ${busyRunId}`
      );
    }

    let outcome: SteerResult;
    try {
      const res = await call(`/run/${busyRunId}/steer`, lane, {
        method: "POST",
        body: JSON.stringify({
          prompt: input.steerPrompt ?? input.prompt,
          ...(attachments.length > 0 ? { attachments } : {}),
        }),
      });
      if (res.status === 404) {
        // No steer endpoint on this runner: the container is running an image
        // from before MAT-177. Not an error to report as one — the floor is the
        // behaviour that build supports.
        return failed(
          input,
          `${stillRunning} — and its runner has no steer endpoint, so this ` +
            `message could not be added to that turn. It will run as the next ` +
            `turn instead.`,
          { laneBusy: true }
        );
      }
      const body = await res.text();
      outcome = JSON.parse(body) as SteerResult;
    } catch (err) {
      return failed(
        input,
        `${stillRunning} — and this message could not be added to that turn ` +
          `(${err instanceof Error ? err.message : err}). It will run as the ` +
          `next turn instead.`,
        { laneBusy: true }
      );
    }

    if (!outcome?.steered) {
      const reason =
        (outcome && "reason" in outcome && outcome.reason) || "the runner refused it";
      return failed(
        input,
        `${stillRunning} — and this message could not be added to that turn: ` +
          `${reason}. It will run as the next turn instead.`,
        { laneBusy: true }
      );
    }

    console.log(
      `[RemoteExecutor] Message folded into run ${busyRunId}, the turn already ` +
        `in flight on lane "${lane}" — no second run started`
    );
    return {
      success: true,
      output: null,
      // Deliberately empty. The turn this joined has one result and one reply,
      // and the handler that started it owns both; any text here would be
      // delivered as a second answer to the same turn.
      rawText: "",
      sessionId: input.sessionId ?? "",
      executor: "ephemeral",
      steered: true,
    };
  }

  /**
   * Tell the conversation something about its own run — that it is waiting on
   * a cold container, or that the attempt it was waiting on was lost.
   *
   * Through the broker a run's own `reply` goes through, with the destination
   * supplied from the orchestrator's record (`scope.replyTarget`) exactly as
   * `authorizeControlCall` does for the container — the dispatcher has no other
   * way to reach the conversation, and a second delivery path would be a second
   * thing to keep correct. A run with no conversation (scheduled, one-off) has
   * no target, so there is nobody to tell and nothing is posted.
   *
   * Best effort: a notice that fails to post must not fail the run it was about.
   */
  async function postNotice(scope: BrokerScope, label: string, message: string): Promise<void> {
    if (scope.replyTarget === undefined) return;
    const notice: ControlCall = {
      callId: `${label}-${Date.now()}`,
      action: "reply",
      payload: { message },
    };
    try {
      const result = await executeControlCall(notice, scope, { controlUrl, fetchImpl });
      if (result.status >= 300) {
        console.warn(
          `[RemoteExecutor] Couldn't post the "${label}" notice: ` +
            `${result.status} ${JSON.stringify(result.body).slice(0, 200)}`
        );
      }
    } catch (err) {
      console.warn(
        `[RemoteExecutor] Couldn't post the "${label}" notice: ${
          err instanceof Error ? err.message : err
        }`
      );
    }
  }

  /**
   * `POST /run`, retrying the one refusal that clears on its own.
   *
   * Returns the response to act on — a 2xx to poll, or a 409 to steer — or the
   * failure message to fail the run with. Every refusal except the warm-up 503
   * comes back on the first attempt, unchanged; see `isContainerWarmupRefusal`
   * for why that one is both transient and safe to repeat.
   */
  async function postRun(
    lane: string,
    request: RunRequest,
    scope: BrokerScope
  ): Promise<{ res: Response } | { refusal: string }> {
    const backoff = containerWarmupBackoff();
    let waitedMs = 0;
    let noticePosted = false;

    for (let attempt = 0; ; attempt++) {
      const res = await call("/run", lane, { method: "POST", body: JSON.stringify(request) });
      if (res.ok || res.status === 409) return { res };

      const body = await res.text().catch(() => "");
      if (!isContainerWarmupRefusal(res.status, body)) {
        return { refusal: describeExecutorRefusal(res.status, body, base) };
      }

      const delay = backoff[attempt];
      if (delay === undefined) {
        // The budget is spent. Fail through the ordinary refusal path, saying
        // what was tried — otherwise this reads as an instant refusal and the
        // next person to look spends the four minutes again by hand.
        return {
          refusal:
            `${describeExecutorRefusal(res.status, body, base)} Retried for ` +
            `${formatWaited(waitedMs)} over ${attempt + 1} attempts while the ` +
            `platform placed a container, and no instance became available. ` +
            `See docs/EXECUTORS.md § Cold starts.`,
        };
      }

      if (!noticePosted && waitedMs + delay >= CONTAINER_WARMUP_NOTICE_AFTER_MS) {
        // Once per dispatch, not once per attempt, and only when the wait is
        // already known to be long enough to be worth mentioning.
        noticePosted = true;
        await postNotice(scope, "warmup", CONTAINER_WARMUP_NOTICE);
      }

      console.warn(
        `[RemoteExecutor] No warm container for lane "${lane}" (attempt ` +
          `${attempt + 1}); retrying in ${Math.round(delay / 1000)}s`
      );
      await sleep(delay);
      waitedMs += delay;
    }
  }

  /**
   * A run the executor stopped knowing about while we were polling it.
   *
   * The 404 is honest rather than a glitch: the runner's run table is in
   * memory (`containers/runner/server.mjs`), so an instance that was replaced
   * genuinely never had the run. See `launch` for what is done about it.
   */
  interface LostRun {
    runId: string;
    /** The most recent snapshot the poll collected, if it collected one. */
    partial: SessionTranscript | null;
  }

  function isLost(outcome: AgentResult | LostRun): outcome is LostRun {
    return "runId" in outcome;
  }

  /**
   * Why this lane's container last stopped, as one line for the log, or null.
   *
   * The question only the platform can answer, and only after the fact: by the
   * time a poll 404s there is nothing in the container to ask. The Worker keeps
   * the `onStop` reason in the lane's Durable Object storage for exactly this
   * (`containers/worker/src/index.ts`), so the orchestrator's own log can carry
   * the cause of a lost run instead of leaving the next occurrence
   * diagnosable only by someone tailing at the right moment.
   *
   * Best-effort to the point of being silent about its own failures: a runner
   * from before this route existed answers 404, an older Worker proxies the
   * request into a container that knows nothing about it, and neither is worth
   * a word in a failure that is about something else.
   */
  async function lastContainerStop(lane: string): Promise<string | null> {
    try {
      const res = await call("/lane/stop-reason", lane);
      if (!res.ok) return null;
      const stop = (await res.json()) as LaneStop;
      if (!stop?.reason) return null;
      const when = stop.at ? ` at ${new Date(stop.at).toISOString()}` : "";
      return `${stop.reason}${when}`;
    } catch {
      return null;
    }
  }

  /**
   * Put a lost run's partial transcript where every reader of transcripts
   * looks, and say where that was.
   *
   * The same call the `done` path makes, on a conversation that never reached
   * `done`. That is the point: a turn killed at minute three used to leave
   * nothing at all — no partial answer, no timings, nothing for `introspect` or
   * the portal's transcript view — which is why the timing data for the run
   * this ticket came from was unrecoverable afterwards.
   *
   * Written under the session's own id, so it is the conversation's record and
   * the next turn can resume from it. A retry that succeeds writes its own,
   * longer transcript of the same conversation over this one, and that is
   * correct: it contains the same history plus a turn that actually finished.
   */
  async function saveLostTranscript(
    partial: SessionTranscript | null
  ): Promise<string | null> {
    if (!partial) return null;
    try {
      return await restoreSession(partial, { workspace, home });
    } catch (err) {
      console.warn(
        `[RemoteExecutor] Couldn't save the partial transcript for session ` +
          `${partial.sessionId}: ${err instanceof Error ? err.message : err}`
      );
      return null;
    }
  }

  /**
   * Dispatch this turn, poll it, and return its result — or report that the
   * executor lost it.
   *
   * The body of what `launch` used to be, lifted out so that a lost run can be
   * dispatched a second time without `launch` having to reassemble any of it.
   * Everything per-run is built here and therefore built again on a retry,
   * which is deliberate for `perRunEnv`: a short-lived scoped git token minted
   * for the lost attempt may well have expired by now.
   */
  async function attemptRun(
    input: AgentInput,
    dispatchInput: AgentInput,
    lane: string,
    scope: BrokerScope,
    announceDispatched: () => void,
    /**
     * The run a previous attempt was told had been lost, on a re-dispatch.
     *
     * Checked against the 409 below, and the reason that check exists: a 404
     * is strong evidence the instance is gone but not proof, and if the run
     * turns out to still be in flight then steering this prompt into it would
     * hand the turn's answer to a handler that has already walked away from it.
     * Going back to polling the run we thought we had lost is both cheaper and
     * correct.
     */
    lostRunId?: string
  ): Promise<AgentResult | LostRun> {
    const { env, withheld } = provisionRunEnv({
      executor: "ephemeral",
      secrets: await secrets(),
      policy: await policy(),
      perRun: perRunEnv ? await perRunEnv(input) : {},
    });
    const missingCredential = describeMissingModelCredential(env, withheld);
    if (missingCredential) {
      announceDispatched();
      return failed(input, missingCredential);
    }
    if (withheld.length > 0) {
      // Not a warning: this is the policy working. It's logged because "the
      // cloud run didn't have X" needs an answer that isn't guesswork.
      console.log(
        `[RemoteExecutor] Host-only, not sent to the container: ${withheld.join(", ")}`
      );
    }

    // The files this turn's prompt names travel with it. They were downloaded
    // on this machine and the prompt points at them here, which is a path the
    // container doesn't have — so the bytes go out and the runner repoints the
    // prompt at its own copy. See ./attachments.ts.
    const attachments = await collectAttachments(input.attachments ?? [], workspace);
    if (attachments.length > 0) {
      const carried = attachments.filter((a) => a.content !== undefined).length;
      console.log(
        `[RemoteExecutor] Sending ${carried}/${attachments.length} attachment(s) ` +
          `to the container` +
          (carried < attachments.length
            ? `; withheld: ${attachments
                .filter((a) => a.content === undefined)
                .map((a) => `${a.fileName} (${a.unavailable})`)
                .join(", ")}`
            : "")
      );
    }

    const request: RunRequest = {
      input: serializeInput(dispatchInput),
      env,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(input.sessionId
        ? {
            transcript:
              (await exportSession(input.sessionId, { workspace, home })) ?? undefined,
          }
        : {}),
    };
    if (input.sessionId && !request.transcript) {
      // Worth saying out loud: the run will start a new session instead of
      // continuing the old one, and the agent will have no memory of the turn
      // the person is replying to.
      console.warn(
        `[RemoteExecutor] No local transcript for session ${input.sessionId} — ` +
          `the container has nothing to resume from.`
      );
    }

    let runId: string;
    /** Set when the 409 turned out to name the run we thought we had lost. */
    let resumed: string | undefined;
    try {
      // Retries the platform's "no warm instance" 503 and nothing else; every
      // other refusal comes back here as a message to fail with.
      const posted = await postRun(lane, request, scope);
      if ("refusal" in posted) return failed(input, posted.refusal);
      const { res } = posted;
      if (res.status === 409) {
        // The run we were told had been lost is holding the lane after all —
        // the 404 was a blip, not an eviction. Resume polling it rather than
        // steering this prompt into it: the turn is still going and its answer
        // has to come back to this call.
        const busyRunId = lostRunId
          ? ((await res
              .clone()
              .json()
              .catch(() => ({}))) as RunBusy).runId
          : undefined;
        if (busyRunId && busyRunId === lostRunId) {
          console.log(
            `[RemoteExecutor] Run ${busyRunId} is still running on lane "${lane}" ` +
              `after the 404 that looked like a loss; polling it again instead of ` +
              `re-dispatching`
          );
          resumed = busyRunId;
        } else {
          // The lane is one container with one workspace, and it is already
          // running something. That invariant stands: two coding runs in one
          // clone corrupt each other. What this message gets is not a second run
          // but a place in the turn that already owns the clone — see `steer`.
          return await steer(input, lane, res);
        }
      }
      if (resumed) {
        runId = resumed;
      } else {
        ({ runId } = (await res.json()) as RunAccepted);
        if (!runId) return failed(input, "Executor accepted the run without a run id.");
      }
    } catch (err) {
      return failed(
        input,
        `Couldn't reach the ephemeral executor at ${base}: ${
          err instanceof Error ? err.message : err
        }`
      );
    } finally {
      announceDispatched();
    }

    console.log(
      `[RemoteExecutor] Run ${runId} ${resumed ? "picked back up on" : "started on"} ` +
        `the ephemeral executor (lane "${lane}")`
    );

    // Opened for the life of the run and closed in `finally`, because the
    // servers it holds are this machine's: a stdio capability is a child
    // process and a hosted one an open HTTP session, and a run that ends
    // without closing them leaks one of each per cloud turn.
    const proxy = await openProxy(input);
    try {
      return await poll(input, runId, lane, scope, proxy);
    } finally {
      await proxy.session?.close().catch((err) => {
        console.warn(
          `[RemoteExecutor] Couldn't close the MCP proxy for run ${runId}: ${
            err instanceof Error ? err.message : err
          }`
        );
      });
    }
  }

  /**
   * Run one turn on the ephemeral executor, dispatching it a second time if
   * the executor loses the first attempt.
   *
   * **What "lost" means.** A container instance can disappear mid-run — a
   * `wrangler deploy` replacing it, or Cloudflare reclaiming or relocating one;
   * nothing pins an instance. The replacement answers the next poll with a 404
   * because the runner's run table is in memory and it genuinely never had the
   * run. Until MAT-181 that was the end of the turn: no reply, no transcript,
   * no run record, and a person's question answered with silence.
   *
   * Three things happen here instead, and they are independent — each is worth
   * having without the others:
   *
   *   1. **The turn is dispatched again, once.** Its input never left this
   *      machine, so re-dispatching costs a cold start and nothing else. The
   *      retry is told, ahead of the prompt, that an earlier attempt was lost
   *      and to read the branch before redoing work — see
   *      `LOST_RUN_PROMPT_PREFIX`, because the lost attempt may have pushed
   *      commits or opened a pull request that the retry cannot see.
   *   2. **The partial transcript is kept.** The poll collects a snapshot
   *      every `PARTIAL_TRANSCRIPT_INTERVAL_MS`, so a run killed at minute
   *      three leaves a record of itself instead of nothing, and its last
   *      words can be delivered — framed as partial — rather than dropped.
   *   3. **The stop reason is logged.** From the lane's Durable Object, which
   *      outlives the instance; see `lastContainerStop`.
   *
   * A second loss fails the turn as the first one used to, now with the
   * partial answer and the cause attached.
   */
  async function launch(input: AgentInput): Promise<AgentResult> {
    const lane = laneOf(input);
    // Fired once, as soon as this run has either claimed the lane or finally
    // failed to — see `onDispatched`. Idempotent so the call sites don't have
    // to reason about which path they took, and hoisted above the retry loop
    // because a re-dispatch is the same turn claiming the same lane: firing it
    // twice would tell the lane gate a second message had arrived.
    let dispatchAnnounced = false;
    const announceDispatched = () => {
      if (dispatchAnnounced) return;
      dispatchAnnounced = true;
      try {
        onDispatched?.(lane);
      } catch (err) {
        console.warn(
          `[RemoteExecutor] onDispatched threw for lane "${lane}": ` +
            `${err instanceof Error ? err.message : err}`
        );
      }
    };

    // The reply target stays here. The container is told only that a reply is
    // possible — see `BROKERED_REPLY_TARGET` — and the broker supplies the real
    // destination when it executes the call. So a cloud run that has read a
    // hostile repository cannot be talked into answering someone new, which
    // matters most on the one lane whose purpose is running other people's
    // code.
    const { scope: replyScope, input: withoutReplyTarget } = withheldReplyTarget(input);
    // Same reasoning for the session this run may close: the channel stays
    // here and the broker supplies it, so a run can only ever end itself.
    const { scope: sessionScope, input: dispatchInput } =
      withheldSessionChannel(withoutReplyTarget);
    const scope: BrokerScope = { ...replyScope, ...sessionScope };

    let attemptInput = dispatchInput;
    let lostRunId: string | undefined;
    for (let redispatches = 0; ; redispatches++) {
      const outcome = await attemptRun(
        input,
        attemptInput,
        lane,
        scope,
        announceDispatched,
        lostRunId
      );
      if (!isLost(outcome)) return outcome;

      const { runId, partial } = outcome;
      lostRunId = runId;
      const stopReason = await lastContainerStop(lane);
      const savedTo = await saveLostTranscript(partial);
      console.warn(
        `[RemoteExecutor] Executor lost run ${runId} on lane "${lane}" (404): ` +
          `the instance holding it is gone. Container stop reason: ` +
          `${stopReason ?? "not recorded by the platform"}.` +
          (savedTo ? ` Partial transcript saved to ${savedTo}.` : " No partial transcript.")
      );

      if (redispatches >= MAX_LOST_RUN_REDISPATCHES) {
        // Fail as it did before this ticket, but never emptily: whatever the
        // lost attempts had said is delivered as a partial answer, and the
        // session id is the one they ran in so the next turn resumes the
        // conversation they left rather than starting a new one.
        const partialAnswer = partial ? lastAssistantText(partial.jsonl) : null;
        return failed(
          input,
          `Executor lost run ${runId} (404) and the re-dispatched attempt was ` +
            `lost too. The container instance went away mid-run; stop reason: ` +
            `${stopReason ?? "not recorded by the platform"}.` +
            (savedTo
              ? ` A partial transcript of the turn is at ${savedTo}.`
              : ` No transcript of the turn survived.`) +
            ` Any work it did is on its branch. See docs/EXECUTORS.md § Lost runs.`,
          {
            ...(partial ? { sessionId: partial.sessionId } : {}),
            ...(partialAnswer
              ? {
                  rawText:
                    `${partialAnswer}\n\n---\n\n*This turn's container went away ` +
                    `before it finished, twice over, so the above is as far as it ` +
                    `got. Anything it pushed is on its branch.*`,
                }
              : {}),
          }
        );
      }

      console.warn(
        `[RemoteExecutor] Re-dispatching the turn on lane "${lane}" ` +
          `(attempt ${redispatches + 2} of ${MAX_LOST_RUN_REDISPATCHES + 1})`
      );
      await postNotice(scope, "lost-run", LOST_RUN_NOTICE);
      attemptInput = {
        ...attemptInput,
        prompt: `${LOST_RUN_PROMPT_PREFIX}\n\n---\n\n${attemptInput.prompt}`,
        // A steer carries its own text, and a message folded into a turn that
        // was then lost needs the same warning as the prompt does.
        ...(attemptInput.steerPrompt
          ? {
              steerPrompt: `${LOST_RUN_PROMPT_PREFIX}\n\n---\n\n${attemptInput.steerPrompt}`,
            }
          : {}),
      };
    }
  }

  /**
   * Poll one started run to completion, or report that the executor lost it.
   *
   * Also the thing that keeps the partial record: every
   * `PARTIAL_TRANSCRIPT_INTERVAL_MS` one poll asks for the transcript as it
   * stands (`?partial=1`) and the newest snapshot is held here, so that a run
   * which disappears has left at most a minute of work unaccounted for. Not on
   * every poll — that is the whole conversation moving every five seconds for
   * a snapshot almost nobody ever reads.
   */
  async function poll(
    input: AgentInput,
    runId: string,
    lane: string,
    scope: BrokerScope,
    proxy: ProxyGrant
  ): Promise<AgentResult | LostRun> {
    const deadline = Date.now() + runCeilingMs;
    let partial: SessionTranscript | null = null;
    let nextSnapshotAt = Date.now() + partialSnapshotIntervalMs;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let status: RunStatus;
      const wantSnapshot = Date.now() >= nextSnapshotAt;
      try {
        // `awaitControl` holds the request open until there is something to
        // say, so a queued `reply` is collected in milliseconds instead of on
        // the next tick of this loop's timer.
        const res = await call(
          `/run/${runId}?awaitControl=1${wantSnapshot ? "&partial=1" : ""}`,
          lane
        );
        if (res.status === 404) {
          // Handed back rather than failed here: whether this turn is tried
          // again is `launch`'s decision, and it is the thing holding the
          // input to try it with.
          return { runId, partial };
        }
        if (!res.ok) {
          // A transient 5xx mid-run shouldn't end a half-hour of work; keep
          // polling until the ceiling.
          console.warn(`[RemoteExecutor] Poll for ${runId} returned ${res.status}`);
          continue;
        }
        status = (await res.json()) as RunStatus;
      } catch (err) {
        console.warn(
          `[RemoteExecutor] Poll for ${runId} failed: ${
            err instanceof Error ? err.message : err
          }`
        );
        continue;
      }

      if (wantSnapshot) {
        // Rescheduled on the attempt rather than on the answer: a runner too
        // old to understand `partial=1` returns no transcript, and asking it
        // every five seconds forever would be a poll loop arguing with itself.
        nextSnapshotAt = Date.now() + partialSnapshotIntervalMs;
        if (status.status === "running" && status.transcript) {
          partial = status.transcript;
        }
      }

      // Before the done check: a run can queue a call and then finish, and the
      // tool waiting on it should get an answer either way.
      if (status.pending?.length) {
        await brokerCalls(runId, lane, status.pending, scope, proxy);
      }

      if (status.status !== "done") continue;

      if (status.transcript) {
        // Bring the conversation home: this is what `introspect`, the portal's
        // transcript view and the next turn's `--resume` all read.
        try {
          const path = await restoreSession(status.transcript, { workspace, home });
          console.log(`[RemoteExecutor] Transcript for run ${runId} saved to ${path}`);
        } catch (err) {
          console.warn(
            `[RemoteExecutor] Couldn't save the transcript for run ${runId}: ${
              err instanceof Error ? err.message : err
            }`
          );
        }
      }

      if (!status.result) {
        return failed(input, `Executor finished run ${runId} without a result.`);
      }
      return { ...status.result, executor: "ephemeral" };
    }

    // The other abnormal end, and the same treatment: a run the executor
    // stopped answering about is one whose record would otherwise be nothing.
    // Not a lost run, though — this is not re-dispatched. A turn that has
    // already burned the ceiling has usually burned it for a reason a second
    // attempt would burn again, and the ceiling sits past the runtime's own, so
    // reaching it means the executor stopped answering rather than that the
    // turn is slow.
    const savedTo = await saveLostTranscript(partial);
    const partialAnswer = partial ? lastAssistantText(partial.jsonl) : null;
    return failed(
      input,
      `Run ${runId} did not finish within ${Math.round(runCeilingMs / 60000)} minutes ` +
        `of polling the ephemeral executor.` +
        (savedTo ? ` A partial transcript of the turn is at ${savedTo}.` : ""),
      {
        ...(partial ? { sessionId: partial.sessionId } : {}),
        ...(partialAnswer
          ? {
              rawText:
                `${partialAnswer}\n\n---\n\n*The executor stopped answering about ` +
                `this turn before it finished, so the above is as far as it got. ` +
                `Anything it pushed is on its branch.*`,
            }
          : {}),
      }
    );
  }

  return { launch };
}
