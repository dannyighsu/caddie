#!/usr/bin/env node
/**
 * The app scripts/verify-preview.mjs exposes as a preview. Dependency-free, so
 * it runs from the image as-is:
 *
 *   node /caddie/containers/worker/scripts/preview-fixture.mjs
 *
 * HTTP: answers JSON naming itself, with the request headers it received and
 * the environment variables a preview is promised (PORT, PREVIEW_URL, HOST) —
 * so the verifier can check what reached the app and what was stripped.
 *
 * WebSocket: completes the RFC 6455 handshake and sends one text frame,
 * `preview-fixture-ws-ok`, then closes. That is the shape of a dev server's HMR
 * socket as far as the proxy is concerned: an upgrade, a 101, frames.
 */

import { createServer } from "node:http";
import { createHash } from "node:crypto";

const MARKER = "preview-fixture-ok";
const WS_MESSAGE = "preview-fixture-ws-ok";
const port = Number(process.env.PORT ?? 3000);

const server = createServer((req, res) => {
  const body = JSON.stringify({
    marker: MARKER,
    path: req.url,
    headers: req.headers,
    env: {
      PORT: process.env.PORT,
      PREVIEW_URL: process.env.PREVIEW_URL,
      HOST: process.env.HOST,
      EXECUTOR_TOKEN: process.env.EXECUTOR_TOKEN ? "(present)" : undefined,
      CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN ? "(present)" : undefined,
    },
  });
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
});

server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) return socket.destroy();
  const accept = createHash("sha1").update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(
    "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  const payload = Buffer.from(WS_MESSAGE);
  // FIN + text opcode, unmasked (server to client), length < 126.
  socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  // Then a close frame, after a moment so the proxy forwards the text first.
  setTimeout(() => socket.end(Buffer.from([0x88, 0x00])), 500);
});

server.listen(port, process.env.HOST ?? "0.0.0.0", () => {
  console.log(`preview fixture on ${process.env.HOST ?? "0.0.0.0"}:${port} — ${process.env.PREVIEW_URL ?? "(no PREVIEW_URL)"}`);
});
