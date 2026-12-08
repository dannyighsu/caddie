#!/usr/bin/env bash
#
# Stand up an install on this machine: everything in docs/SETUP.md that needs
# no person. Idempotent, so run it again after fixing whatever it reports.
# `make setup` wraps this.
#
#   1. host tools (Homebrew)            5. secrets from the vault, when bws has a token
#   2. dependencies and agent tools     6. a persona, if the vault had none
#   3. Postgres and Redis, running      7. make doctor: what's left, and who does it
#   4. portal/.env.local, this machine's values
#
# What it can't do — a browser sign-in, an admin console, sudo — `make doctor`
# lists at the end, each with the command or page that does it.
#
# Environment:
#   BWS_PROJECT  the vault project, when the token reaches more than one
#   SKIP_VAULT=1 don't pull from the vault even when a token is present

set -euo pipefail

cd "$(dirname "$0")/.."
REPO="$PWD"

step() { printf '\n\033[1m==> %s\033[0m\n' "$*"; }
note() { printf '    %s\n' "$*"; }

if [ "$(uname)" != Darwin ]; then
  echo "setup.sh installs with Homebrew on macOS. On Linux, follow docs/SETUP.md by hand, then run make doctor." >&2
  exit 1
fi
command -v brew >/dev/null || {
  echo "Homebrew is needed first: https://brew.sh" >&2
  exit 1
}

# --- 1. Host tools ----------------------------------------------------------
step "Host tools"
FORMULAE="node tmux jq postgresql@17 redis poppler"
missing=""
for f in $FORMULAE; do brew list --formula "$f" >/dev/null 2>&1 || missing="$missing $f"; done
if [ -n "$missing" ]; then
  brew install $missing
else
  note "all installed: $FORMULAE"
fi
# Homebrew doesn't link a versioned Postgres, and psql/createdb are needed below.
PG_BIN="$(brew --prefix postgresql@17)/bin"
export PATH="$PG_BIN:$PATH"

node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 22 ] || { echo "Node $node_major is too old; Caddie needs 22+." >&2; exit 1; }

# --- 2. Dependencies --------------------------------------------------------
step "Dependencies"
corepack enable >/dev/null 2>&1 || note "corepack enable failed; if pnpm is missing, run: npm i -g corepack && corepack enable"
pnpm install --frozen-lockfile
make --no-print-directory agent-tools

# --- 3. Postgres and Redis --------------------------------------------------
step "Postgres and Redis"
brew services start postgresql@17 >/dev/null
brew services start redis >/dev/null
for _ in $(seq 1 20); do pg_isready -q -h localhost && break; sleep 1; done
pg_isready -q -h localhost || { echo "Postgres didn't come up; see: brew services info postgresql@17" >&2; exit 1; }
if psql -h localhost -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'caddie'" | grep -q 1; then
  note "database caddie exists"
else
  createdb -h localhost caddie
  note "created database caddie"
fi
for _ in $(seq 1 10); do redis-cli ping >/dev/null 2>&1 && break; sleep 1; done
redis-cli ping >/dev/null 2>&1 && note "redis is up" || note "redis isn't answering yet; make doctor will say if that lasts"

# --- 4. This machine's values -----------------------------------------------
step "portal/.env.local"
ENV_FILE="$REPO/portal/.env.local"
if [ ! -f "$ENV_FILE" ]; then
  cp portal/.env.example "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  note "created from portal/.env.example"
fi

# Set NAME to VALUE when it's unset or still the template's value.
set_machine_value() {
  local name="$1" value="$2" current template
  current="$(grep -E "^${name}=" "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
  template="$(grep -E "^${name}=" portal/.env.example | tail -1 | cut -d= -f2- || true)"
  if [ -n "$current" ] && { [ "$current" != "$template" ] || [ "$current" = "$value" ]; }; then
    note "$name already set"
    return
  fi
  if grep -qE "^${name}=" "$ENV_FILE"; then
    local tmp
    tmp="$(mktemp)"
    awk -v n="$name" -v v="$value" 'index($0, n "=") == 1 { print n "=" v; next } { print }' "$ENV_FILE" >"$tmp"
    cat "$tmp" >"$ENV_FILE" && rm -f "$tmp"
  else
    printf '%s=%s\n' "$name" "$value" >>"$ENV_FILE"
  fi
  note "$name=$value"
}
set_machine_value POSTGRES_URL "postgresql://$USER@localhost:5432/caddie"
set_machine_value REDIS_URL "redis://localhost:6379"

# --- 5. The vault -----------------------------------------------------------
step "Secrets from the vault"
if [ -n "${SKIP_VAULT:-}" ]; then
  note "skipped (SKIP_VAULT is set)"
elif ! command -v bws >/dev/null; then
  note "bws isn't installed, so nothing was pulled. Get it from https://github.com/bitwarden/sdk-sm/releases"
elif [ -z "${BWS_ACCESS_TOKEN:-}" ] && [ ! -s "$HOME/.config/bws/access-token" ]; then
  note "no Bitwarden access token (BWS_ACCESS_TOKEN or ~/.config/bws/access-token), so nothing was pulled"
else
  (cd portal && node --no-warnings scripts/vault.ts pull ${BWS_PROJECT:+--project "$BWS_PROJECT"}) ||
    note "the pull reported a problem (above); make doctor says what's still missing"
fi

# --- 6. Persona -------------------------------------------------------------
step "Persona"
if [ -f harness/agent/PERSONA.md ]; then
  note "harness/agent/PERSONA.md exists"
else
  cp harness/agent/PERSONA.example.md harness/agent/PERSONA.md
  note "copied the template to harness/agent/PERSONA.md — runs start with it, but it describes nobody yet"
fi

# --- 7. What's left ---------------------------------------------------------
step "Doctor"
exec "$REPO/scripts/doctor.sh"
