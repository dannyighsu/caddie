/**
 * Archiving a session's channel *after* its last word reaches it.
 *
 * A coding session closes itself (MAT-182): the agent calls `close_session`
 * mid-turn, which posts the closing report into the session's own Slack Code
 * channel. The archive cannot happen there and then, and the reason is the
 * ordering of a cloud turn:
 *
 *   agent calls close_session   ─┐  mid-turn
 *   agent writes its final text  │
 *   the run ends                 │
 *   the portal relays that text ─┘  into the session's channel
 *
 * The turn's own answer is delivered by this process once the run has finished
 * (./slack-handler for a message, ./github-handler for a review or a CI
 * failure), so a channel archived during the turn is a channel the session's
 * last message cannot be posted into — Slack refuses `chat.postMessage` on an
 * archived conversation. The agent would have closed its session and lost the
 * report of the turn that closed it.
 *
 * So the brokered close posts the report, registers the archive here, and the
 * delivery sites flush it once the answer is in. Two consequences worth
 * knowing:
 *
 *  - **In-process and deliberately not durable.** A portal restart between the
 *    report and the archive leaves the channel open with its closing report in
 *    it — visibly finished, and still listed by `list_sessions` for the
 *    orchestrator's own `close_session` to finish off. That is the failure
 *    worth having: the opposite one archives a channel whose session is still
 *    talking.
 *  - **The orchestrator's `close_session` does not come through here.** It is
 *    the override for a session that died without closing itself, nothing is
 *    waiting to be delivered, and it archives immediately as it always has.
 */

/**
 * Slack, reached by dynamic import for the reason ./github-handler gives: this
 * module's rule — *when* a channel is archived — is worth testing without
 * standing up a Slack client. Injectable for the same reason.
 */
const realArchive = async (channel: string, summaryTs?: string) =>
  (await import("./slack.ts")).archiveCodeChannel(channel, summaryTs);

/** Channels whose archive is waiting for this turn's answer to be delivered. */
const pending = new Map<string, { summaryTs?: string }>();

/**
 * Archive `channel` as soon as something delivers into it. Called by the
 * control API when a session closes itself.
 */
export function deferArchive(channel: string, summaryTs?: string): void {
  pending.set(channel, { summaryTs });
  console.log(`[SessionClose] ${channel} archives once this turn's answer is delivered`);
}

/** Whether this channel is waiting to be archived. */
export function archivePendingFor(channel: string): boolean {
  return pending.has(channel);
}

/**
 * Archive the channel if its session asked to be closed, now that its answer
 * has been delivered. A no-op for every other channel, which is every channel
 * almost every time — so the delivery sites can call it unconditionally.
 *
 * Never throws: the turn is over and its answer is already out. A Slack refusal
 * leaves the channel open with the closing report in it, which `list_sessions`
 * surfaces, rather than taking down the handler that delivered.
 */
export async function flushArchive(
  channel: string,
  archive: (channel: string, summaryTs?: string) => Promise<{ ok: boolean; code?: string }> = realArchive
): Promise<boolean> {
  const entry = pending.get(channel);
  if (!entry) return false;
  // Taken off the register before the call, so a Slack failure is one failure
  // rather than a channel that tries again on every later delivery.
  pending.delete(channel);
  try {
    const archived = await archive(channel, entry.summaryTs);
    if (!archived.ok) {
      console.error(
        `[SessionClose] Slack refused the archive of ${channel} with ` +
          `\`${archived.code ?? "no code"}\`; it stays open with its closing report`
      );
      return false;
    }
    console.log(`[SessionClose] Archived code channel ${channel} after its closing turn`);
    return true;
  } catch (err) {
    console.error(`[SessionClose] Could not archive ${channel} after its closing turn:`, err);
    return false;
  }
}

/** For tests. */
export function clearPendingArchives(): void {
  pending.clear();
}
