#!/usr/bin/env bash
#
# What this install still needs, and who has to do it. `make doctor` wraps this;
# `make setup` ends with it. Read-only: it changes nothing.
#
# Each line starts with one of:
#   ok      done
#   TODO    required, and doable from a shell — the fix is on the line
#   PERSON  required, and needs a person: a browser sign-in, an admin console
#   warn    optional, or working but worth a look
#   off     an optional feature that isn't set up; it stays off until it is
#
# Exits 1 while anything is TODO or PERSON, so `make doctor && make run` only
# starts an install that can do its job. A value the vault could have supplied
# names its vault secret (see portal/lib/vault.ts for the naming).

set -uo pipefail

cd "$(dirname "$0")/.."
REPO="$PWD"
ENV_FILE="portal/.env.local"
AGENT_ENV="harness/agent/.env"
PG_PREFIX="$(brew --prefix postgresql@17 2>/dev/null || true)"
[ -n "$PG_PREFIX" ] && export PATH="$PG_PREFIX/bin:$PATH"

blocking=0
line() {
  local status="$1"; shift
  case "$status" in TODO | PERSON) blocking=$((blocking + 1)) ;; esac
  printf '  %-7s %s\n' "$status" "$*"
}
section() { printf '\n%s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# The value of NAME in FILE (default portal/.env.local), quotes removed.
envval() {
  local file="${2:-$ENV_FILE}"
  [ -f "$file" ] || return 0
  grep -E "^$1=" "$file" | tail -1 | cut -d= -f2- | sed -E "s/^([\"'])(.*)\1\$/\2/"
}
# Set, and not the template's placeholder. Only these two hold one; the other
# values .env.example sets (REDIS_URL) are working defaults.
PLACEHOLDERS="POSTGRES_URL GOOGLE_CLIENT_ID"
envset() {
  local v
  v="$(envval "$1" "${2:-$ENV_FILE}")"
  [ -n "$v" ] || return 1
  case " $PLACEHOLDERS " in *" $1 "*) [ "$v" != "$(envval "$1" portal/.env.example)" ] ;; esac
}

# --- Tools ------------------------------------------------------------------
section "Tools"
if have node && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ]; then
  line ok "node $(node --version)"
else
  line TODO "Node 22+ — brew install node"
fi
have pnpm && line ok "pnpm $(pnpm --version)" || line TODO "pnpm — corepack enable"
[ -d node_modules ] && [ -d portal/node_modules ] && line ok "dependencies installed" || line TODO "dependencies — pnpm install"
have tmux && line ok "tmux" || line warn "tmux — brew install tmux; without it make run stays in the foreground"
if have pdftoppm && [ -x harness/.agent-venv/bin/python3 ]; then
  line ok "agent tools (poppler, pypdf)"
else
  line TODO "agent tools, for reading PDFs — make agent-tools"
fi
have bun && line ok "bun" || line off "bun — curl -fsSL https://bun.sh/install | bash; the notion and web-search capabilities need it"
if [ -d "/Applications/Google Chrome.app" ] || have google-chrome; then
  line ok "Google Chrome"
else
  line off "Google Chrome — brew install --cask google-chrome; without it the browser capability has nothing to drive"
fi

# --- The model --------------------------------------------------------------
section "The model"
if ! have claude; then
  line TODO "the claude CLI — curl -fsSL https://claude.ai/install.sh | bash"
elif envset CLAUDE_CODE_OAUTH_TOKEN "$AGENT_ENV"; then
  line ok "claude authenticates with CLAUDE_CODE_OAUTH_TOKEN from harness/agent/.env"
elif claude auth status 2>/dev/null | grep -q '"loggedIn": *true'; then
  line ok "claude is signed in"
else
  line PERSON "claude isn't signed in — run claude, then /login. Or, headless: claude setup-token on a signed-in machine, stored in the vault as AGENT__CLAUDE_CODE_OAUTH_TOKEN"
fi

# --- Datastores -------------------------------------------------------------
section "Datastores"
if [ ! -f "$ENV_FILE" ]; then
  line TODO "portal/.env.local doesn't exist — make setup"
else
  line ok "portal/.env.local"
fi
roster=""
if ! envset POSTGRES_URL; then
  line TODO "POSTGRES_URL — make setup sets it"
elif ! have psql; then
  line TODO "psql isn't on PATH — brew install postgresql@17"
elif psql "$(envval POSTGRES_URL)" -tAc "SELECT 1" >/dev/null 2>&1; then
  line ok "Postgres reachable"
  roster="$(psql "$(envval POSTGRES_URL)" -tAc \
    "SELECT count(*) || ' ' || count(*) FILTER (WHERE is_owner) FROM team_members" 2>/dev/null || echo "none")"
