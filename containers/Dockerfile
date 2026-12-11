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
# ## Size is latency
#
# Every cold start pays for this image. Cloudflare's `default` scheduling policy
# keeps about one pre-warmed spare, and placing its replacement is dominated by
# the image pull — measured at 1m46s to 2m27s against a ~3s VM boot. A
# conversation that needs a lane nobody has warmed waits for that pull, which is
# why the dispatcher retries the placement 503 rather than failing it
# (`isContainerWarmupRefusal` in harness/src/executor/remote.ts) and why bytes
# here are worth arguing about. See docs/EXECUTORS.md § Cold starts.
#
# Two rules follow, and both are easy to undo by accident:
#
#   • **Nothing that only the build needs ships.** The harness is compiled in
#     the `harness-build` stage below, where TypeScript, vitest and tsx live and
#     stay; the runtime image installs production dependencies only. That is
#     ~115 MB of packages (182 → 122) that no longer travel on every pull.
#   • **The dependency layer is addressed before the source.** Manifests are
#     copied and installed before `COPY . /caddie`, so a deploy that changes
#     only source reuses a layer digest the registry and the node may already
#     have. Adding a workspace package means adding its `package.json` to that
#     COPY list, or the install fails loudly — which is the intended failure.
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
# One place, because the build stage and the runtime image must agree: a repo's
# `pnpm install` runs against the same lockfile format the harness was built
# with.
ARG PNPM_VERSION=10.22.0

FROM --platform=linux/amd64 ${NODE_IMAGE} AS node
FROM --platform=linux/amd64 ${MINIO_IMAGE} AS minio

# --------------------------------------------------------------------------- #
# The harness, compiled where its build tooling can be left behind.
#
# Node's own image rather than the runtime base: this stage contributes exactly
# one directory to the final image (`harness/dist`), so what it installs — 115
# MB of TypeScript, vitest, tsx and type packages — never reaches a pull. The
# trade is that `pnpm test` is no longer runnable inside a deployed container;
# run the suite on the orchestrator, where the dev dependencies are.
# --------------------------------------------------------------------------- #
FROM --platform=linux/amd64 ${NODE_IMAGE} AS harness-build
ARG PNPM_VERSION
RUN npm install -g pnpm@${PNPM_VERSION} && npm cache clean --force
WORKDIR /caddie
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY artifacts/package.json artifacts/
COPY evals/package.json evals/
COPY harness/package.json harness/
COPY portal/package.json portal/
RUN pnpm install --frozen-lockfile --filter @caddie/harness...
COPY . /caddie
RUN cd harness && pnpm build

# --------------------------------------------------------------------------- #
# The runtime image.
# --------------------------------------------------------------------------- #
FROM --platform=linux/amd64 ${POSTGRES_IMAGE}
ARG POSTGRES_IMAGE
ARG PNPM_VERSION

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
#
# `--no-install-recommends` and the lists cleaned in this same layer are what
# keep apt's share of the image to what was asked for. The GitHub CLI's keyring
# is fetched here rather than in a layer of its own for the same reason.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git gnupg jq unzip zstd libnss-myhostname \
      poppler-utils qpdf python3 python3-venv \
      build-essential \
      redis-server \
      chromium \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
         -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] \
https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# The system libraries Playwright's browsers load. The browser itself is the
# repo's to fetch — which revision depends on the Playwright version its
# lockfile pins — so a manifest's setup runs `playwright install`, and this is
# the half that needs apt and root.
RUN npx -y playwright@1.65.2 install-deps chromium \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/* /root/.npm

RUN python3 -m venv /opt/agent-venv \
    && /opt/agent-venv/bin/pip install --no-cache-dir pypdf \
    && find /opt/agent-venv -name '__pycache__' -type d -prune -exec rm -rf {} +
ENV PATH="/opt/agent-venv/bin:${PATH}"

# pnpm because a cloned repo installs its own dependencies; claude-code because
# it is the agent. The npm cache is a build artifact and is dropped in the same
# layer — left behind it carried both tarballs into every pull.
RUN npm install -g pnpm@${PNPM_VERSION} @anthropic-ai/claude-code \
    && npm cache clean --force \
    && rm -rf /root/.npm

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
# Where `dev-env` keeps and restores setup snapshots. Not a real host: the
# Worker intercepts plain-HTTP requests to it and answers from its R2 binding
# (containers/worker/src/index.ts, docs/DEV-ENV.md "Kept snapshots").
ENV DEV_ENV_CACHE_URL=http://dev-env-cache.internal
# Where the runner saves the lane's disk at the end of each turn and restores it
# from on a cold start — intercepted the same way, answered from the Worker's
# LANE_STATE binding and keyed by this container's own lane. Needs zstd, which
# is in the apt layer above (harness/src/executor/lane-state.ts, MAT-194).
ENV LANE_STATE_URL=http://lane-state.internal
# Where a coding session uploads pull-request screenshots — intercepted the
# same way, answered from the Worker's PR_SHOTS binding, which hands back a
# public URL to embed (containers/worker/src/pr-shots.ts).
ENV PR_SHOTS_URL=http://pr-shots.internal

WORKDIR /caddie

# Manifests, then dependencies, then source — so the ~158 MB dependency layer
# has a digest that survives a source-only deploy. `--prod` is the other half
# of the build stage above: nothing in `devDependencies` ships.
#
# The pnpm store is removed in the same layer. `node_modules` hardlinks into it,
# so the content stays; what goes is a second set of directory entries for every
# package, plus whatever the store holds that this install didn't need. A
# cloned repo's own `pnpm install` recreates it.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY artifacts/package.json artifacts/
COPY evals/package.json evals/
COPY harness/package.json harness/
COPY portal/package.json portal/
RUN pnpm install --frozen-lockfile --prod --filter @caddie/harness... \
    && STORE="$(pnpm store path)" \
    && rm -rf "${STORE:?pnpm did not report a store path}" /root/.cache/pnpm

# The install's own checkout, including the untracked agent definition the image
# exists to carry (containers/README.md § Build and deploy). `harness/dist` is
# `.dockerignore`d out of this and comes from the build stage instead, so a
# stale local build cannot ship.
COPY . /caddie
COPY --from=harness-build /caddie/harness/dist /caddie/harness/dist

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
