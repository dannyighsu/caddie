# Setting up an install

How to stand up a Caddie install on a fresh machine, in order. Written so that a
coding agent can follow it end to end; the steps that need a person — a browser
sign-in, an admin console — say so.

An install is one agent. This guide stands up its **orchestrator machine** —
the `persistent` executor, which owns the workspace and is the only executor
that exists today; see [EXECUTORS.md](EXECUTORS.md) for the executor classes and
why headed-browser work never leaves this machine. Everything that makes it *this*
agent rather than another lives outside git: `portal/.env.local`,
`harness/agent/PERSONA.md`, `harness/agent/.env`, `harness/credentials/`, the workspace at
`~/.caddie/`, `harness/agent/.claude/skills/` and `harness/agent/pre-run`. Two installs share the repo
and nothing else.

The steps assume macOS with [Homebrew](https://brew.sh). Each one is
idempotent.

## The fast path

```bash
make setup      # everything below that needs no person, then make doctor
make doctor     # what's still missing, and who has to do it
```

`make setup` installs the host tools and dependencies, starts Postgres and
Redis, writes this machine's values into `portal/.env.local`, pulls the
install's secrets from [the vault](#the-vault) when it has a token, and ends by
running `make doctor`. It is idempotent, so run it again after fixing
anything. It is macOS only. On Linux, follow the steps below by hand, then
run `make doctor`.

`make doctor` changes nothing. Each line starts with a status:

| Status | Meaning |
|---|---|
| `ok` | Done. |
| `TODO` | Required, and fixable from a shell. The fix is on the line, so an agent can do it. |
| `PERSON` | Required, and needs a person: a browser sign-in, an admin console. |
| `warn` | Optional, or working but worth a look. |
| `off` | An optional feature that isn't configured. It stays off until it is. |

It exits 1 while any `TODO` or `PERSON` line remains. Fix those and run it again
until it exits 0, then:

```bash
make smoke
make run
```

The numbered steps below are what `make setup` does, plus the parts only a
person can do. They remain the reference: a doctor line that points at a step
is pointing at the reason and the manual route.

## The vault

An install keeps its secrets in a [Bitwarden Secrets
Manager](https://bitwarden.com/products/secrets-manager/) project of its own,
named `caddie-<install>`, one secret per value. That is what lets a new machine
be `make setup` rather than a person reading values out of an old
`.env.local`.

`bws`, the Secrets Manager CLI (step 1), signs in only as a **machine
account**. A person creates one in the Bitwarden web app with access to the
install's project, and stores its access token on the machine:

```bash
mkdir -p ~/.config/bws && pbpaste > ~/.config/bws/access-token && chmod 600 ~/.config/bws/access-token
```

`BWS_ACCESS_TOKEN` in the environment works too, and wins over the file. The
project is `PROJECT=` on the make command (`BWS_PROJECT` for `make setup`), or
else the one project the token reaches whose name starts with `caddie`.

### Where each secret lands

The secret's name decides where it goes. The routing is
`portal/lib/vault.ts`:

| Vault secret | Lands in |
|---|---|
| `AGENT__<NAME>` | `harness/agent/.env`, as `<NAME>`. Agent runs get it; a scheduled command job gets it too, if the job names `<NAME>` in `commandEnv` |
| `ARTIFACTS_ORIGIN`, `ARTIFACTS_PASSWORD`, `ARTIFACTS_R2_ACCOUNT_ID`, `ARTIFACTS_R2_ACCESS_KEY_ID`, `ARTIFACTS_R2_SECRET_ACCESS_KEY` | Postgres, `app_settings` key `artifacts_config`: what Settings → Artifacts writes |
| `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET`, `LINEAR_WEBHOOK_SECRET` | Postgres, `app_settings` key `linear_config`: the OAuth app in Settings → Linear |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_SIGNING_SECRET`, `SLACK_CODE_CHANNEL_PROFILE` | Postgres, `app_settings` key `slack_config`: Settings → Slack |
| `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` | Postgres, `app_settings` key `langfuse_config`: Settings → Langfuse |
| `GITHUB_WEBHOOK_SECRET`, `GITHUB_WEBHOOK_REPOS`, `GITHUB_REVIEWER_BOTS` | Postgres, `app_settings` key `github_config`: Settings → GitHub |
| `PERSONA_MD` | `harness/agent/PERSONA.md` |
| `GOOGLE_TOKENS_JSON` | `harness/credentials/google-calendar-tokens.json` |
| `PRE_RUN` | `harness/agent/pre-run`, executable |
| any other `<NAME>` | `portal/.env.local`, as `<NAME>` |

A settings group is written whole or not at all, through the same validation as
its Settings page, so it needs every one of its required secrets and a reachable
Postgres. The optional ones are `SLACK_SIGNING_SECRET`,
`SLACK_CODE_CHANNEL_PROFILE`, `LANGFUSE_BASE_URL`, `GITHUB_WEBHOOK_REPOS` and
`GITHUB_REVIEWER_BOTS`.

These describe the machine, not the install, and never travel in either
direction: `POSTGRES_URL`, `REDIS_URL`, `WORKSPACE_DIR`, `PORTAL_URL`,
`LOCAL_RAG_ENTRY`, `GOOGLE_TOKENS_FILE`, `CLAUDE_BINARY`.

Not everything can be copied. Linear's *connection* is rotating OAuth tokens, so
it isn't in the vault: a person clicks **Connect** in Settings → Linear once per
install. The browser's logins (step 1) and the `gog` token in the keychain
(step 4) are per machine.

### Pull and push

```bash
make vault-pull                              # fill in what this machine is missing
make vault-pull FORCE=1                      # also take the vault's value where this machine differs
make vault-push PROJECT=caddie-<install>     # publish this machine's secrets
```

`DRY_RUN=1` on either reports what would change and writes nothing.

- **Pull** fills what's missing. An empty value, or one still at the template's
  placeholder, counts as missing. A value set differently here is kept, and
  named, unless `FORCE=1`. A commented `# NAME=` line from `.env.example` is
  filled in where it stands, so its comment stays beside it. `make setup` pulls
  whenever `bws` and a token are present; `SKIP_VAULT=1` stops it.
- **Push** publishes from an install that runs. It adds and changes secrets and
  never deletes one. It skips, and names, any `portal/.env.local` variable that
  `.env.example` doesn't document: a retired variable, or an agent token that
  belongs in `harness/agent/.env`. Given a `PROJECT` that doesn't exist, it
  creates it.

To publish an install that already runs, run `make vault-push
PROJECT=caddie-<install>` once. From then on a new machine is a token and `make
setup`.

**A project several installs share** holds only what every one of them
should have, so it is pushed by name: `make vault-push PROJECT=<project>
ONLY="NAME NAME …"`, with the vault names (`AGENT__<NAME>` for the agent's).
Never push it whole: that publishes one install's identity — its Slack app,
its Google account, its persona, `PUBLIC_URL` — and every other install's
next pull takes it, and then both answer the same messages. Each install
adds its own identity by hand, and `make doctor` names what's missing. The
ephemeral executor's `EXECUTOR_*` is never shared: the runner's image carries
the install's own persona and skills.

## 1. Host tools

```bash
brew install node tmux jq       # Node 22+; tmux keeps `make run` alive after the terminal closes; make doctor uses jq
corepack enable                 # pnpm at the version package.json pins
pnpm install
make agent-tools                # poppler + a Python venv with pypdf, so the agent can read PDFs
```

**The `claude` CLI** is the default runtime: unless a profile names another
one, every agent run is a `claude -p` subprocess. Install it and sign in once,
interactively — a person has to do this, since it opens a browser:

```bash
curl -fsSL https://claude.ai/install.sh | bash
claude        # then /login; the account you sign in with is billed for every run
```

A machine whose vault has `AGENT__CLAUDE_CODE_OAUTH_TOKEN` needs no sign-in:
the token lands in `harness/agent/.env` and every run authenticates with it.
Step 11 says what that token is and what it trades.

**`bws`**, the Bitwarden Secrets Manager CLI, is what pulls the install's
secrets from [the vault](#the-vault). It isn't in Homebrew: put the `bws`
binary from [github.com/bitwarden/sdk-sm/releases](https://github.com/bitwarden/sdk-sm/releases)
(the `bws-v*` releases) on `PATH`. Without it, `make setup` skips the vault and
every secret is entered by hand.

**The `opencode` CLI** is needed only if a profile names the `opencode`
runtime — compliant mode, where the model has to be served by a provider
cleared for student data. No sign-in; it reaches the provider with the Bedrock
keys in the harness's environment. See [RUNTIMES.md](./RUNTIMES.md).

```bash
curl -fsSL https://opencode.ai/install | bash
```

**Bun** is optional. Only the `notion` and `web-search` capabilities need it
(they launch their MCP servers with `bunx`); without it those two sit out.

```bash
curl -fsSL https://bun.sh/install | bash
```

**Google Chrome** is what the `browser` capability drives. Its MCP server,
Playwright MCP, comes with `pnpm install`, but it opens the installed Chrome
rather than a bundled browser, so without Chrome the agent has no browser.

```bash
brew install --cask google-chrome
```

The browser is headed: it opens a real window. So the macOS user running Caddie
has to stay logged in to the desktop. With the lid closed and the machine kept
awake (step 7), the window still opens. Its profile lives in
`harness/.browser-profile/` and keeps logins between runs. It starts empty on
a new machine, so the first time the agent needs a site behind a login, a
person signs in through that window.

The agent runs directly on this machine, not in a container, so any
command-line tool it reaches for from Bash has to be installed here.

## 2. Postgres and Redis

Postgres holds conversations, settings and the run ledger; Redis holds the
schedule queue and run locks. Both run as Homebrew services, which start at
login.

```bash
brew install postgresql@17 redis
brew services start postgresql@17
brew services start redis
createdb caddie
```

Homebrew's Postgres trusts local connections from your macOS user, so the URLs
need no password:

```bash
POSTGRES_URL=postgresql://<your macOS username>@localhost:5432/caddie
REDIS_URL=redis://localhost:6379
```

`make setup` does all of this and writes both URLs into `portal/.env.local`.
The empty database is enough. The portal creates its tables on first start;
there is no migration step.

Each install needs a database and a Redis of its own. A hosted Redis works as
well as a local one, but two installs pointed at the same one share a schedule
queue, so each fires the other's jobs.

## 3. Configure

```bash
cp portal/.env.example portal/.env.local
cp harness/agent/PERSONA.example.md harness/agent/PERSONA.md
```

`make setup` does both, and copies the persona template only when the vault had
no `PERSONA_MD`. From the vault, every `portal/.env.local` variable comes under
its own name, `harness/agent/.env` from `AGENT__<NAME>`, and `pre-run` from
`PRE_RUN`. The team roster is in Postgres, not the vault.

**`portal/.env.local`** — fill in the `REQUIRED` block: the two URLs above and
Google credentials (step 4). Everything else either has a
working default or is an optional feature that stays off until configured; the
file says which is which. Set `AGENT_NAME` to what the portal and alerts should
call the agent.

The **team roster** is who the agent trusts. An inbound sender whose email,
Slack id or Telegram id isn't on it is a guest, and guests are granted nothing,
so with an empty roster the agent boots and can't do anything for anyone. It
lives in Postgres, not `.env.local`: once the portal is running, its dashboard
asks for the owner (portal runs are attributed to them and failure alerts go to
them), and everyone else is added under **Settings → Team**. Without a browser:

```bash
make team-add NAME="Your Name" EMAIL="you@example.com,you@work.example.com"
```

The first member added is the owner. A member's id (a slug of the name unless
you give one) is fixed once added, because conversation history and
`config/team/<id>.md` refer to it.

**`harness/agent/PERSONA.md`** — who this agent is: its name, its role, whom it
serves, how it sounds. It comes first in the system prompt, ahead of
`harness/agent/SYSTEM.md`, which says how the agent works and is shared by every
install. A run refuses to start without a persona.

A new install starts with the shared core skills, a blank
`config/preferences.md` and no team profiles. Its own skills
(`harness/agent/.claude/skills/`) start empty; the agent writes them there when
a team member asks, and the directory is not tracked.

**`harness/agent/.env`** (optional) — API tokens the agent's own jobs use, as
`NAME=value` lines. Every team-tier run gets them as environment variables and
sees their names, never their values, in its context; guest runs get none. It's
read on each run, so adding a token needs no restart. Keep the portal's own
secrets in `.env.local`. Only what's put here reaches the agent.

**`harness/agent/pre-run`** (optional) — an executable that `make run` and
`make serve` run from the repo root before every start, for this install's own
steps, such as syncing its skills from an agent-config profile. Start from
`harness/agent/pre-run.example`. If it fails, the run warns and starts anyway.

## 4. Google (Calendar and Gmail)

Gmail is the agent's inbox and Calendar its calendar. The agent should have a
Google account of its own.

In [Google Cloud](https://console.cloud.google.com/apis/credentials) — a person
has to do this:

1. Enable the **Calendar** and **Gmail** APIs.
2. Configure the OAuth consent screen. On a Google Workspace domain, choose
   **Internal**. An **External** app left in *Testing* has its refresh tokens
   expire after seven days, which silently stops email and calendar a week after
   setup. A Workspace admin may also have to allow the app.
3. Create an OAuth client of type **Desktop app**, with
   `http://localhost:3456/oauth2callback` as an authorized redirect URI.

Put the client id and secret in `.env.local`, then authorize as the agent's
account:

```bash
make google-auth      # opens a browser; writes harness/credentials/ (gitignored)
```

From the vault, `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` fill
`.env.local`, and `GOOGLE_TOKENS_JSON` writes the token file. Google's refresh
token doesn't rotate, so a copy stays good on a new machine and `make
google-auth` isn't needed there.

**Optional: Sheets, Docs and Slides.** Enable the Sheets, Docs, Slides and
Drive APIs in the same project, then:

```bash
brew install openclaw/tap/gogcli
make gog-auth ACCOUNT=<the agent's Google account>   # token goes in the macOS keychain
```

and set `GOG_ACCOUNT` to the same address. The vault can carry `GOG_ACCOUNT`,
but not the keychain token, so `make gog-auth` runs once on every machine.

## 5. Check it runs

```bash
make smoke      # one run through the harness; needs no server, Postgres or Redis
make run        # portal on http://localhost:3000, inside tmux session "caddie"
```

`make smoke` loads `portal/.env.local` as the server does and reports any
capability whose credentials are unset as skipped rather than failing, so read
its output: a capability you expected and don't see means a variable didn't
land. `artifacts` and `linear` are the exception. Their credentials are in
Postgres, which a smoke run doesn't read, so they sit out of every smoke run;
`make doctor` and the portal's health report them. Then open the portal and
talk to the agent from **Conversations**.

## 6. Tailscale

Tailscale is how the install is reached from anywhere but this machine. `make
run` configures it on every start (see
[Network exposure](../README.md#network-exposure)): the full portal on `:8443`
to your tailnet only, and the webhook paths in `FUNNEL_PATHS` on `:443` to the
public internet through Funnel. Without Tailscale the portal still runs, on
localhost only, and no webhook can reach it.

### Install the daemon, not the app

```bash
brew install tailscale
sudo brew services start tailscale     # runs tailscaled as root, at boot
sudo tailscale up                      # prints a sign-in URL — a person opens it
```

Use the Homebrew formula run as a root service. The Tailscale app from the Mac
App Store or tailscale.com runs only while somebody is logged in to the desktop,
and an install with its lid closed usually has nobody logged in.

### Configure the tailnet

In the [Tailscale admin console](https://login.tailscale.com/admin) — a person
has to do this:

1. **DNS → MagicDNS**: on. **DNS → HTTPS Certificates**: on. Serve and Funnel
   both need them.
2. **Access controls**: grant Funnel. The policy file needs a `nodeAttrs` entry
   giving this machine the `funnel` attribute, for example:

   ```json
   "nodeAttrs": [{ "target": ["autogroup:member"], "attr": ["funnel"] }]
   ```

   If it is missing, `make expose` warns and links to the setting.
3. **Machines → this machine → Disable key expiry.** Node keys otherwise expire
   after 180 days, and the machine silently drops off the tailnet until somebody
   signs in on it again.

### Name the machine

The machine's Tailscale name is part of every URL the install has:
`https://<machine>.<tailnet>.ts.net`. Set it deliberately before pointing
anything at it, since renaming it later means updating `PUBLIC_URL` and
registering the Telegram webhook again.

```bash
sudo tailscale set --hostname=<machine>
```

### Which tailnet

A device reaches the portal only if it is on the same tailnet as the install.
Joining a second install to the tailnet you already use means one phone reaches
both. A separate tailnet keeps them apart, but then each device has to be
signed in to the right one.

### Expose and verify

On Linux, `tailscaled` takes serve and Funnel changes only from root or its
operator. Make the user that runs the portal the operator, once, or every
`make expose` step fails with "Access denied: serve config denied":

```bash
sudo tailscale set --operator=$USER
```

```bash
make expose               # also runs on every `make run`
tailscale serve status    # the Funnel paths on :443, the full portal on :8443 (tailnet only)
```

Then set `PUBLIC_URL=https://<machine>.<tailnet>.ts.net` in `.env.local`. It
turns on the middleware's host gate, which 404s every non-webhook route on the
public host as a second line behind Tailscale. Restart with `make run`.

## 7. Keep the laptop awake

An install on a laptop has to keep running with its lid closed.

```bash
make keep-awake       # sudo pmset -a disablesleep 1
make allow-sleep      # undo
```

This sets one system-wide flag that stops all sleep, idle and lid alike, and it
survives a reboot. The machine then runs on battery with its lid closed too, so
keep it on power, and don't put it in a bag while the flag is set: it will stay
awake and get hot.

`make keep-awake` is macOS only. On Linux, the equivalent is
`sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target`
plus `HandleLidSwitch=ignore` in `/etc/systemd/logind.conf`.

## 8. Channels

Each channel is optional and independent. Email works once step 4 is done. For
Telegram, see [TELEGRAM.md](TELEGRAM.md); it needs step 6 to be reachable. For
Slack, run `make slack-app` to get a link that creates the app, then see the
Slack section in [portal/README.md](../portal/README.md) for the rest; Slack
uses an outbound socket and needs no public URL.
Slack Code channels are covered in [SLACK-CODE.md](SLACK-CODE.md).

Linear is set up in **Settings → Linear**: the OAuth app's client ID and secret
and its webhook signing secret, then **Connect**, which a Linear admin does in
a browser. Its webhook and install redirect come in through Funnel, so it needs
step 6. From the vault, `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` and
`LINEAR_WEBHOOK_SECRET` fill in the app; Connect is still a person's click, once
per install.

GitHub is one webhook and its secret, and it makes a review comment on a
coding session's pull request — or a CI run failing on its branch — start a turn
of that session. Set the secret in **Settings → GitHub** (vault
`GITHUB_WEBHOOK_SECRET`) and register an **organization** webhook pointing at
`<PUBLIC_URL>/api/github/webhook` — org-level, so it covers every repo in the
org at once — with four events: pull request reviews, pull request review
comments, issue comments and workflow runs. It comes in through Funnel, so it
needs step 6, and creating it needs org admin. The whole of it, including the
reviewer's trust tier and the cap on CI fix loops, is
[GITHUB-WEBHOOK.md](GITHUB-WEBHOOK.md).

## 9. Optional: workspace search

Workspace search lets the agent search every conversation it has had and the
files in its workspace, locally, with nothing leaving the machine. Without it,
the agent sees only the recent turns of the current thread.

```bash
make rag-setup        # clones and builds mcp-local-rag beside this repo; prints LOCAL_RAG_ENTRY
```

Add the printed `LOCAL_RAG_ENTRY=…` line to `.env.local` and restart. On
startup the portal mirrors each conversation message into
`~/.caddie/conversations/` and indexes the workspace into `~/.caddie/.rag/`, then
keeps both current as runs write files. The agent reaches the index through the
`local-rag` capability (`query_documents`), and the `recall` skill says how to
use it. The first sync downloads an embedding model of about 90 MB; index status
shows in portal health. After an embedding-model change or a workspace move,
run `make rag-rebuild`.

## 10. Optional: publishing artifacts

The `artifacts` capability gives team-tier runs `publish_artifact`, which puts
files from a run's `artifacts/` directory on a password-protected link that
opens from any device. Until all five of its settings are saved, the capability
isn't mounted.

It needs the Worker from [artifacts/README.md](../artifacts/README.md) deployed,
with the `shared/` entry from `artifacts/src/artifacts.ts`. After that,
publishing uploads straight to R2 and needs no Worker deploy.

Generate a long random password and give it to the Worker. The same password
opens everything the agent publishes.

```bash
cd artifacts
openssl rand -base64 32                       # keep this for the settings below
pnpm exec wrangler secret put PW_SHARED       # paste it at the prompt
pnpm --filter @caddie/artifacts run deploy    # only if `shared/` isn't live yet
pnpm exec wrangler whoami                     # prints the account id
```

In the Cloudflare dashboard — a person has to do this — go to **R2** and create
an API token with **Object Read & Write** permission, limited to the
`caddie-artifacts` bucket.

In the portal, open **Settings → Artifacts** and enter:

- the origin the Worker serves, such as `https://artifacts.example.com`
- the `PW_SHARED` password
- the account ID from `wrangler whoami`
- the token's S3 credentials: the **Access Key ID** (32 hex characters) and
  **Secret Access Key** (64 hex characters) shown once when the token is
  created. Not the token value itself (`cfat_…`); R2's S3 API rejects that with
  a 400, and the form refuses it.

From the vault, the five `ARTIFACTS_*` secrets write these same settings,
validated the same way, so a machine that pulls them skips this form. The
Worker, its password and the R2 token are made once per install, not per
machine.

The launcher reads these at the start of every run, so saving needs no restart.
The password and the secret are never shown again; leave their fields blank to
keep the saved values. Until all five are saved, each run logs
`Capability "artifacts" unavailable this run — unset: …` with the `ARTIFACTS_*`
names it had no value for. The tool logs in and fetches each new link before
returning it, so a password that disagrees with `PW_SHARED` comes back as an
error, not a dead link.

## 11. Optional: the ephemeral executor (cloud runs)

Only needed on an install that places runs on the `ephemeral` executor
(`docs/EXECUTORS.md`). Deploying the runner is
[containers/README.md](../containers/README.md); two of its values are set
here, in `portal/.env.local`:

```
EXECUTOR_ENDPOINT=https://caddie-runner.<workers-subdomain>.workers.dev
EXECUTOR_TOKEN=<the same token the Worker holds>
```

**These two have to be in the portal's environment, not the agent's.** Choosing
an executor and posting the run is the portal's work, done before any agent
process exists (`ephemeralExecutor()` in `portal/lib/harness.ts` reads them
from `process.env`). `harness/agent/.env` is loaded *per run* and injected into
the run's subprocess, which is the thing being dispatched — so a token there
reaches the agent and never reaches the dispatcher. An install that put them
there would see every `ephemeral` run fail with "no ephemeral executor is
configured", correctly.

### The cloud lane's model credential

A container has no Claude login and no keychain, so a cloud run can't use the
interactive session this machine signed in with. To keep cloud runs on the
install's **subscription** rather than API billing, mint a long-lived
subscription token on this machine and give it to the portal:

```bash
claude setup-token                   # opens a browser; prints the token once
```

```
# portal/.env.local
CLAUDE_CODE_OAUTH_TOKEN=<the token>
```

- It is a **one-year** token, subscription-scoped, and it does not refresh
  itself. Renewing it is a calendar item, not an automatic thing.
- Either file works, and the choice is about **local** runs, not cloud ones:
  - `portal/.env.local` — cloud runs use the token, runs on this machine keep
    using the stored login. The runtime's env allowlist refuses to pass this
    name from the host environment into a run, precisely so lending the
    subscription to the cloud lane doesn't move local runs onto a credential
    that expires in a year and never refreshes.
  - `harness/agent/.env` — one credential for everything. The agent's `.env` is
    injected as `additionalEnv`, which is deliberately *not* filtered, and the
    token outranks the stored login, so local runs authenticate with it too.
    The right choice for a headless orchestrator with no interactive login; a
    deliberate trade on a machine that has one.
  - In the vault, the first is `CLAUDE_CODE_OAUTH_TOKEN` and the second
    `AGENT__CLAUDE_CODE_OAUTH_TOKEN`.
- Don't also set `ANTHROPIC_API_KEY`. Claude Code ranks the key above the
  subscription token and uses it whenever it is set, so a cloud run would bill
  the API while the install believed otherwise. `harness/secrets.json` declares
  that conflict and withholds the key, but the tidier fix is not to hold both.
- It is listed in `harness/secrets.json`, which is what lets it leave this
  machine at all. Everything unlisted stays here.

## Moving an install to a new machine

The vault carries secrets and settings, not the install's state. That is the
Postgres database (conversations, the team roster, settings including the
Linear connection, the run ledger), the workspace at `~/.caddie/`, and the
recurring schedules, which live in Redis. Stop the old machine first: two
machines running one install both answer every message.

```bash
# old machine, with the portal stopped
pg_dump -Fc -h localhost caddie > caddie.dump
redis-cli save                      # writes dump.rdb; redis-cli config get dir says where

# new machine, after make setup
pg_restore -h localhost -d caddie --clean --if-exists caddie.dump
rsync -a old-machine:.caddie/ ~/.caddie/
```

Put `dump.rdb` in the new machine's Redis directory while its Redis is stopped
(`brew services stop redis`, copy, start again). Copy
`harness/agent/.claude/skills/` as well, unless `pre-run` syncs it.

What can't move has to be redone by a person: the browser's logins in
`harness/.browser-profile/`, `make gog-auth`, and the Tailscale sign-in (step
6). Give the new machine the old one's Tailscale name, after removing the old
one from the tailnet, and `PUBLIC_URL` and every webhook keep working;
otherwise `make doctor` flags `PUBLIC_URL` and the webhooks need pointing at
the new name.

## The host's own Claude configuration

Agent runs are `claude` processes running as your macOS user, so they read
that user's `~/.claude/` — settings, user-level skills, plugins, hooks — as an
interactive session would. The harness keeps out the host's MCP servers
(`--strict-mcp-config`) and nothing else. On a machine where you also use
Claude Code yourself, what you configure for yourself applies to the agent too.

To keep the two apart, run the install under a macOS user of its own. The
`containers/` scaffolding is for the ephemeral executor's runs, not for the
orchestrator itself.