else
  line TODO "Postgres isn't reachable at POSTGRES_URL — brew services start postgresql@17; createdb caddie"
fi
if ! envset REDIS_URL; then
  line TODO "REDIS_URL — make setup sets it"
elif have redis-cli && redis-cli -u "$(envval REDIS_URL)" ping 2>/dev/null | grep -q PONG; then
  line ok "Redis reachable"
else
  line TODO "Redis isn't reachable at REDIS_URL — brew services start redis"
fi

# --- Who the agent is and whom it serves ------------------------------------
section "Identity"
if [ ! -f harness/agent/PERSONA.md ]; then
  line TODO "harness/agent/PERSONA.md — vault secret PERSONA_MD, or copy PERSONA.example.md and write it"
elif cmp -s harness/agent/PERSONA.md harness/agent/PERSONA.example.md; then
  line PERSON "harness/agent/PERSONA.md is still the template — who the agent is and whom it serves; vault secret PERSONA_MD"
else
  line ok "persona"
fi
envset AGENT_NAME && line ok "AGENT_NAME=$(envval AGENT_NAME)" || line warn "AGENT_NAME unset — the portal calls the agent \"Caddie\""
case "$roster" in
  "") ;; # Postgres unreachable, reported above
  none | "0 0") line TODO "team roster is empty, so everyone is a guest — make team-add NAME=\"…\" EMAIL=\"…\" (the first is the owner)" ;;
  *" 0") line TODO "team roster has no owner — make team-add … OWNER=1, or Settings → Team" ;;
  *) line ok "team roster: ${roster%% *} member(s)" ;;
esac

# --- Google (email and calendar) --------------------------------------------
section "Google"
if envset GOOGLE_CLIENT_ID && envset GOOGLE_CLIENT_SECRET; then
  line ok "OAuth client"
else
  line TODO "GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET — vault, or a person makes a Desktop OAuth client (docs/SETUP.md § 4)"
fi
TOKENS="$(envval GOOGLE_TOKENS_FILE)"
TOKENS="${TOKENS:-harness/credentials/google-calendar-tokens.json}"
if [ -f "$TOKENS" ] && grep -q '"refresh_token"' "$TOKENS"; then
  line ok "Google authorized"
else
  line PERSON "Google isn't authorized — make google-auth (a browser consent as the agent's account), or vault secret GOOGLE_TOKENS_JSON"
fi
if envset GOG_ACCOUNT; then
  if have gog; then line ok "gog (Sheets/Docs/Slides) as $(envval GOG_ACCOUNT)"; else line TODO "GOG_ACCOUNT is set but gog isn't installed — brew install openclaw/tap/gogcli, then make gog-auth (person)"; fi
else
  line off "Sheets/Docs/Slides (gog) — docs/SETUP.md § 4"
fi

# --- Network ----------------------------------------------------------------
section "Network"
if ! have tailscale; then
  line off "Tailscale — the portal stays on localhost and no webhook reaches it (docs/SETUP.md § 6)"
elif tailscale status --json 2>/dev/null | jq -e '.BackendState == "Running"' >/dev/null 2>&1; then
  ts_name="$(tailscale status --json 2>/dev/null | jq -r '.Self.DNSName' | sed 's/\.$//')"
  line ok "Tailscale up as $ts_name"
  public_host="$(envval PUBLIC_URL | sed -E 's#^https?://##; s#[:/].*$##')"
  if [ -z "$public_host" ]; then
    line warn "PUBLIC_URL unset — set it to https://$ts_name for webhooks"
  elif [ "$public_host" = "$ts_name" ]; then
    line ok "PUBLIC_URL=$(envval PUBLIC_URL)"
  else
    line warn "PUBLIC_URL names $public_host, but this machine is $ts_name — webhooks go to the other one"
  fi
else
  line PERSON "Tailscale isn't signed in — sudo tailscale up (docs/SETUP.md § 6)"
fi
if [ "$(uname)" = Darwin ] && pmset -g batt 2>/dev/null | grep -q InternalBatt; then
  pmset -g 2>/dev/null | grep -qE 'SleepDisabled\s+1' && line ok "kept awake" ||
    line warn "a laptop that sleeps with its lid closed takes the agent down — make keep-awake (sudo)"
fi

