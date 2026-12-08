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
#
# ## A dev environment, not just an agent
#
# A coding run has to verify its own work the way the repo's CI does, or it
# finds its bugs one six-minute CI round trip at a time. There is no Docker in a
# container — no socket, no privileged mode — so the services a repo's tests
# need are installed here as plain processes, and `dev-env` (containers/dev-env/)
# starts the ones the cloned repo's `.caddie/dev-env.json` asks for. See
# docs/DEV-ENV.md.
#
# Which is why the base is ParadeDB's image rather than Node's: it is Postgres
# with pg_search and pgvector, initialised by the same entrypoint a repo's
# compose file and CI run. A repo's manifest names the image it pins, and
# `dev-env` refuses to start a database from a different one — so bumping the
# pin in a repo means bumping it here too, and a stale runner says so instead
# of testing against the wrong extensions.

# The Postgres this image carries. Kept in step with the repos that pin it; the
# manifest check in dev-env is what notices when it isn't.
ARG POSTGRES_IMAGE=paradedb/paradedb:0.27.1-pg18@sha256:5b4acb9de782433c2c990d2285dcc66db7bf85a1f3b2bc2025ac4660408193e3
# Node, taken from the official image of the same Debian release (trixie).
ARG NODE_IMAGE=node:24-trixie-slim@sha256:83079001d4ca6bf276035aa1c7b819b9542fc87a858a4fdc52ccc014bbf92143
# Object storage. MinIO publishes no public image, so Chainguard's build, as the
# repos' CI uses — by digest here, since `latest` is the only tag it serves.
ARG MINIO_IMAGE=cgr.dev/chainguard/minio@sha256:b76ffa2ab2e8ce1e2616995370c6c512c8acca40643f3c4240be6b1a67ae504c

FROM --platform=linux/amd64 ${NODE_IMAGE} AS node
FROM --platform=linux/amd64 ${MINIO_IMAGE} AS minio

FROM --platform=linux/amd64 ${POSTGRES_IMAGE}
ARG POSTGRES_IMAGE

# Node by its files rather than `COPY /usr/local/`: Node's image has its own
# `docker-entrypoint.sh` in /usr/local/bin, and it would replace the Postgres
# entrypoint `dev-env` starts the database with.
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /usr/local/lib/node_modules /usr/local/lib/node_modules
COPY --from=node /usr/local/include/node /usr/local/include/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
    && node --version

COPY --from=minio /usr/bin/minio /usr/local/bin/minio
COPY --from=minio /usr/bin/mc /usr/local/bin/mc

# What a run reaches for from Bash. poppler + pypdf are the PDF path the Read
# tool shells out to, and poppler and qpdf are what PDF-reading test suites
# gate on; git and gh are the point of a coding run; redis-server is a service
# `dev-env` can start. Chromium is headless only — headed browser work stays on
# the orchestrator permanently (docs/EXECUTORS.md) — so this is here for page
# rendering, not for logged-in sessions. build-essential because a repo's
# `pnpm install` can compile a native module; unzip because code shells out to
# it. libnss-myhostname because the base image's nsswitch.conf already names
# `myhostname` without shipping it, and without it the fully qualified
# `localhost.` does not resolve — which is the name an address guard's tests
# probe.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg jq unzip libnss-myhostname \
      poppler-utils qpdf python3 python3-venv \
      build-essential \
      redis-server \
      chromium \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
         -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] \
https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# The system libraries Playwright's browsers load. The browser itself is the
# repo's to fetch — which revision depends on the Playwright version its
# lockfile pins — so a manifest's setup runs `playwright install`, and this is
# the half that needs apt and root.
RUN npx -y playwright@1.65.2 install-deps chromium && rm -rf /var/lib/apt/lists/* /root/.npm

RUN python3 -m venv /opt/agent-venv && /opt/agent-venv/bin/pip install --no-cache-dir pypdf
ENV PATH="/opt/agent-venv/bin:${PATH}"

RUN npm install -g pnpm@10.22.0 @anthropic-ai/claude-code

# The dev environment. `BASH_ENV` is how the variables a manifest declares
# reach the agent's commands: every Bash tool call is a fresh non-interactive
# shell, and the clone that brings the manifest happens after the agent
# process — and its environment — already exist.
COPY containers/dev-env/dev-env.mjs /usr/local/lib/dev-env/dev-env.mjs
COPY containers/dev-env/bash-env.sh /etc/dev-env/bash-env.sh
RUN ln -s /usr/local/lib/dev-env/dev-env.mjs /usr/local/bin/dev-env \
    && chmod +x /usr/local/lib/dev-env/dev-env.mjs \
    && ln -s /etc/dev-env/bash-env.sh /etc/profile.d/dev-env.sh \
    && echo "${POSTGRES_IMAGE}" > /etc/dev-env/postgres-image
ENV BASH_ENV=/etc/dev-env/bash-env.sh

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
# The base image's entrypoint starts Postgres. Here the runner is the process;
# Postgres is started by `dev-env`, and only for a repo that asks for it.
ENTRYPOINT []
CMD ["node", "containers/runner/server.mjs"]
