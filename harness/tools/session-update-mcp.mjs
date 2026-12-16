#!/usr/bin/env node

/**
 * Session Update MCP Server
 *
 * One tool, `post_update`, for a coding session to say something in its own
 * Slack Code channel *during* a turn — because a turn's answer is its final
 * text, relayed when the run ends, and a forty-minute turn is otherwise silent
 * for forty minutes even when the session is blocked or has just done
 * something the person would want to know now.
 *
 * **The channel is not the agent's to name.** There is no channel argument.
 * On a cloud run this posts to the container's loopback broker and the
 * orchestrator substitutes the session's channel from the run's own record
 * (`BrokerScope.sessionChannel` in harness/src/executor/control-broker.ts). On
 * a local run the launcher injects the same record as `CADDIE_SESSION_CHANNEL`,
 * the way `reply` gets `CADDIE_REPLY_TARGET`. Either way the portal refuses any
 * channel that isn't a code-channel session with a turn running
 * (portal/lib/session-updates.ts).
 *
 * The tool is only listed for a run that is a code-channel session — i.e. when
 * `CADDIE_SESSION_CHANNEL` is set, to the channel locally or to the
 * `brokered` placeholder in a container. Every other run sees no tools here.
 *
 * Env:
 *   PORTAL_URL              — Base URL for the portal control API (default: http://localhost:3000)
 *   CADDIE_CONTROL_URL      — Full control endpoint, overriding the above. Set by the
 *                             ephemeral runner to the in-container broker.
 *   CADDIE_SESSION_CHANNEL  — The session's channel (local) or `brokered` (container).
 *                             Injected by the harness; unset outside a code-channel session.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
const CONTROL_URL = process.env.CADDIE_CONTROL_URL || `${PORTAL_URL}/api/control`;
/** Matches `BROKERED_SESSION_CHANNEL` in harness/src/executor/protocol.ts. */
const BROKERED = "brokered";
const SESSION_CHANNEL = process.env.CADDIE_SESSION_CHANNEL || "";

const server = new Server(
  { name: "session-update", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const POST_UPDATE_TOOL = {
  name: "post_update",
  description:
    "Post a short update into THIS session's own Slack Code channel while the turn is still running. " +
    "You do not choose where it goes — it is always your session's channel, top-level, supplied by the harness. " +
    "Your final message is still the turn's answer and is delivered exactly as before; an update never replaces it, so don't repeat it there word for word and don't save the answer for an update. " +
    "USE IT RARELY — most turns should post none. It is for something the person would want to know before the turn ends: " +
    "you are blocked on something only they can unblock; you found something unexpected that changes the task; you took a decision on their behalf they may want to reverse; you opened the pull request (give its URL); " +
    "the code is written and you are about to start something that will take more than a couple of minutes — the test suite, a typecheck or build, e2e, the pull request's checks, a review subagent — foreground or background, pushed or not. " +
    "Post that last one once, before you start, saying what you changed, the branch (push first if cheap) or PR URL, and what you are waiting on with a rough time; don't hold it until the checks pass, and skip it if the remaining wait is short. " +
    "It is NOT a progress log or running commentary: never 'starting X', 'still working', a line per test run or fix, or a restatement of your plan. " +
    "At most 5 per turn; past that it is refused. One or two plain sentences, at most 2000 characters.",
  inputSchema: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description:
          "The update, in a sentence or two of plain prose — what happened and, if you need something, exactly what. " +
          "Link a pull request by its full URL.",
      },
    },
    required: ["text"],
  },
};

async function handlePostUpdate(args) {
  const text = typeof args.text === "string" ? args.text.trim() : "";
  if (!text) {
    return { content: [{ type: "text", text: "`text` is required." }], isError: true };
  }

  // Locally the channel is the injected record; in a container it is withheld
  // and the broker supplies it, so nothing is sent.
  const body = { action: "post_update", message: text };
  if (SESSION_CHANNEL && SESSION_CHANNEL !== BROKERED) body.slackChannel = SESSION_CHANNEL;

  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const result = await res.json().catch(() => ({ error: "the control API answered with non-JSON" }));

  if (!result.success) {
    return {
      content: [{ type: "text", text: `The update was not posted: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }
  const remaining = typeof result.remaining === "number" ? ` (${result.remaining} left this turn)` : "";
  return {
    content: [
      {
        type: "text",
        text:
          `Posted in your session's channel${remaining}. ` +
          "Carry on; your final message is still the turn's answer.",
      },
    ],
  };
}

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: SESSION_CHANNEL ? [POST_UPDATE_TOOL] : [],
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name !== "post_update" || !SESSION_CHANNEL) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    return await handlePostUpdate(args ?? {});
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
