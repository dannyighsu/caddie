import { runPortalAgent } from "@/lib/portal-run";
import { NextRequest, NextResponse } from "next/server";
import { parsePortalOwner } from "@/lib/identity";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => ({}));
  const { prompt, conversationId, context, profile } = body as {
    prompt?: string;
    conversationId?: string;
    context?: Record<string, string>;
    /**
     * Which profile a *new* conversation runs — and so, through the profile,
     * which executor it is pinned to for the rest of its life. Ignored when
     * continuing an existing conversation, which keeps the profile it was
     * created with. The console UI doesn't offer a picker yet; this is how an
     * owner starts a conversation on a non-default profile (e.g. `cloud`,
     * which places it on the ephemeral executor).
     */
    profile?: string;
  };

  if (!prompt) {
    return NextResponse.json({ error: "prompt is required" }, { status: 400 });
  }

  // The agent page is the owner console (network-gated), so runs execute as
  // the selected team owner.
  const portalOwner = parsePortalOwner(request.cookies.get("portal_owner")?.value);

  try {
    const result = await runPortalAgent({
      prompt,
      portalOwner,
      context,
      conversationId,
      profile,
    });

    return NextResponse.json({
      success: result.success,
      conversationId: result.conversationId,
      sessionId: result.sessionId,
      rawText: result.rawText,
      output: result.output,
      error: result.error,
    });
  } catch (err) {
    const error = err instanceof Error ? err.message : "Unknown error";
    return NextResponse.json({ success: false, error }, { status: 500 });
  }
}
