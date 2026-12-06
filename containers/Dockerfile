# The ephemeral executor's image.
#
# One image per install, built from that install's checkout: it carries the
# repo, the install's agent definition (persona, skills, config seeds) and the
# built harness. It carries NO secrets — `.dockerignore` keeps every `.env` out,
# and the dispatcher injects a per-run environment built from
# `harness/secrets.json`. See docs/EXECUTORS.md § Secrets.
#
#   docker build --platform linux/amd64 -f containers/Dockerfile -t caddie-runner .
#
# linux/amd64 is not a preference: Cloudflare Containers run amd64 only, so an
# arm64 image built on an Apple laptop will push and then refuse to start.
FROM --platform=linux/amd64 node:22-bookworm-slim

# What a run reaches for from Bash. poppler + pypdf are the PDF path the Read
# tool shells out to; git and gh are the point of a coding run. Chromium is
# headless only — headed browser work stays on the orchestrator permanently
# (docs/EXECUTORS.md), so this is here for page rendering, not for logged-in
# sessions.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg jq \
      poppler-utils python3 python3-venv \
      chromium \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
         -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] \
https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

RUN python3 -m venv /opt/agent-venv && /opt/agent-venv/bin/pip install --no-cache-dir pypdf
ENV PATH="/opt/agent-venv/bin:${PATH}"

RUN npm install -g pnpm@10.22.0 @anthropic-ai/claude-code

WORKDIR /caddie
COPY . /caddie
RUN pnpm install --frozen-lockfile --filter @caddie/harness... \
    && cd harness && pnpm build

# The workspace a run executes in. Ephemeral by design: the orchestrator owns
# the durable one, and nothing here survives the container going to sleep. The
# path is fixed because the Claude Code project directory is a slug of it — see
# harness/src/executor/transcript.ts.
ENV CADDIE_WORKSPACE=/workspace
ENV HARNESS_ROOT=/caddie/harness
RUN mkdir -p /workspace

ENV PORT=8080
EXPOSE 8080
CMD ["node", "containers/runner/server.mjs"]
