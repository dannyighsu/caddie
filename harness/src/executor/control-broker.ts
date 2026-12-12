/**
 * Control Broker
 *
 * How a run in a container reaches the control API without the control API
 * being reachable.
 *
 * `/api/control` is unauthenticated. Its whole security model is "you are on
 * this machine or on the tailnet", and its actions include `run`, `schedule`
 * and `purge` — so a leaked credential on a public control API is not "someone
 * can send a reply", it is arbitrary agent execution and content deletion.
 * Putting it on the internet behind a bearer token is therefore the one option
 * this does not take.
 *
 * Instead the direction is inverted. **The container never dials home.** The
 * orchestrator already holds the connection — it posts a run and then polls it
 * — so the control channel rides inside that poll:
 *
 *   container                                orchestrator
 *   ─────────                                ────────────
 *   agent calls `reply` (MCP tool)
 *     └─► POST 127.0.0.1/control   ──┐
 *           { action, payload }      │  queued here as a pending call
 *                                    │
 *                                    │  GET /run/{id}?awaitControl=1  ◄── long poll
 *                                    │    → { status, pending: [...] }
 *                                    │
 *                                    │  authorized and executed against the
 *                                    │  LOCAL control API, per run
 *                                    │
 *                                    └─ POST /run/{id}/control-results
 *     ◄── the container-side call returns
 *
 * Three properties this has and an authenticated public API does not:
 *
 * 1. **The control API stays loopback-only.** No new internet-reachable
 *    surface; the strongest property it has survives untouched.
 * 2. **Authorization is server-side and per-run.** The orchestrator knows the
 *    run's identity, conversation and trust tier, so it refuses anything
 *    outside that scope. With a public API the token *is* the authorization:
 *    anything the token can present, the token can do.
 * 3. **The reply target never leaves the machine.** The container asks "reply
 *    with this text" and the orchestrator supplies the destination, so a cloud
 *    run that cloned a hostile repo cannot be talked into answering someone
 *    new. That matters most on the one lane whose purpose is running other
 *    people's code.
 *
 * Both halves live here because the allowlist is shared knowledge: widening
 * what a capability may do means widening `BROKERED_ACTIONS`, and the two
 * should not be able to drift into different files.
 *
 * See MAT-161 and docs/EXECUTORS.md § Brokered control.
 */

import { randomUUID } from "crypto";
import type { ControlCall, ControlResult } from "./protocol.js";
import {
  CHECK_REQUEST_FIELDS,
  loadOrchestratorCheckConfig,
  validateCheckRequest,
  type OrchestratorCheckConfig,
} from "./orchestrator-check.js";

/**
 * The control actions a cloud run may ask the orchestrator to perform.
 *
 * Deliberately the ones that cannot name their own destination:
 *
 * - `reply` answers the conversation the run is handling, and the destination
 *   is supplied here, not by the caller.
 * - `react` marks that same conversation's newest message with an emoji —
 *   strictly less than `reply` (no content of its own), same injected target.
 * - `email_team` reaches the team roster, which the portal resolves.
 * - `close_session` closes the coding session the run *is*: it posts the
 *   session's closing report and archives its Slack Code channel, and *which*
 *   session is supplied here from the run's own record. The orchestrator's own
 *   `close_session` takes a channel; this one cannot, which is what makes it
 *   grantable to a container — a run can end itself and no one else. See
 *   MAT-182 and `scope.sessionChannel`.
 * - `post_update` posts a short mid-turn update top-level in the Slack Code
 *   channel the run's session *is*, and nowhere else: as with `close_session`,
 *   the channel is supplied here from the run's own record and anything the
 *   container sends for it is dropped. The turn's answer is still its final
 *   text, relayed as before; an update never replaces it.
 * - `request_orchestrator_check` asks the orchestrator to run one of a closed
 *   set of checks a container can't (a headed browser, a deploy to verify), or
 *   to do an approved `ops-task` that needs this machine's credentials or local
 *   state, and deliver the result as a later turn of the session the run
 *   *is*. Like `close_session`, the session is supplied here from the run's
 *   own record; the container names a kind and criteria, never where the
 *   answer goes. The request is validated here against ./orchestrator-check.ts
 *   — unknown kind, repo off an allowlist, non-preview deploy-verify resource,
 *   an ops-task with no reason — before it reaches the control API, which
 *   validates it again.
 *
 * Everything else stays refused at placement (`control-api` in
 * ./types.ts), which is a stronger statement than refusing it here: the
 * capability is never mounted, so the agent is never handed a tool that posts
 * into the void. `purge` and `schedule` from a container are a different risk
 * class — content deletion and arbitrary agent execution — and `introspect`
 * (one run reading another run's transcript) has no use case yet. Adding to
 * this list is a decision about what a container may make the orchestrator do,
 * so make it on purpose.
 */
