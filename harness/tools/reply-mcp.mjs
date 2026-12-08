#!/usr/bin/env node

/**
 * Reply MCP Server
 *
 * A single, minimal-privilege tool for responding to the person the agent is
 * currently talking to — in the SAME conversation they contacted it on. The
 * destination is NOT chosen by the agent: the harness injects it via
 * CADDIE_REPLY_TARGET, so a reply can only ever land in the current thread.
 * That makes it safe to grant at every trust tier (including guest): it can't
 * reach anyone new, only answer whoever wrote in — exactly what auto-delivery
 * did before, but as an explicit, skippable action.
 *
 * Contrast with `send_email` (a separate, team-only capability), which
 * starts arbitrary new mail and therefore stays gated to authenticated senders.
 *
 * Delivery is proxied through the Caddie control API (`reply` action) so the
 * send is recorded on the local conversation — keeping replayed history a
 * faithful copy of the real, user-visible thread.
 *
 * Env:
 *   PORTAL_URL          — Base URL for the portal control API (default: http://localhost:3000)
 *   CADDIE_CONTROL_URL  — Full control endpoint, overriding the above. Set by the
 *                         ephemeral runner to the in-container broker.
 *   CADDIE_REPLY_TARGET — JSON reply target injected by the harness for this run
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
/**
 * Where this tool posts. The portal's control API on the orchestrator; the
 * container's loopback broker on a cloud run, which queues the call for the
 * orchestrator's own poll to collect and execute — the control API is not
 * reachable from a container and deliberately stays that way. Either way the
 * answer is the control API's own, so there is nothing here to branch on. See
 * harness/src/executor/control-broker.ts.
 */
const CONTROL_URL =
  process.env.CADDIE_CONTROL_URL || `${PORTAL_URL}/api/control`;

