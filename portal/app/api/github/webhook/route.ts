/**
 * GitHub Webhook
 *
 * POST: pull-request review events. A review comment on a PR becomes a turn of
 * the coding session whose branch that PR is — see ./../../../../lib/github-handler
 * for how the session is found and why this is delivery rather than triage.
 *
 * A failing CI run becomes a turn the same way — same route, same routing key,
 * see `handleWorkflowRun` — because a session that pushed a red build has the
 * same problem as one with an unread review comment.
 *
 * A merged or closed pull request becomes a turn too (`handlePullRequestClosed`),
 * and so does a merge conflict — which GitHub has no event for, so a push and a
 * pull request's own updates trigger a mergeability check instead
 * (`checkMergeConflicts`).
 *
 * Any pull request event whose body carries a session's marker also records
 * that its branch is the session's (`recordSessionClaim`), first.
 *
 * Register it as an **organization** webhook, which covers every repo in the
 * org including ones added later, with the webhook secret from Settings → GitHub
 * and these events: "Pull request reviews", "Pull request review comments",
 * "Issue comments", "Workflow runs", "Pull requests" and "Pushes". The URL is
 * `<PUBLIC_URL>/api/github/webhook`, and the path has to be in
 * `ALLOWED_PUBLIC_API_PATHS` in portal/middleware.ts or it 404s on
 * the public host while working fine on localhost. See docs/GITHUB-WEBHOOK.md.
 *
 * GitHub gives a delivery 10 seconds before it gives up, and starting an agent
 * turn takes longer than that, so the handler runs in the background and this
 * returns at once — the shape the Linear webhook uses, for the same reason.
 */

import { NextRequest, NextResponse } from "next/server";
import {
  classifyEvent,
  createDeliveryGate,
  repoAllowedAcrossRenames,
  verifySignature,
} from "@/lib/github-webhook";
import {
  checkMergeConflicts,
  handleGitHubReview,
  handlePullRequestClosed,
  handleWorkflowRun,
  recordSessionClaim,
} from "@/lib/github-handler";
import { currentRepoName, pullRequestBranch } from "@/lib/github";
import { GITHUB } from "@/lib/github-settings";
import { readIntegration } from "@/lib/integration-store";

/** Deliveries already accepted. See `createDeliveryGate` for why this exists. */
const firstDelivery = createDeliveryGate();

export async function POST(request: NextRequest) {
  const settings = await readIntegration(GITHUB);
  if (!settings) {
    // Not configured is not the same as forged: say so, so a misconfigured
    // install is diagnosable from GitHub's own delivery log.
    console.warn("[GitHub] No webhook secret in Settings → GitHub; refusing the delivery");
    return NextResponse.json({ error: "Not configured" }, { status: 503 });
  }

  const rawBody = await request.text();
  if (!verifySignature(rawBody, request.headers.get("x-hub-signature-256"), settings.webhookSecret)) {
    console.warn("[GitHub] Invalid webhook signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const event = request.headers.get("x-github-event");
  const repo = (payload as { repository?: { full_name?: string } })?.repository?.full_name;
  if (!(await repoAllowedAcrossRenames(repo, settings.webhookRepos, currentRepoName))) {
    console.warn(`[GitHub] Ignoring delivery from ${repo ?? "an unnamed repo"} (not in the repos in Settings → GitHub)`);
    return NextResponse.json({ status: "ignored" }, { status: 200 });
  }

  const classified = classifyEvent(event, payload, { reviewerBots: settings.reviewerBots });
  if (classified.kind === "ignored") {
    console.log(`[GitHub] Ignoring delivery: ${classified.reason}`);
    return NextResponse.json({ status: "ignored" }, { status: 200 });
  }

  if (!firstDelivery(request.headers.get("x-github-delivery"))) {
    return NextResponse.json({ status: "duplicate" }, { status: 200 });
  }

  // A pull request naming its session in its body is recorded before anything
  // routes on it, so this same delivery — the merge of a PR whose opening was
  // missed, say — already finds its session. See `recordSessionClaim`.
  const claim = "claim" in classified ? classified.claim : undefined;
  const handled = (claim ? recordSessionClaim(claim) : Promise.resolve(false)).then(() => {
    switch (classified.kind) {
      case "ci":
        return handleWorkflowRun(classified.run);
      case "closed":
        return handlePullRequestClosed(classified.pr);
      case "check":
        return checkMergeConflicts(classified.check);
      case "review":
        return handleGitHubReview(classified.review, { lookupBranch: pullRequestBranch });
      case "claim":
        return;
    }
  });
  handled.catch((err) => {
    console.error("[GitHub] Handler error:", err);
  });

  return NextResponse.json({ status: "ok" }, { status: 200 });
}