export const BROKERED_ACTIONS = [
  "reply",
  "react",
  "email_team",
  "close_session",
  "post_update",
  "request_orchestrator_check",
] as const;

export type BrokeredAction = (typeof BROKERED_ACTIONS)[number];

export function isBrokeredAction(action: string): action is BrokeredAction {
  return (BROKERED_ACTIONS as readonly string[]).includes(action);
}

/**
 * The fields each brokered action may carry, by action.
 *
 * An allowlist, not a pass-through. The payload is the one part of a brokered
 * call that comes from inside the container, so anything not named here is
 * dropped rather than forwarded: a field the control API happens to honour but
 * this action has no business setting cannot be smuggled in alongside a
 * legitimate `reply`.
 *
 * `replyTarget` is absent from `reply` and `react` on purpose, and
 * `slackChannel` from `close_session` and `post_update` for the same reason — see
 * `authorizeControlCall`. A `close_session` that could carry a channel would
 * be a container archiving any channel it can name.
 */
const ALLOWED_FIELDS: Record<BrokeredAction, readonly string[]> = {
  reply: ["message", "replyAll", "blocks"],
  react: ["emoji"],
  email_team: ["to", "subject", "message", "html", "threadContext"],
  // `force` closes a persistent ([DO NOT CLOSE]) session, which is otherwise
  // refused (portal/lib/session-close.ts). Safe to forward: the channel is still
  // the run's own, so the most it can archive is the session asking.
  close_session: ["summary", "force"],
  post_update: ["message"],
  request_orchestrator_check: CHECK_REQUEST_FIELDS,
};

/* ------------------------------------------------------------------ *
 * Container side: the queue
 * ------------------------------------------------------------------ */

interface QueuedCall {
  call: ControlCall;
  settle: (result: ControlResult) => void;
}

export interface ControlBroker {
  /**
   * Queue a call and wait for the orchestrator's answer. The promise resolves
   * with whatever the control API said — including its failures, which the
   * calling tool reports to the agent as its own.
   */
  submit(action: string, payload: Record<string, unknown>): Promise<ControlResult>;
  /** Hand the queued calls to the poll that is collecting them. */
  drain(): ControlCall[];
  /** Resolve the calls the orchestrator has answered. */
  settle(results: ControlResult[]): void;
  /**
   * Resolve as soon as there is a call to collect, or after `timeoutMs`. What
   * makes the long poll a long poll: without it a queued `reply` waits for the
   * next tick of a 5-second timer, which a person notices.
   */
  waitForWork(timeoutMs: number): Promise<void>;
  /** How many calls are waiting to be collected. */
  queued(): number;
  /**
   * Fail everything outstanding. Called when the run that would have
   * authorized these calls has ended: nothing will ever collect them, so the
   * tool inside the container should hear that rather than hang until the
   * container sleeps.
   */
  abortAll(reason: string): void;
}

