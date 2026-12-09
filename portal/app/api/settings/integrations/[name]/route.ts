/**
 * Integration Settings API
 *
 * GET, POST and DELETE for one integration in lib/integrations (github,
 * langfuse, slack). GET reports whether each secret is set but never returns
 * one; POST merges, so a blank secret keeps the stored one. See
 * lib/integration-settings.ts.
 */

import { NextRequest, NextResponse } from "next/server";
import { getSetting, setSetting, deleteSetting } from "@/lib/db";
import { INTEGRATIONS } from "@/lib/integrations";
import { applyUpdate, viewOf, type Stored } from "@/lib/integration-settings";

type Params = { params: Promise<{ name: string }> };

/** Slack's socket is opened with the tokens, so it has to reconnect on a change. */
async function afterChange(name: string): Promise<void> {
  if (name !== "slack") return;
  const { reloadSocketMode } = await import("@/lib/slack");
  await reloadSocketMode();
}

export async function GET(_request: NextRequest, { params }: Params) {
  const spec = INTEGRATIONS[(await params).name];
  if (!spec) return NextResponse.json({ error: "Unknown integration" }, { status: 404 });
  return NextResponse.json(viewOf(spec, await getSetting<Stored>(spec.key)));
}

export async function POST(request: NextRequest, { params }: Params) {
  const { name } = await params;
  const spec = INTEGRATIONS[name];
  if (!spec) return NextResponse.json({ error: "Unknown integration" }, { status: 404 });
  const body = await request.json().catch(() => ({}));
  const result = applyUpdate(spec, await getSetting<Stored>(spec.key), body);
  if ("error" in result) return NextResponse.json({ error: result.error }, { status: 400 });
  await setSetting(spec.key, result.settings);
  await afterChange(name);
  return NextResponse.json(viewOf(spec, result.settings));
}

export async function DELETE(_request: NextRequest, { params }: Params) {
  const { name } = await params;
  const spec = INTEGRATIONS[name];
  if (!spec) return NextResponse.json({ error: "Unknown integration" }, { status: 404 });
  const deleted = await deleteSetting(spec.key);
  await afterChange(name);
  return NextResponse.json({ success: true, deleted });
}
