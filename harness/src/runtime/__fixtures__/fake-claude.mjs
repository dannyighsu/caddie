#!/usr/bin/env node
/**
 * A stand-in for the `claude` CLI that speaks just enough of
 * `--input-format stream-json` for the session tests: emit an init event, then
 * one `result` per turn, folding in any message that arrived while the turn was
 * still "running" so a steer is observable in the output.
 *
 * Behaviour is driven by env vars so each test can pick a scenario:
 *   FAKE_TURN_MS      — how long a turn takes (default 50)
 *   FAKE_NO_INIT      — never emit an init event (session never becomes ready)
 *   FAKE_DIE_AFTER_MS — exit(1) after this long, mid-turn
 *   FAKE_SESSION_ID   — the session id to report (default "fake-session")
 *   FAKE_MCP_SERVERS  — JSON for the init event's `mcp_servers`, e.g.
 *                       `[{"name":"linear","status":"failed"}]`, the way the
 *                       real CLI reports each server's connect status
 *   FAKE_HANG         — a turn never finishes, and stdin closing doesn't end
 *                       the process either: the way a long real turn behaves
 *                       when its host goes away mid-work
 *
 * Like the real CLI it handles SIGTERM by exiting 143 (128 + 15) rather than
 * dying of the signal, which is what "exited with code 143" in a runner's
 * error means.
 */
const TURN_MS = Number(process.env.FAKE_TURN_MS ?? 50);
const SID = process.env.FAKE_SESSION_ID ?? "fake-session";
const HANG = !!process.env.FAKE_HANG;
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");

// A hung turn is a busy process. Without something on the event loop, a
// closed stdin would let it drain and exit 0 before a signal ever landed.
if (HANG) setInterval(() => {}, 1 << 30);

process.on("SIGTERM", () => {
  process.stderr.write("fake-claude: SIGTERM\n");
  process.exit(143);
});

if (!process.env.FAKE_NO_INIT) {
  say({
    type: "system",
    subtype: "init",
    session_id: SID,
    ...(process.env.FAKE_MCP_SERVERS
      ? { mcp_servers: JSON.parse(process.env.FAKE_MCP_SERVERS) }
      : {}),
  });
}
if (process.env.FAKE_DIE_AFTER_MS) {
  setTimeout(() => {
    process.stderr.write("fake-claude: exploding on purpose\n");
    process.exit(1);
  }, Number(process.env.FAKE_DIE_AFTER_MS));
}

let buf = "";
let turnMessages = null; // non-null while a turn is in flight
let numTurns = 0;

process.stdin.on("data", (chunk) => {
  buf += chunk.toString();
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    const text = msg.message.content.map((b) => b.text).join("");
    // Acknowledge, as --replay-user-messages does.
    say({ type: "user", session_id: SID, message: msg.message });

    if (turnMessages) {
      // A steer: it joins the turn already running.
      turnMessages.push(text);
      continue;
    }
    turnMessages = [text];
    if (HANG) continue;
    setTimeout(() => {
      const messages = turnMessages;
      turnMessages = null;
      numTurns += 1;
      say({
        type: "result",
        subtype: "success",
        session_id: SID,
        is_error: false,
        num_turns: numTurns,
        total_cost_usd: 0.01,
        duration_ms: TURN_MS,
        usage: { input_tokens: 1, output_tokens: 1 },
        structured_output: { messages },
        result: messages.join(" | "),
      });
    }, TURN_MS);
  }
});
process.stdin.on("end", () => {
  // A real CLI finishes the turn in flight before it honours EOF, and a hung
  // turn never finishes — which is why stopping one needs a signal.
  if (HANG) return;
  process.exit(0);
});
