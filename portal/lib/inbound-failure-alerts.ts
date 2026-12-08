/**
 * Inbound Failure Alerts
 *
 * A failed inbound run used to write a ledger row and nothing else. If the
 * failure happened *before* there was anything to say — the dispatcher refused
 * the run, the lane was busy, the container never answered — then the row was
 * the only trace, and the conversation it belonged to simply went quiet. From
 * the outside that is indistinguishable from the agent having nothing to add.
 *
 * This is the same failure mode `job-failure-alerts` was written for, one layer
 * over: "a 5-minute poller failed on every tick for five days and looked, from
 * the outside, exactly like a poller finding nothing." On 2026-12-08 the
 * inbound version of it ate four of one evening's Slack messages, including one
 * carrying a behaviour request that was therefore never acted on (MAT-177).
 *
 * So it follows that module's discipline rather than inventing a second one,
 * and shares its decision layer (`./failure-streak`) rather than copying it:
 *
 *   1. **Alert on the first failure**, re-alert at most once per quiet period
 *      while the *same* error repeats, and alert immediately when the error
 *      changes — a different failure is news. Per conversation, because that is
 *      the unit a person experiences as "it stopped answering me".
 *   2. **Delivery that doesn't depend on one channel.** The default
 *      notification channel first, the team owner's email if that can't take
 *      it. A streak is only marked notified when some path actually accepted
 *      it, so a Slack outage means the next failure tries again instead of
 *      going quiet.
 *   3. **Best effort, always.** Every entry point swallows its own errors: an
 *      alerting failure must never mask the run failure it was describing, and
 *      must never be the reason an inbound message throws.
 *
 * What this is *not* for: a run that failed and said so. If the agent's error
 * reached the conversation, the person already knows, and a copy in the default
 * channel is noise. The caller decides that — see `delivered` in
 * ./messaging — and only calls this when nothing reached anyone.
 */

import { getFailureStreak, setFailureStreak, clearFailureStreak } from "./redis";
import { sendNotification, DEFAULT_NOTIFICATION_CHANNEL } from "./notification-channels";
import { emailOwner } from "./owner-alert";
import { agentName } from "./agent-name";
import {
  recordFailure,
  markNotified,
  formatFailureAlert,
  formatRecoveryAlert,
  formatFallbackEmail,
  MAX_ERROR_CHARS,
} from "./failure-streak";

/** The noun the shared formatters print for this half. */
const KIND = "Inbound run";

/** The streak store's namespace for a conversation. See `failureStreakKey`. */
function scopeOf(externalId: string): string {
  return `inbound:${externalId}`;
}

export interface InboundFailure {
  /** The conversation key, e.g. `slack:C123:1700000000.1`. The streak's unit. */
  externalId: string;
  /** What to call it in the alert: the channel name, the thread, the trace. */
  label: string;
  /** The run's error, verbatim. */
  error: string;
}

/**
 * Deliver one alert: the default notification channel first, the owner's email
 * if that fails. Returns true if either path took it.
 */
async function deliver(
  label: string,
  message: string,
  subject: string
): Promise<boolean> {
  try {
    await sendNotification(DEFAULT_NOTIFICATION_CHANNEL, { message, subject });
    return true;
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(
      `[InboundAlerts] ${DEFAULT_NOTIFICATION_CHANNEL} could not take the alert ` +
        `for ${label}: ${detail} — falling back to the owner's email.`
    );
    return await emailOwner(
      `⚠️ ${agentName()}: ${subject}`,
      formatFallbackEmail({
        kind: KIND,
        label,
        message,
        channel: DEFAULT_NOTIFICATION_CHANNEL,
        channelError: detail,
        remedy: "Set the default notification channel in the portal's settings",
      })
    );
  }
}

/**
 * Record an inbound run that failed without delivering anything, and alert if
 * the throttle allows it. Best-effort: never throws.
 */
export async function notifyInboundFailure(failure: InboundFailure): Promise<void> {
  const { externalId, label, error } = failure;
  const scope = scopeOf(externalId);
  try {
    const prev = await getFailureStreak(scope);
    const decision = recordFailure(prev, error, Date.now());

    if (!decision.notify) {
      await setFailureStreak(scope, decision.streak);
      console.log(
        `[InboundAlerts] ${externalId} failed again (#${decision.streak.count}, ` +
          `same error) — alert suppressed until the quiet period elapses.`
      );
      return;
    }

    const message = `${formatFailureAlert(KIND, label, decision)}\nNothing was delivered to the conversation.`;
    const delivered = await deliver(label, message, `Inbound run failed: ${label}`);
    await setFailureStreak(
      scope,
      delivered ? markNotified(decision.streak) : decision.streak
    );
    if (!delivered) {
      console.error(
        `[InboundAlerts] No path accepted the failure alert for ${externalId}; ` +
          `will retry on the next failure.`
      );
    }
  } catch (err) {
    // Includes a Redis outage: losing the throttle state must not lose the
    // alert, so fall back to an unthrottled push on the default channel.
    console.error(`[InboundAlerts] Alerting path failed for ${externalId}:`, err);
    await deliver(
      label,
      `:warning: *${KIND} failed:* ${label}\n\`\`\`${error.substring(0, MAX_ERROR_CHARS)}\`\`\`` +
        `\nNothing was delivered to the conversation.`,
      `Inbound run failed: ${label}`
    ).catch(() => {});
  }
}

/**
 * Record an inbound run that delivered: clears any carried streak and, if
 * alerts went out about it, says the conversation is answering again.
 * Best-effort: never throws.
 */
export async function noteInboundDelivery(
  externalId: string,
  label: string
): Promise<void> {
  const scope = scopeOf(externalId);
  try {
    const prev = await getFailureStreak(scope);
    if (!prev) return;
    await clearFailureStreak(scope);
    // A streak nobody was told about needs no all-clear.
    if (prev.notifiedCount === 0) return;
    await deliver(
      label,
      formatRecoveryAlert(KIND, label, prev),
      `Inbound run recovered: ${label}`
    );
  } catch (err) {
    console.error(`[InboundAlerts] Could not clear failure streak for ${externalId}:`, err);
  }
}
