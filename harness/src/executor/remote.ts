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
  type ControlCall,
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
import { exportSession, restoreSession } from "./transcript.js";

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
    const raw = input.lane?.trim();
    if (!raw) return DEFAULT_LANE;
    return raw.replace(/[^A-Za-z0-9._:-]/g, "-").slice(0, 128) || DEFAULT_LANE;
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

  async function launch(input: AgentInput): Promise<AgentResult> {
    const lane = laneOf(input);
    // Fired once, as soon as this run has either claimed the lane or finally
    // failed to — see `onDispatched`. Idempotent so the call sites don't have
    // to reason about which path they took.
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

    // The reply target stays here. The container is told only that a reply is
    // possible — see `BROKERED_REPLY_TARGET` — and the broker supplies the real
    // destination when it executes the call. So a cloud run that has read a
    // hostile repository cannot be talked into answering someone new, which
    // matters most on the one lane whose purpose is running other people's
    // code.
    const { scope, input: dispatchInput } = withheldReplyTarget(input);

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
    try {
      const res = await call("/run", lane, { method: "POST", body: JSON.stringify(request) });
      if (res.status === 409) {
        // The lane is one container with one workspace, and it is already
        // running something. That invariant stands: two coding runs in one
        // clone corrupt each other. What this message gets is not a second run
        // but a place in the turn that already owns the clone — see `steer`.
        return await steer(input, lane, res);
      }
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        return failed(input, describeExecutorRefusal(res.status, body, base));
      }
      ({ runId } = (await res.json()) as RunAccepted);
      if (!runId) return failed(input, "Executor accepted the run without a run id.");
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
      `[RemoteExecutor] Run ${runId} started on the ephemeral executor (lane "${lane}")`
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

  /** Poll one started run to completion. The body of `launch` after dispatch. */
  async function poll(
    input: AgentInput,
    runId: string,
    lane: string,
    scope: BrokerScope,
    proxy: ProxyGrant
  ): Promise<AgentResult> {
    const deadline = Date.now() + runCeilingMs;
    while (Date.now() < deadline) {
      await sleep(pollIntervalMs);
      let status: RunStatus;
      try {
        // `awaitControl` holds the request open until there is something to
        // say, so a queued `reply` is collected in milliseconds instead of on
        // the next tick of this loop's timer.
        const res = await call(`/run/${runId}?awaitControl=1`, lane);
        if (res.status === 404) {
          return failed(input, `Executor lost run ${runId} (404). It may have been evicted.`);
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

    return failed(
      input,
      `Run ${runId} did not finish within ${Math.round(runCeilingMs / 60000)} minutes ` +
        `of polling the ephemeral executor.`
    );
  }

  return { launch };
}