export function createControlBroker(): ControlBroker {
  /** Queued but not yet collected. */
  let waiting: QueuedCall[] = [];
  /** Collected by a poll, awaiting a result. */
  const inFlight = new Map<string, QueuedCall>();
  /** Resolvers for `waitForWork`. */
  let watchers: Array<() => void> = [];

  function wake(): void {
    const toWake = watchers;
    watchers = [];
    for (const w of toWake) w();
  }

  return {
    submit(action, payload) {
      return new Promise<ControlResult>((resolve) => {
        const call: ControlCall = { callId: randomUUID(), action, payload };
        waiting.push({ call, settle: resolve });
        wake();
      });
    },

    drain() {
      const taken = waiting;
      waiting = [];
      for (const entry of taken) inFlight.set(entry.call.callId, entry);
      return taken.map((entry) => entry.call);
    },

    settle(results) {
      for (const result of results) {
        const entry = inFlight.get(result.callId);
        if (!entry) continue;
        inFlight.delete(result.callId);
        entry.settle(result);
      }
    },

    waitForWork(timeoutMs) {
      if (waiting.length > 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          watchers = watchers.filter((w) => w !== onWork);
          resolve();
        }, timeoutMs);
        // Unref'd so a pending long poll never holds the process open.
        timer.unref?.();
        const onWork = () => {
          clearTimeout(timer);
          resolve();
        };
        watchers.push(onWork);
      });
    },

    queued() {
      return waiting.length;
    },

    abortAll(reason) {
      const abandoned = [...waiting, ...inFlight.values()];
      waiting = [];
      inFlight.clear();
      for (const entry of abandoned) {
        entry.settle({
          callId: entry.call.callId,
          status: 503,
          body: { error: reason },
        });
      }
      wake();
    },
  };
}

/* ------------------------------------------------------------------ *
 * Orchestrator side: authorization and execution
 * ------------------------------------------------------------------ */

/** What the orchestrator knows about the run, which the container does not. */
export interface BrokerScope {
  /**
   * The conversation this run is answering, as the orchestrator recorded it.
   * Substituted into every `reply` so the destination is never the container's
   * to choose. Absent on a run with no conversation (scheduled, one-off), and
   * then `reply` is refused rather than guessed at.
   */
  replyTarget?: unknown;
  /**
   * The Slack Code channel of the coding session this run *is*, when it is one
   * — i.e. the session `close_session` may close. Derived on the orchestrator
   * from the run's own record (see ../executor/remote.ts `withheldSessionChannel`),
   * never carried by the container, so the only session a run can close is its
   * own.
   *
   * Absent for every run that is not a code-channel session — a thread-fallback
   * session has no channel to archive, and an ordinary cloud run is not a
   * session at all. `close_session` is then refused rather than guessed at.
   */
  sessionChannel?: string;
  /**
   * The orchestrator-check rules, for `request_orchestrator_check`. Read from
   * `harness/orchestrator-checks.json` when absent; injectable for tests.
   */
  checkConfig?: OrchestratorCheckConfig;
}

/** A call rejected before it reached the control API, and why. */
export function refusal(callId: string, status: number, error: string): ControlResult {
  return { callId, status, body: { error } };
}

/**
 * Turn a call from inside the container into the request the control API will
 * receive, or refuse it.
 *
 * The three things this does are the authorization model:
 *
 * 1. **Allowlists the action.** Anything outside `BROKERED_ACTIONS` is refused
 *    here even though placement should already have prevented the capability
 *    from mounting — the two checks are independent on purpose, because the
 *    cost of the placement check being wrong once is arbitrary control-API
 *    access.
 * 2. **Allowlists the fields.** Only what the action legitimately carries is
 *    forwarded; see `ALLOWED_FIELDS`.
 * 3. **Supplies the destination itself.** A `reply`'s `replyTarget` is taken
 *    from the run's own record and overwrites anything the container sent. The
 *    container is handed a placeholder (`BROKERED_REPLY_TARGET`) so the tool
 *    knows a reply is possible without knowing who to; even if that placeholder
 *    were replaced with a real target by a run that had been talked into it,
 *    this line discards it. `close_session`'s `slackChannel` works the same
 *    way and is never in `ALLOWED_FIELDS`, so the session a run closes is the
 *    one the orchestrator says it is.
 */
