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
 */
const TURN_MS = Number(process.env.FAKE_TURN_MS ?? 50);
const SID = process.env.FAKE_SESSION_ID ?? "fake-session";
const say = (o) => process.stdout.write(JSON.stringify(o) + "\n");

if (!process.env.FAKE_NO_INIT) {
  say({ type: "system", subtype: "init", session_id: SID });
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
process.stdin.on("end", () => process.exit(0));
