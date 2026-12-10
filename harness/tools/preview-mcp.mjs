#!/usr/bin/env node

/**
 * Preview MCP Server
 *
 * Lets a cloud coding session put the app it is running in its container at a
 * private URL a reviewer can click: `expose_preview`, `list_previews`,
 * `stop_preview`.
 *
 * The tool does almost nothing itself. It posts to the runner's loopback
 * listener (the same one `reply` reaches the control broker on), and the
 * runner starts the app as its own child, registers the port with the executor
 * Worker and answers with the URL — see harness/src/executor/preview.ts. The
 * runner owning the process is the point: a server the agent backgrounds from
 * Bash belongs to the turn, and a preview has to outlive the turn that made it.
 *
 * The URL sits behind Cloudflare Access, is stable for this session's lane and
 * port, and serves only while the container is awake. Someone using the preview
 * keeps the container awake for up to an hour after the session's own last turn,
 * no longer. MAT-179; containers/README.md, "Preview URLs".
 *
 * Env:
 *   CADDIE_CONTROL_URL — the runner's loopback control endpoint. Set only on
 *                        the ephemeral runner, which is the only place a
 *                        preview means anything; elsewhere the tools refuse.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const CONTROL_URL = process.env.CADDIE_CONTROL_URL;
const PREVIEW_URL = CONTROL_URL ? new URL("/preview", CONTROL_URL).toString() : null;

const server = new Server({ name: "preview", version: "0.1.0" }, { capabilities: { tools: {} } });

const tools = [
  {
    name: "expose_preview",
    description:
      "Start your repo's app in this container and expose it at a private preview URL a reviewer can open in a browser (behind Cloudflare Access). " +
      "The RUNNER starts and owns the process, so it keeps serving after your turn ends — do not start the server from Bash yourself (a backgrounded Bash process belongs to your turn, and anything already on the port makes this refuse). " +
      "Bring up the dev environment first (`dev-env up`) if the app needs its database. The command runs with `bash -lc` in the repo, with PORT set to the port, PREVIEW_URL set to the public URL (use it for APP_URL or similar), HOST=0.0.0.0, and the dev environment's variables. " +
      "The app MUST listen on 0.0.0.0, not just localhost, or the URL can't reach it — pass `--host 0.0.0.0` (or the framework's equivalent) if it doesn't honour HOST. " +
      "Credentials in the runner's environment (tokens, keys, the run's secrets) are withheld from the app, except secrets the repo's .caddie/dev-env.json lists under `secrets` — run `dev-env up` first and the result's `secrets` names what was passed. Harness tokens (GH_TOKEN, the model credential) never pass. " +
      "Returns the URL once the port accepts connections. Calling it again for the same port restarts the app and keeps the same URL. " +
      "LIFETIME: the preview lives only while this container is awake. Someone using it keeps the container awake for up to an hour after your last turn; after that (or 15 minutes after nobody has used it) the container sleeps and the preview goes with it. " +
      "The URL stays the same for this session and port; after a sleep it shows an 'asleep' page until you are asked to bring it back up, which you do by calling this again. " +
      "Say that when you share the link — in the PR description and in your reply.",
    inputSchema: {
      type: "object",
      properties: {
        port: { type: "integer", description: "The port the app listens on, e.g. 3000. 1024–65535; 8080 and 8081 are the runner's own." },
        command: { type: "string", description: "The shell command that starts the app in the foreground, e.g. `pnpm dev --port $PORT --hostname 0.0.0.0`." },
        cwd: { type: "string", description: "Directory to run it in, relative to the workspace. Defaults to the workspace root (the repo)." },
        env: {
          type: "object",
          additionalProperties: { type: "string" },
          description: "Extra environment variables for the app, e.g. {\"APP_URL\": \"<the preview URL>\"} — though PREVIEW_URL is already set.",
        },
        readyTimeoutSeconds: {
          type: "integer",
          description: "How long to wait for the port to accept connections before answering. Default 180, max 600. A slow first compile is fine: the URL serves as soon as the app binds.",
        },
      },
      required: ["port", "command"],
    },
  },
  {
    name: "list_previews",
    description: "List the previews this container's runner is serving: port, URL, command and log file.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "stop_preview",
    description: "Stop the app behind a preview and take the URL offline (it answers 'not running' until exposed again).",
    inputSchema: {
      type: "object",
      properties: { port: { type: "integer", description: "The port the preview was exposed on." } },
      required: ["port"],
    },
  },
];

function text(t, isError = false) {
  return { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) };
}

async function call(method, path, body) {
  const res = await fetch(new URL(path, PREVIEW_URL), {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const json = await res.json().catch(() => ({ error: `the runner answered ${res.status} with non-JSON` }));
  return { status: res.status, json };
}

async function exposePreview(args) {
  const { json } = await call("POST", "/preview", {
    port: args.port,
    command: args.command,
    cwd: args.cwd,
    env: args.env,
    readyTimeoutMs: args.readyTimeoutSeconds ? args.readyTimeoutSeconds * 1000 : undefined,
  });
  if (!json.ok) {
    return text(
      `No preview: ${json.error ?? "unknown error"}` + (json.logTail ? `\n\nLast of the app's log:\n${json.logTail}` : ""),
      true
    );
  }
  const lines = [
    json.ready ? `Preview is up: ${json.url}` : `Preview registered but not serving yet: ${json.url}`,
    `Port ${json.port}, pid ${json.pid}, log at ${json.log}.`,
    "Behind Cloudflare Access. Serves only while this container is awake; after it sleeps the URL shows an 'asleep' page until the preview is exposed again.",
  ];
  if (!json.ready) lines.push("", json.note, "", "Last of the app's log:", json.logTail ?? "");
  return text(lines.join("\n"));
}

async function listPreviews() {
  const { json } = await call("GET", "/preview");
  const previews = json.previews ?? [];
  if (!previews.length) return text("No previews are running in this container.");
  return text(previews.map((p) => `:${p.port}  ${p.url}  (pid ${p.pid}, log ${p.log})  $ ${p.command}`).join("\n"));
}

async function stopPreview(args) {
  const { json } = await call("DELETE", `/preview/${Number(args.port)}`);
  return text(json.stopped ? `Stopped the preview on port ${args.port}.` : `No preview was running on port ${args.port}.`);
}

const handlers = { expose_preview: exposePreview, list_previews: listPreviews, stop_preview: stopPreview };

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const handler = handlers[name];
  if (!handler) return text(`Unknown tool: ${name}`, true);
  if (!PREVIEW_URL) {
    return text("Previews exist only in a cloud coding session's container (no CADDIE_CONTROL_URL here).", true);
  }
  try {
    return await handler(args ?? {});
  } catch (err) {
    return text(`Error: ${err.message}`, true);
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
