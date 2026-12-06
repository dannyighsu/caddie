#!/bin/bash
# Turn limit warning hook for PostToolUse.
#
# Warns as the agent approaches HARNESS_MAX_TURNS *within the turn it is
# currently working on*. The budget the CLI enforces (`--max-turns`) is
# per invocation, not per conversation, so a warning that counts anything
# wider than the current turn is telling the agent to stop work it still has
# budget for.
#
# The current turn is derived from the transcript: everything after the last
# genuine user message. That is the only definition that survives a session
# held open across turns (docs/SESSIONS.md) — the process is spawned once and
# its environment is frozen at that moment, so a launch timestamp cannot tell
# this turn from the five before it.
#
# "Genuine" matters: a tool result is also recorded as a user-type entry, so
# counting every user entry would reset the count on every tool call and the
# warning would never fire. Sidechain entries (subagents) belong to their own
# budget and are skipped.

INPUT=$(cat)
TRANSCRIPT_PATH=$(echo "$INPUT" | python3 -I -c "import sys,json; print(json.load(sys.stdin).get('transcript_path',''))" 2>/dev/null)

if [ -z "$TRANSCRIPT_PATH" ] || [ ! -f "$TRANSCRIPT_PATH" ]; then
  exit 0
fi

MAX_TURNS="${HARNESS_MAX_TURNS:-150}"

TURNS=$(python3 -I - "$TRANSCRIPT_PATH" <<'PY' 2>/dev/null || echo 0
import json, sys


def is_tool_result(entry):
    """A user-type entry that is really a tool result, not a person speaking."""
    content = (entry.get("message") or {}).get("content")
    if isinstance(content, list):
        return any(
            isinstance(block, dict) and block.get("type") == "tool_result"
            for block in content
        )
    return False


# One model response is written as several entries, one per content block
# (thinking, text, each tool call), all sharing the response's `message.id`.
# `--max-turns` counts responses, so count distinct ids; counting entries
# warns about a third of the budget early. An entry with no id counts alone.
responses = set()
with open(sys.argv[1]) as handle:
    for number, line in enumerate(handle):
        try:
            entry = json.loads(line)
        except Exception:
            continue
        if not isinstance(entry, dict) or entry.get("isSidechain"):
            continue
        # Older transcripts key the speaker as `role`; current ones use `type`.
        kind = entry.get("type") or entry.get("role")
        if kind == "user":
            # A new turn starts here and the budget resets with it. A message
            # steered into a turn in flight resets it too: simpler than telling
            # the two apart, and the CLI's own --max-turns still bounds the turn.
            if not is_tool_result(entry) and not entry.get("isMeta"):
                responses = set()
        elif kind == "assistant":
            responses.add((entry.get("message") or {}).get("id") or ("line", number))
print(len(responses))
PY
)

# A non-numeric answer (python missing, unreadable transcript) must not turn
# into a bogus warning: say nothing rather than guess.
case "$TURNS" in
  ''|*[!0-9]*) exit 0 ;;
esac

REMAINING=$(( MAX_TURNS - TURNS ))
if [ "$REMAINING" -lt 0 ]; then
  REMAINING=0
fi

if [ "$REMAINING" -le 5 ]; then
  cat <<EOJSON
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"CRITICAL: You have ${REMAINING} turns left in this turn's budget. Finish this turn now — deliver what you have (reply, PR, summary) rather than starting another step. The next message starts a fresh budget."}}
EOJSON
elif [ "$REMAINING" -le 10 ]; then
  cat <<EOJSON
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"TURN LIMIT WARNING: You have ${REMAINING} turns left in this turn's budget. Start wrapping up: finish the current step and deliver. Work that genuinely needs more can continue on the next message, which starts a fresh budget."}}
EOJSON
elif [ "$REMAINING" -le 20 ]; then
  cat <<EOJSON
{"hookSpecificOutput":{"hookEventName":"PostToolUse","additionalContext":"TURN LIMIT NOTICE: ${REMAINING} of ${MAX_TURNS} turns left in this turn's budget. Plan to wrap up what you're doing."}}
EOJSON
fi