const server = new Server(
  { name: "reply", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const tools = [
  {
    name: "reply",
    description:
      "Reply to the person you are currently talking to, in the SAME thread they contacted you on. " +
      "This is how you respond to a message you received — it delivers in-thread, correctly threaded. " +
      "You do not choose the destination: it is always the current conversation. " +
      "Your final text output is used only for logging/tracing, so if you mean to respond, this tool is the only way it reaches them. " +
      "Not every message needs a response. If none is warranted (e.g. a group thread where you weren't really addressed — check the email envelope in your run context), simply end the run without calling this tool. " +
      "Calling it with a blank `message` does nothing — nothing is sent — so it is not a way to signal silence. " +
      "You may call it more than once to send multiple messages. " +
      "On Slack only, pass `blocks` for a rich layout (header, fields, a divider, context lines) or to send an interactive form, which lands in the conversation you're answering rather than beside it. " +
      "`message` is still required and becomes the notification fallback text Slack shows in push notifications and anywhere blocks can't render, so write it as a readable plain-text version of the same content. " +
      "For a form: `input` blocks for the fields, then an `actions` block with a submit button. Inputs in `input` blocks send nothing until the button is clicked, while anything interactive in an `actions` block submits the moment it's used, so a select there is only for a single-question form. " +
      "Give blocks and elements stable block_id and action_id values. A submit closes the form, so it takes one answer, and the answer comes back to you later as a new turn of this same conversation, starting \"[Slack form response]\", from whoever clicked. Link buttons aren't responses.",
    inputSchema: {
      type: "object",
      properties: {
        message: {
          type: "string",
          description: "The message body to send into the current thread.",
        },
        replyAll: {
          type: "boolean",
          description:
            "Email threads only: whether to reply to everyone already on the thread (original To + Cc) rather than just the sender. " +
            "Defaults to true, so a group thread stays a group thread. This never reaches anyone new — only people already copied on the thread. " +
            "Set false to answer only the person who wrote in (e.g. a deliberately private reply). Ignored on non-email channels.",
        },
        blocks: {
          type: "array",
          items: { type: "object" },
          description:
            "Slack threads only: Block Kit blocks for a rich layout or an interactive form, e.g. [{\"type\":\"header\",\"text\":{\"type\":\"plain_text\",\"text\":\"Usage\"}}]. Max 50; each entry needs a \"type\". A JSON string of the array is also accepted. Omit for a plain reply. Ignored on non-Slack channels.",
        },
      },
      required: ["message"],
    },
  },
  {
    name: "react",
    description:
      "Put an emoji reaction on the message you are currently handling — a silent acknowledgement, in place of a reply. " +
      "Like `reply`, you do not choose what it lands on: the harness supplies the message, so it can only ever mark what was said to you. " +
      "Use it when the person needs to know you have seen their message and acted, but a message of your own would add nothing they can't already see — " +
      "most of all when the substance is somewhere they are already looking, e.g. you opened a coding session and its own channel or thread carries the work. " +
      "A reaction is not a reply: if you have information of your own to give — something that happened, a decision, a question, anything not visible where you sent the work — call `reply` as well, or instead. " +
      "Slack only (it is what Slack reactions are); on any other channel this fails and you should reply with words. " +
      "`emoji` is a Slack emoji name without colons, e.g. \"eyes\", \"white_check_mark\", \"rocket\". Reacting twice with the same emoji is not an error.",
    inputSchema: {
      type: "object",
      properties: {
        emoji: {
          type: "string",
          description:
            "Slack emoji name, without colons — \"white_check_mark\", \"eyes\", \"rocket\". Must be an emoji that exists in the workspace.",
        },
      },
      required: ["emoji"],
    },
  },
];

/**
 * Read the harness-injected destination. Shared by both tools: neither lets the
 * agent name the conversation it acts on.
 */
function replyTarget() {
  const raw = process.env.CADDIE_REPLY_TARGET;
  if (!raw) return { error: "missing" };
  try {
    return { target: JSON.parse(raw) };
  } catch {
    return { error: "malformed" };
  }
}

async function handleReply(args) {
  const { message, replyAll, blocks } = args;

  if (!message) {
    return {
      content: [{ type: "text", text: "Nothing sent: `reply` needs a non-empty `message`. If you meant not to reply, just end the run." }],
      isError: true,
    };
  }

  // The reply target is injected by the harness (not agent-supplied), so a reply
  // can only land in the conversation this run is handling.
  const { target, error } = replyTarget();
  if (error === "missing") {
    return {
      content: [
        {
          type: "text",
          text:
            "This run has no reply target — `reply` doesn't apply here (e.g. a portal " +
            "or scheduled run). Respond with your final message instead; it is delivered automatically.",
        },
      ],
      isError: true,
    };
  }
  if (error) {
    return {
      content: [{ type: "text", text: "Reply target is malformed." }],
      isError: true,
    };
  }

  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "reply", replyTarget: target, message, replyAll, blocks }),
  });

  const result = await res.json();

  if (!result.success) {
    return {
      content: [{ type: "text", text: `Failed to send reply: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: blocks ? "Block Kit reply sent." : "Reply sent." }],
  };
}

async function handleReact(args) {
  const { emoji } = args;

  if (!emoji) {
    return {
      content: [{ type: "text", text: "Nothing done: `react` needs an `emoji` name, e.g. \"white_check_mark\"." }],
      isError: true,
    };
  }

  const { target, error } = replyTarget();
  if (error === "missing") {
    return {
      content: [
        {
          type: "text",
          text:
            "This run has no conversation to react to — `react` doesn't apply here (e.g. a " +
            "portal or scheduled run). Say it in your final message instead.",
        },
      ],
      isError: true,
    };
  }
  if (error) {
    return {
      content: [{ type: "text", text: "Reply target is malformed." }],
      isError: true,
    };
  }

  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "react", replyTarget: target, emoji }),
  });

  const result = await res.json();

  if (!result.success) {
    return {
      content: [{ type: "text", text: `Failed to react: ${result.error ?? "unknown error"}` }],
      isError: true,
    };
  }

  return {
    content: [{ type: "text", text: `Reacted with :${result.emoji ?? emoji}:.` }],
  };
}

const handlers = {
  reply: handleReply,
  react: handleReact,
};

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const handler = handlers[name];

  if (!handler) {
    return {
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
      isError: true,
    };
  }

  try {
    return await handler(args ?? {});
  } catch (err) {
    return {
      content: [{ type: "text", text: `Error: ${err.message}` }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
