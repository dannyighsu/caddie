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
 * Register it as an **organization** webhook, which covers every repo in the
 * org including ones added later, with the webhook secret from Settings → GitHub
 * and these events: "Pull request reviews", "Pull request review comments",
 * "Issue comments" and "Workflow runs". The URL is
 * `<PUBLIC_URL>/api/github/webhook`, and the path has to be in
 * `ALLOWED_PUBLIC_API_PATHS` in portal/middleware.ts or it 404s on
 * the public host while working fine on localhost. See docs/GITHUB-WEBHOOK.md.
 *
 * GitHub gives a delivery 10 seconds before it gives up, and starting an agent
 * turn takes longer than that, so the handler runs in the background and this
 * returns at once — the shape the Linear webhook uses, for the same reason.
 */

import { NextRequest, NextResponse } from "next/server";
import { classifyEvent, createDeliveryGate, repoAllowed, verifySignature } from "@/lib/github-webhook";
import { handleGitHubReview, handleWorkflowRun } from "@/lib/github-handler";
import { pullRequestBranch } from "@/lib/github";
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
  if (!repoAllowed(repo, settings.webhookRepos)) {
    console.warn(`[GitHub] Ignoring delivery from ${repo ?? "an unnamed repo"} (not in the repos in Settings → GitHub)`);
    return NextResponse.json({ status: "ignored" }, { status: 200 });
  }

  const classified = classifyEvent(event, payload);
  if (classified.kind === "ignored") {
    console.log(`[GitHub] Ignoring delivery: ${classified.reason}`);
    return NextResponse.json({ status: "ignored" }, { status: 200 });
  }

  if (!firstDelivery(request.headers.get("x-github-delivery"))) {
    return NextResponse.json({ status: "duplicate" }, { status: 200 });
  }

  const handled =
    classified.kind === "ci"
      ? handleWorkflowRun(classified.run)
      : handleGitHubReview(classified.review, { lookupBranch: pullRequestBranch });
  handled.catch((err) => {
    console.error("[GitHub] Handler error:", err);
  });

  return NextResponse.json({ status: "ok" }, { status: 200 });
}