# --- Channels and capabilities ----------------------------------------------
section "Channels and capabilities"
# Moved to app_settings (Settings in the portal); a copy left in .env.local is
# read by nothing, and on an install that hasn't moved it, Slack is down.
for name in SLACK_BOT_TOKEN SLACK_APP_TOKEN SLACK_SIGNING_SECRET SLACK_CODE_CHANNEL_PROFILE \
  LANGFUSE_PUBLIC_KEY LANGFUSE_SECRET_KEY LANGFUSE_BASE_URL GITHUB_WEBHOOK_SECRET GITHUB_WEBHOOK_REPOS; do
  if envset "$name"; then
    case "$name" in SLACK_*) where="Slack" ;; LANGFUSE_*) where="Langfuse" ;; *) where="GitHub" ;; esac
    line TODO "$name is in $ENV_FILE, but the portal reads it from Settings → $where now — make vault-pull, or enter it there; then delete the line"
  fi
done
envset TELEGRAM_BOT_TOKEN && line ok "Telegram" || line off "Telegram — docs/TELEGRAM.md"
envset NOTION_INTERNAL_TOKEN && line ok "Notion" || line off "Notion — NOTION_INTERNAL_TOKEN"
rag="$(envval LOCAL_RAG_ENTRY)"
if [ -n "$rag" ]; then
  [ -f "$rag" ] && line ok "workspace search" || line TODO "LOCAL_RAG_ENTRY points at a missing file — make rag-setup"
else
  line off "workspace search — make rag-setup"
fi
if [ -n "$roster" ]; then
  settings="$(psql "$(envval POSTGRES_URL)" -tAc \
    "SELECT key || ' ' || (value ? 'installation')::text FROM app_settings
     WHERE key IN ('artifacts_config','linear_config','slack_config','langfuse_config','github_config')" 2>/dev/null)"
  echo "$settings" | grep -q '^slack_config' && line ok "Slack" ||
    line off "Slack — make slack-app, then vault SLACK_BOT_TOKEN/SLACK_APP_TOKEN or Settings → Slack (portal/README.md)"
  echo "$settings" | grep -q '^artifacts_config' && line ok "artifacts" ||
    line off "artifacts — vault ARTIFACTS_*, or Settings → Artifacts (docs/SETUP.md § 10)"
  case "$settings" in
    *"linear_config true"*) line ok "Linear" ;;
    *"linear_config false"*) line PERSON "Linear's OAuth app is configured but not connected — a Linear admin clicks Connect in Settings → Linear" ;;
    *) line off "Linear — vault LINEAR_CLIENT_ID/LINEAR_CLIENT_SECRET/LINEAR_WEBHOOK_SECRET, then Connect" ;;
  esac
  echo "$settings" | grep -q '^github_config' && line ok "GitHub review webhook" ||
    line off "GitHub review webhook — vault GITHUB_WEBHOOK_SECRET, or Settings → GitHub (docs/GITHUB-WEBHOOK.md)"
  echo "$settings" | grep -q '^langfuse_config' && line ok "Langfuse tracing" ||
    line off "Langfuse tracing — vault LANGFUSE_PUBLIC_KEY/LANGFUSE_SECRET_KEY, or Settings → Langfuse"
fi
if envset EXECUTOR_ENDPOINT || envset EXECUTOR_TOKEN; then
  envset EXECUTOR_ENDPOINT && envset EXECUTOR_TOKEN && line ok "ephemeral executor" ||
    line TODO "the ephemeral executor needs both EXECUTOR_ENDPOINT and EXECUTOR_TOKEN"
else
  line off "ephemeral executor (cloud runs) — docs/SETUP.md § 11"
fi

# --- Leftovers --------------------------------------------------------------
if [ -f "$ENV_FILE" ]; then
  documented="$( (grep -oE '^#?[[:space:]]*[A-Z][A-Z0-9_]*=' portal/.env.example | sed -E 's/^#?[[:space:]]*//; s/=$//'
    grep -ohE '\$\{[A-Z][A-Z0-9_]*\}' harness/capabilities/*.json | tr -d '${}') | sort -u)"
  stray=""
  for name in $(grep -oE '^[A-Z][A-Z0-9_]*=' "$ENV_FILE" | tr -d = | sort -u); do
    echo "$documented" | grep -qx "$name" || stray="$stray $name"
  done
  if [ -n "$stray" ]; then
    section "Leftovers"
    line warn "portal/.env.local sets what the portal doesn't read:$stray — retired (see the end of .env.example), or the agent's, which belongs in harness/agent/.env"
  fi
fi

echo
if [ "$blocking" -eq 0 ]; then
  echo "Nothing blocking. Next: make smoke, then make run."
else
  echo "$blocking item(s) blocking (TODO or PERSON). Fix those and run make doctor again."
  exit 1
fi
