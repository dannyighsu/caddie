#!/usr/bin/env node

/**
 * Orchestrator Check MCP Server
 *
 * One tool for a cloud coding session to ask the orchestrator for a check the
 * container cannot do itself — a real headed browser, or deploying a branch's
 * preview infrastructure to verify it — or for an operational task that needs
 * the install's credentials or local state (`ops-task`: create a bucket, set a
 * secret, deploy the real Worker), and get the result back later, as a turn of
 * its own conversation.
 *
 * **Fire-and-forget.** The call returns an id as soon as the orchestrator has
 * accepted the request. The check is a separate run on the orchestrator, which
 * may first wait for a person to approve it; its result arrives as a new turn
 * of this session, whether or not this container is still awake. Nothing here
 * waits, polls, or can be polled.
 *
 * **Where the result goes is not the agent's to say.** There is no channel or
 * session argument: the orchestrator supplies the session from the run's own
 * record (`BrokerScope.sessionChannel`, harness/src/executor/control-broker.ts),
 * exactly as for `close_session`.
 *
 * **A closed set of kinds.** The schema below mirrors
 * harness/src/executor/orchestrator-check.ts, which is what the broker and the
 * control API actually enforce; control-broker.shipped.test.ts keeps the two
 * in step.
 *
 * Env:
 *   PORTAL_URL          — Base URL for the portal control API (default: http://localhost:3000)
 *   CADDIE_CONTROL_URL  — Full control endpoint, overriding the above. Set by the
 *                         ephemeral runner to the in-container broker.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORTAL_URL = process.env.PORTAL_URL || "http://localhost:3000";
/** The container's loopback broker on a cloud run. See control-broker.ts. */
const CONTROL_URL = process.env.CADDIE_CONTROL_URL || `${PORTAL_URL}/api/control`;

/** Must equal CHECK_KINDS in harness/src/executor/orchestrator-check.ts. */
const CHECK_KINDS = ["headed-browser", "deploy-verify", "ops-task"];

const server = new Server(
  { name: "orchestrator-check", version: "0.1.0" },
  { capabilities: { tools: {} } }
);

const tools = [
  {
    name: "request_orchestrator_check",
    description:
      "Ask the orchestrator (the install's own machine) to run a check you cannot run in this container, or to do an operational task you cannot do from here, and have the result delivered to THIS session later, as a new turn. " +
      "Only for three cases, and only after you have tried yourself: " +
      "`headed-browser` — the check needs a real headed browser, or the headless chromium here keeps failing at it; " +
      "`deploy-verify` — the change is infrastructure that has to be deployed to be verified (this container has no Docker daemon and no cloud credentials); " +
      "`ops-task` — work that needs the install's credentials or local state and whose result stays: create a bucket, attach a domain, set a Worker secret, deploy a production Worker. For ops-task, `check` is WHAT TO DO, `why` is what it unblocks, `command` is the exact commands if you know them, `resources` names everything it will create or change, and the criteria say how to verify it worked. The orchestrator weighs the request against what the approver plausibly approved and refuses anything outside it, so ask for exactly what this work needs and nothing else — never a secret's value back, never another repo's resources. " +
      "FIRE-AND-FORGET: this returns an id at once. Do NOT wait, sleep or poll for the result — there is nothing to poll, and your turn ends when you write your final message. Finish the turn (commit, push, say a check is pending and its id); the result arrives as a later turn opening with `## Orchestrator check result`. " +
      "You do not choose where the result goes; it is always this session. " +
      "deploy-verify needs a team member's approval in Slack before it runs, may only be asked for on allowlisted repos, and must list every resource it creates — each named like a preview/test resource (e.g. `<feature>-preview-test`), never a production name; the check includes tearing them down. " +
      "ops-task always needs a team member's approval in Slack, who sees the full task; it may only be asked for on allowlisted repos, only for the repo this session was opened on, and needs a `why`. " +
      "headed-browser uses a clean browser profile with no logins; asking for the logged-in profile, or naming a `command` to run, also needs approval. " +
      "The branch must be pushed before you call this: the orchestrator checks out what is on the remote, not what is in this container.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: CHECK_KINDS,
          description: "Which check, or `ops-task` for an operational task. Anything else is refused.",
        },
        repo: { type: "string", description: "The repo, as owner/name." },
        branch: { type: "string", description: "The pushed branch to check." },
        check: {
          type: "string",
          description:
            "What to check, concretely: the URL or page, the flow, the deploy and what to look at once it is up. For ops-task: what to do, concretely, step by step.",
        },
        passCriteria: {
          type: "string",
          description: "What, observed, means the check passed (for ops-task: that the task worked). Explicit and checkable.",
        },
        failCriteria: {
          type: "string",
          description: "What, observed, means it failed (for ops-task: that the task didn't work). Explicit and checkable.",
        },
        command: {
          type: "string",
          description:
            "Optional: the command or script in the repo to run (e.g. `node containers/worker/scripts/verify-preview.mjs`). Naming one runs branch code on the orchestrator, so it needs approval. For ops-task: the exact commands, one per line, if you know them (e.g. `wrangler r2 bucket create caddie-pr-shots`). Never put a secret's value here; say where the orchestrator gets it.",
        },
        resources: {
          type: "array",
          items: { type: "string" },
          description:
            "deploy-verify, required there: the name of every resource the check will create. Each must be a preview/test name (e.g. `pr-100-preview-test`). ops-task, optional but expected: every resource the task will create or change, by name (production names allowed), so the approver sees them.",
        },
        why: {
          type: "string",
          description:
            "ops-task only, required there: why this needs doing and what it unblocks — the PR or feature, and why this container can't do it (e.g. no Cloudflare credentials).",
        },
        pr: {
          type: "string",
          description: "ops-task only, optional: the pull request it relates to, as its number or github.com URL.",
        },
        loggedInProfile: {
          type: "boolean",
          description:
            "headed-browser only: use the install's logged-in browser profile instead of a clean one. Needs approval; ask for it only when the page genuinely needs a signed-in account.",
        },
      },
      required: ["kind", "repo", "branch", "check", "passCriteria", "failCriteria"],
    },
  },
];

async function handleRequest(args) {
  const res = await fetch(CONTROL_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...args, action: "request_orchestrator_check" }),
  });
  const result = await res.json().catch(() => ({ error: "the control API answered with non-JSON" }));

  if (!result.success) {
    return {
      content: [
        { type: "text", text: `The check was not requested: ${result.error ?? "unknown error"}` },
      ],
      isError: true,
    };
  }

  return {
    content: [
      {
        type: "text",
        text:
          `${args.kind === "ops-task" ? "Ops task" : "Check"} ${result.id} requested (${result.status === "awaiting-approval" ? "waiting for a team member to approve it in Slack" : "queued on the orchestrator"}). ` +
          "Do not wait for it. Finish this turn normally — commit, push, and say in your answer that it is pending and its id. " +
          `Its result will arrive as a later turn of this session opening with "## Orchestrator check result: ${result.id}".`,
      },
    ],
  };
}

const handlers = { request_orchestrator_check: handleRequest };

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