export function authorizeControlCall(
  call: ControlCall,
  scope: BrokerScope
): { request: Record<string, unknown> } | { refused: ControlResult } {
  if (!isBrokeredAction(call.action)) {
    return {
      refused: refusal(
        call.callId,
        403,
        `"${call.action}" is not brokered to cloud runs. Brokered actions: ` +
          `${BROKERED_ACTIONS.join(", ")}.`
      ),
    };
  }

  const payload = call.payload ?? {};
  const request: Record<string, unknown> = { action: call.action };
  for (const field of ALLOWED_FIELDS[call.action]) {
    if (payload[field] !== undefined) request[field] = payload[field];
  }

  if (call.action === "reply" || call.action === "react") {
    if (scope.replyTarget === undefined) {
      return {
        refused: refusal(
          call.callId,
          409,
          `This run has no conversation to ${call.action === "react" ? "react to" : "reply to"}, so ` +
            `\`${call.action}\` cannot be brokered. Its final text is delivered instead.`
        ),
      };
    }
    // Never the container's choice. See the doc comment above.
    request.replyTarget = scope.replyTarget;
  }

  if (call.action === "close_session") {
    if (!scope.sessionChannel) {
      return {
        refused: refusal(
          call.callId,
          409,
          "This run is not a coding session with a Slack Code channel, so there is " +
            "nothing for it to close. A session that fell back to a thread has no " +
            "channel to archive; say the work is finished in your final message instead."
        ),
      };
    }
    // The session being closed, supplied here. A channel in the payload was
    // already dropped by `ALLOWED_FIELDS`; this is what decides.
    request.slackChannel = scope.sessionChannel;
    // Posted now, archived once this turn's answer has been delivered into the
    // channel. A session's own last message is relayed after the run ends, so
    // archiving on the spot would send it into a closed channel and lose it.
    // See portal/lib/session-close.ts.
    request.deferArchive = true;
  }

  if (call.action === "post_update") {
    if (!scope.sessionChannel) {
      return {
        refused: refusal(
          call.callId,
          409,
          "This run is not a coding session with a Slack Code channel, so there is " +
            "nowhere to post an update. Put it in your final message instead."
        ),
      };
    }
    // The session's own channel, and only it. A channel in the payload was
    // already dropped by `ALLOWED_FIELDS`; this is what decides.
    request.slackChannel = scope.sessionChannel;
  }

  if (call.action === "request_orchestrator_check") {
    if (!scope.sessionChannel) {
      return {
        refused: refusal(
          call.callId,
          409,
          "This run is not a coding session with a Slack Code channel, so a check's result " +
            "would have nowhere to arrive. Orchestrator checks are for cloud coding sessions."
        ),
      };
    }
    let config: OrchestratorCheckConfig;
    try {
      config = scope.checkConfig ?? loadOrchestratorCheckConfig();
    } catch (err) {
      // Fail closed: the rules are the guardrail.
      return {
        refused: refusal(
          call.callId,
          503,
          `The orchestrator's check rules could not be read, so no check is accepted: ${
            err instanceof Error ? err.message : String(err)
          }`
        ),
      };
    }
    const validated = validateCheckRequest(payload, config);
    if (!validated.ok) {
      return { refused: refusal(call.callId, validated.status, validated.error) };
    }
    // The canonical request replaces whatever was forwarded field by field, and
    // the session the result is delivered to is the orchestrator's to say.
    return {
      request: {
        action: call.action,
        ...validated.request,
        slackChannel: scope.sessionChannel,
      },
    };
  }

  return { request };
}

export interface ControlExecutorConfig {
  /** The local control API endpoint, e.g. `http://localhost:3000/api/control`. */
  controlUrl: string;
  /** Injectable for tests. Defaults to global `fetch`. */
  fetchImpl?: typeof fetch;
}

/**
 * Execute one brokered call against the local control API.
 *
 * Never throws: a control API that is down or answering nonsense becomes a
 * failed `ControlResult`, which the tool inside the container reports to the
 * agent the same way it reports any send failure. A brokered `reply` that
 * cannot be delivered must not take the run down with it — the run's work may
 * still be worth keeping.
 */
export async function executeControlCall(
  call: ControlCall,
  scope: BrokerScope,
  config: ControlExecutorConfig
): Promise<ControlResult> {
  const authorized = authorizeControlCall(call, scope);
  if ("refused" in authorized) {
    console.warn(
      `[ControlBroker] Refused "${call.action}" from the container: ` +
        `${(authorized.refused.body as { error: string }).error}`
    );
    return authorized.refused;
  }

  const fetchImpl = config.fetchImpl ?? fetch;
  try {
    const res = await fetchImpl(config.controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(authorized.request),
    });
    const text = await res.text().catch(() => "");
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = { error: `The control API answered with non-JSON: ${text.slice(0, 200)}` };
    }
    return { callId: call.callId, status: res.status, body };
  } catch (err) {
    return refusal(
      call.callId,
      502,
      `Couldn't reach the control API at ${config.controlUrl}: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}
