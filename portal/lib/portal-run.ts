/**
 * Portal Agent Run
 *
 * The shared execution path for a manual "run now" from the owner console.
 * Extracted from the run route so both the route and the job-run ledger's
 * replay path drive the exact same logic: resolve/create the conversation,
 * ledger the run, launch, persist messages, and record the session id.
 */

import { getLauncher } from "./harness";
import type { ExecutorClass } from "@caddie/harness";
import {
  createConversation,
  getConversation,
  appendMessages,
  updateSessionId,
  updateConversationExecutor,
  updateConversationBranch,
  recordSessionRef,
  type Message,
} from "./db";
import { branchForTurn, branchAfterRun, refAfterRun } from "./session-branch";
import { currentTimePST } from "./helpers";
import {
  portalIdentity,
  toRunIdentity,
  type UserId,
} from "./identity";
import { beginRun, finishFromResult, failOrchestration } from "./job-ledger";
import { sessionKeyForRecord } from "./session-resume";

/** Serializable inputs for a portal run — the replay envelope's `portal` variant. */
export interface PortalRunInput {
  prompt: string;
  profile?: string;
  /** Team owner the run is attributed to. */
  portalOwner: UserId;
  /** Extra persona/template context (currentTime is added if absent). */
  context?: Record<string, string>;
  /** Existing conversation to continue, if any. */
  conversationId?: string;
}

export interface PortalRunResult {
  success: boolean;
  conversationId: string;
  sessionId: string;
  rawText: string;
  output: Record<string, unknown> | null;
  error?: string;
  /** The ledger run id for this execution. */
  runId: string;
}

/**
 * Run the agent from the portal. Ledgers the execution (so a failure is
 * replayable) and returns the launch outcome. Throws only on setup errors
 * (e.g. a missing conversation) — a failed agent run returns success: false.
 */
export async function runPortalAgent(
  input: PortalRunInput,
  opts: { replayOf?: string } = {}
): Promise<PortalRunResult> {
  const resolvedContext: Record<string, string> = {
    currentTime: currentTimePST(),
    ...input.context,
  };

  // Resolve or create the conversation up front so a failure still has a home.
  let conversation;
  let sessionId: string | undefined;
  if (input.conversationId) {
    conversation = await getConversation(input.conversationId);
    if (!conversation) {
      throw new Error(`Conversation ${input.conversationId} not found`);
    }
    sessionId = conversation.session_id ?? undefined;
  } else {
    const title =
      input.prompt.length > 80 ? input.prompt.substring(0, 80) + "..." : input.prompt;
    conversation = await createConversation(title, undefined, input.profile);
  }

  // An existing conversation keeps the profile it was created with, the way an
  // inbound thread does (./messaging). A later turn that didn't restate the
  // profile would otherwise launch the base configuration into a conversation
  // pinned to that profile's executor — and the run would be refused placement,
  // because the base capability set can't run in a container.
  const profile = input.conversationId ? conversation.profile ?? undefined : input.profile;

  const label = `${profile ?? "default"} — ${
    input.prompt.length > 60 ? input.prompt.substring(0, 60) + "..." : input.prompt
  }`;

  const runId = await beginRun(
    { source: "portal", input },
    {
      profile,
      label,
      replayOf: opts.replayOf,
    }
  );

  try {
    const launcher = getLauncher();
    const result = await launcher.launch({
      // Pinned to wherever this conversation's first run was placed: the
      // session transcript `--resume` needs is on that machine, and a profile
      // whose executor changed must not strand a live conversation.
      executor: (conversation.executor as ExecutorClass | null) ?? undefined,
      // One container lane per conversation: its turns land on the same
      // instance, with the clone and the branch they left there. Ignored on
      // the persistent executor.
      lane: conversation.id,
      // Where this session's work is, from the conversation rather than from
      // the agent's recollection of it. The container's disk may be gone; this
      // is what a resumed turn recovers from. See MAT-164.
      branch: branchForTurn(conversation),
      profile,
      identity: toRunIdentity(portalIdentity(input.portalOwner)),
      prompt: input.prompt,
      sessionId,
      context: resolvedContext,
    });

    const now = new Date().toISOString();
    const newMessages: Message[] = [
      {
        role: "user",
        content: input.prompt,
        timestamp: now,
        sender: { kind: "authenticated", userId: input.portalOwner },
      },
    ];
    if (result.rawText) {
      newMessages.push({
        role: "assistant",
        content: result.rawText,
        timestamp: new Date().toISOString(),
      });
    }
    await appendMessages(conversation.id, newMessages);

    if (result.sessionId) {
      // With the key it ran under, the same as an inbound turn records — a
      // session id stored without one is not resumable by the inbound path,
      // which cannot prove whose conversation it was. A console run is always
      // the team owner (the network boundary gates the portal) and always
      // relays its final text rather than waiting on `reply()`, so its key is
      // the one an `auto`-delivery team message on this conversation computes.
      // See ./session-resume and ./live-sessions § SessionKey.
      await updateSessionId(
        conversation.id,
        result.sessionId,
        sessionKeyForRecord(
          {
            trustTier: "team",
            profile,
            deliveryMode: "auto",
            executor: (conversation.executor as ExecutorClass | null) ?? undefined,
          },
          result
        )
      );
    }
    // Record where it actually ran, not where it was meant to: a no-op after
    // the first run, and the thing later turns are pinned to.
    if (result.executor) {
      await updateConversationExecutor(conversation.id, result.executor);
    }
    // And the branch the run's work ended on, observed from its work tree, so
    // the next turn is handed it instead of remembering it. See
    // ./session-branch for why silence doesn't erase the record.
    const nextBranch = branchAfterRun(conversation, result);
    if (nextBranch) {
      await updateConversationBranch(conversation.id, nextBranch);
    }
    // And the pair GitHub events route on — see refAfterRun for which
    // branches never count. Not fatal: the turn is done and answered.
    const ref = refAfterRun(conversation, result);
    if (ref) {
      await recordSessionRef(conversation.id, ref.repo, ref.branch, "run").catch((err) =>
        console.warn(`[Session] Could not record ${ref.repo}@${ref.branch}:`, err)
      );
    }

    await finishFromResult(runId, result);

    return {
      success: result.success,
      conversationId: conversation.id,
      sessionId: result.sessionId,
      rawText: result.rawText,
      output: result.output,
      error: result.error,
      runId,
    };
  } catch (err) {
    const error = err instanceof Error ? err.message : "Unknown error";
    await failOrchestration(runId, error);
    throw err;
  }
}
