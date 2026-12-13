#!/usr/bin/env node

/**
 * Close Session MCP Server
 *
 * One minimal-privilege tool for a coding session to close ITSELF: post its
 * closing report into its own Slack Code channel and have that channel
 * archived.
 *
 * It exists because whether a task is finished is known inside the session and
 * nowhere else — the agent is the one that pushed the branch, opened the pull
 * request and read the checks. The orchestrator's own `close_session` (on
 * `egress`) was guessing from the outside, so sessions either lingered open or
 * were archived while their work was still live. See MAT-182.
 *
 * **The session is not the agent's to name.** There is no channel argument:
 * the tool sends the report and the orchestrator supplies which session from
 * the run's own record (`BrokerScope.sessionChannel`, injected in
 * harness/src/executor/control-broker.ts). So this cannot close somebody
 * else's session, which is the whole reason it can be granted to a container
 * running a repository nobody has read — the same argument that makes `reply`
 * safe at every tier.
 *
 * ## Closing with a pull request still open
 *
 * Allowed, and disclosed rather than refused. A session's work legitimately
 * ends at "opened for review": review happens later, on someone else's clock,
 * and holding a channel open for it would mean the sidebar fills with sessions
 * waiting on humans. But archiving has a real consequence the agent must not
 * leave implied — a review that arrives afterwards becomes a turn whose answer
 * has nowhere to go (portal/lib/github-handler.ts relays it into this very
 * channel), and this app cannot unarchive one. So `prState` is required, and
 * an open pull request puts that consequence in the report itself instead of
 * trusting the agent to remember to write it.
 *
 * Env:
 *   PORTAL_URL          — Base URL for the portal control API (default: http://localhost:3000)
 *   CADDIE_CONTROL_URL  — Full control endpoint, overriding the above. Set by the
 *                         ephemeral runner to the in-container broker, which is
 *                         what injects the session being closed.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { composeReport, validate } from "./close-session-report.mjs";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
/**
 * Where this tool posts: the container's loopback broker on a cloud run, which
 * queues the call for the orchestrator's poll to authorize and execute. The
 * control API itself is not reachable from a container and stays that way. See
 * harness/src/executor/control-broker.ts.
 */
const CONTROL_URL = process.env.CADDIE_CONTROL_URL || `${PORTAL_URL}/api/control`;

const server = new Server(
  { name: "close-session", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const tools = [
  {
    name: "close_session",
    description:
      "Close THIS coding session: post your closing report into the session's own Slack Code channel, which is then archived. " +
      "You do not choose which session — it is always the one you are running as, supplied by the harness, so this can only ever close your own. " +
      "Call it when the work you were asked for is delivered and there is nothing left for this session to do: the branch is pushed, the pull request is open or merged, and you have said so. " +
      "DO NOT call it to tidy up work you might come back to this afternoon, or while anything is still running — archiving is the end of this channel as far as this app is concerned (it cannot be reopened), and work that genuinely resumes on the ticket later opens that ticket's NEXT channel as a new session with its own branch. " +
      "It is the LAST thing you do in a turn. The closing report is the session's final word in the channel, so put in it everything the person needs — what was delivered, where it is, what you verified, anything left over. The report is posted immediately; this turn's answer is delivered right under it, and then the channel is archived — so make that answer ONE line pointing at the report (\"Closed — report above\"), not a second copy of it. " +
      "On ticketed work whose PR has merged, settle the ticket FIRST: if your TICKET STATE section says it can close and nothing needs a human decision, move it to the team's completed state (Done), confirm the move, and say so in the report; if anything is open, or the move failed, don't call this — ask in the turn's answer instead and wait for the reply. " +
      "A pull request that is still open is fine, and `prState` is how you say so: the report then carries a line saying it is unmerged and that review feedback will no longer reach the channel. Don't call `prState: \"merged\"` for a PR you have not seen merged. " +
      "PERSISTENT SESSIONS: a session whose title starts `[PERSISTENT]` (which `persistent: true` at open puts there) is a standing session for recurring work, and this tool REFUSES to close it — a merged PR ends that task, not the session, which stays open for its next one. Pass `force: true` only when a person in this conversation has explicitly asked for this session to be closed; never because a PR merged or the work looks finished.",
    inputSchema: {
      type: "object",
      properties: {
        summary: {
          type: "string",
          description:
            "The closing report, posted in the session's channel before it is archived and shared back on the message that asked for the session. " +
            "A few lines in plain prose: what was delivered, where it is (branch, PR), what you ran and what it said, and anything the person still has to decide.",
        },
        prState: {
          type: "string",
          enum: ["merged", "open", "none"],
          description:
            "The state of this session's pull request, as you last saw it: \"merged\" (delivered and merged), \"open\" (up for review, not merged) or \"none\" (this session produced no pull request). " +
            "Required — a closing report that doesn't say where the work stands is the thing this tool exists to prevent.",
        },
        pr: {
          type: "string",
          description:
            "The pull request, as a URL (preferred) or `owner/repo#123`. Required unless `prState` is \"none\". It is linked in the closing report.",
        },
        force: {
          type: "boolean",
          description:
            "Close a PERSISTENT session (title starts `[PERSISTENT]`) anyway. Without it a persistent session is refused and nothing is posted. Only when a person has explicitly asked for this session to be closed. Has no effect on an ordinary session.",
        },
      },
      required: ["summary", "prState"],
    },
  },
];

async function handleCloseSession(args) {
  const refusal = validate(args);
  if (refusal) {
    return { content: [{ type: "text", text: refusal }], isError: true };
  }

  const summary = composeReport(args);

  // No channel: the session being closed is the orchestrator's to supply from
  // this run's own record. Anything named here would be dropped by the broker
  // anyway (`ALLOWED_FIELDS`), so it isn't sent.
  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "close_session", summary, ...(args.force === true && { force: true }) }),
  });

  const result = await res.json().catch(() => ({ error: "the control API answered with non-JSON" }));

  if (!result.success) {
    return {
      content: [
        {
          type: "text",
          text:
            `The session was not closed: ${result.error ?? "unknown error"}` +
            (result.persistent
              ? " This is a persistent session: end the turn normally and say it stays open for its next task."
              : "") +
            (result.summaryPosted
              ? " The closing report was posted, so the channel is still open with it in — say so rather than posting it again."
              : ""),
        },
      ],
      isError: true,
    };
  }

  return {
    content: [
      {
        type: "text",
        text: result.archiveDeferred
          ? "Closing report posted in this session's channel. The channel is archived as soon as " +
            "this turn's answer has been delivered into it, so this is the last thing to do here — " +
            "don't start new work in this session. Your answer lands right under the report, so make it " +
            "one line pointing at it (\"Closed — report above\"), not the report again."
          : "This session's closing report was posted and its channel archived.",
      },
    ],
  };
}

const handlers = { close_session: handleCloseSession };

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const handler = handlers[name];
  if (!handler) {
    return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
  }
  try {
    return await handler(args ?? {});
  } catch (err) {
    return { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
