# Runtimes

A **runtime** is the agent loop a run executes in: the CLI the harness spawns,
the model endpoint it talks to, and the mechanism that enforces the run's tool
access. It is `AgentRuntime` in `harness/src/runtime/types.ts` — a `name` and
an `execute(AgentRuntimeInput)` — and `createRuntime()` in
`harness/src/runtime/factory.ts` builds one from a `RuntimeConfig`.

There are two:

| Runtime | CLI | Model | Used by |
|---|---|---|---|
| `claude-code` (default) | `claude -p` | Anthropic's API | every run that doesn't say otherwise |
| `opencode` | `opencode run` | a provider cleared for student data | a profile that names it |

A runtime is not an executor: it says which agent loop and model provider a run
uses, not which machine it runs on. For that, see
[EXECUTORS.md](EXECUTORS.md).

The runtime is chosen **per run**, not per install: `AgentProfile.runtime` (or
`AgentConfig.runtime`) names one, and the launcher builds it through the
`runtimeFor` factory it was given. A run that names nothing gets the process's
default runtime. The install-wide `AGENT_RUNTIME` env var is a fallback for the
default only.

## Why there is a second one

Matilda's allowance to let a coding agent read student data belongs to the
**model provider**, not to the tool: `MatildaAI/matilda` →
`docs/ENGINEERING.md#coding-agents-and-student-data`. Two subprocessors are
cleared — Amazon Bedrock under Matilda's AWS account, and Fireworks — and
Claude Code on Anthropic's own API is not one of them. So a run that will touch
student data has to execute somewhere else, which means a different CLI, a
different model endpoint and different credentials. That is a runtime.

"Compliant mode" is not the CLI swap, though. The allowance rests on the
provider, the model ids, the account's retention settings and `share` being
off — **and** on the run's capabilities, because a compliant model with
`notion`, `google-gmail` and `linear` mounted is still non-compliant data
egress. A compliant run is therefore a *profile*: a runtime, a model endpoint,
and a reviewed capability set, bundled.

## The opencode runtime

`harness/src/runtime/opencode.ts`. Its own doc comment is the detailed account;
what matters from outside it:

**The config is passed through the environment, not a file.** opencode normally
reads `opencode.json` from the working directory and upward, plus the host
user's `~/.config/opencode`. The working directory of a run is the **agent's
own workspace**, which the agent can write to — so a file-based config would
let a run configure its own next run's provider. Instead the runtime builds the
config per run and hands it over as `OPENCODE_CONFIG_CONTENT`, which opencode
layers above every config file, and switches discovery off:
`OPENCODE_CONFIG_PROJECT_DISABLE` for the workspace and its ancestors,
`OPENCODE_CONFIG_DIR` pointed at a harness-owned directory to displace
`~/.config/opencode`. Only a root-owned system directory still applies.

**Every run gets a private server.** `opencode run` attaches to an
already-running background opencode server when it finds one, and that server
carries whoever started it's config — a "compliant" run would execute on
whatever provider *that* was built for. `--standalone` is passed on every run.

**Tool access is default-deny.** Claude Code enforces `harness/permissions.json`
with `--tools ""` and `--disallowedTools`. opencode has neither; its mechanism
is an ordered `permissions` ruleset where the **last** matching rule wins. The
runtime builds it as: deny everything, then allow the built-in tools unless
`base-tools` is denied, then allow the tools of each server the launcher
actually mounted, then deny each individually disallowed tool last. Two
consequences worth knowing:

- Tool names differ. A capability's `disallowedTools` are Claude Code names
  (`mcp__local-rag__delete_file`); opencode calls the same tool
  `local-rag_delete_file`. `opencodeToolAction()` translates, and **throws for
  a name it has no mapping for** — the run is refused rather than executed with
  a tool the policy says is denied.
- MCP servers are mounted with `codemode: false`. opencode's default reaches a
  server's tools through a single code-execution tool, which no per-tool rule
  can name; direct tools are what make the ruleset enforceable at all.
- A **hosted** server is mounted as `type: "remote"` with `oauth: false`.
  opencode auto-detects OAuth on a 401 and starts a dynamic client
  registration flow; a headless run can't complete one, so a rejected token
  would hang rather than fail. Claude Code's counterpart is `type: "http"`,
  written explicitly because a typeless entry with a `url` is skipped. Both
  carry the credential already substituted — see
  [Transports](#mcp-transports) below.
- The run's **command policy** (`commandPolicyFor`, see
  [PERMISSIONS.md](./PERMISSIONS.md#command-policy)) is appended as `shell`
  rules with a command pattern as the resource, ordered to reproduce Claude
  Code's precedence — deny beats allow beats ask — against opencode's
  last-match-wins walk. **`ask` becomes `deny` here**: this runtime launches
  with `--auto`, so there is no prompt and no escalate/approve/resume loop to
  carry an `ask` back to a human, and reading it as an allow would be the one
  outcome the policy never intends. A command policy rule that isn't a Bash rule
  refuses the run, for the same reason an unmappable tool name does.

**A run it cannot carry out as described is refused**, not downgraded. No model
named, Chrome asked for, Bedrock credentials not all set, a denied tool it
can't express — each fails the run with a clear error, so the problem surfaces
on the profile's first run rather than on the one that mattered.

### What a compliant run does not get

- **Structured output.** opencode has no `--json-schema`. A run whose agent
  declares an `outputSchema` still executes and returns `output: null`, with a
  warning. Nothing claims to have validated anything.
- **Chrome.** No analogue of `--chrome`; a profile has to declare the `browser`
  capability off.
- **Trace hooks and the turn-limit warning.** Both reach Claude Code through
  its settings file. The equivalent is opencode's plugin model and isn't
  implemented, so a compliant run is not traced the way an ordinary one is.

### Credentials

Bedrock's keys are the `inference-default` IAM user's, whose policy permits
only `us.` inference profiles. The runtime reads `BEDROCK_ACCESS_KEY_ID`,
`BEDROCK_SECRET_ACCESS_KEY` and `BEDROCK_REGION` from the harness process
environment and maps them onto the `AWS_*` names opencode reads, as
`matilda/scripts/opencode.sh` does for a developer's session. It blanks
`AWS_PROFILE` and `AWS_SESSION_TOKEN`, either of which would make the AWS SDK
sign as another identity.

Those names are set **after** the agent's own secrets (`harness/agent/.env`),
on purpose: an agent that holds `AWS_*` keys for its own commands must not have
them become the credentials its inference is billed to and logged under.

The subprocess also inherits a narrower environment than a Claude Code run:
`opencodeBaseEnv()` is the same allowlist minus `ANTHROPIC_*` and `CLAUDE_*`,
so a misconfigured profile fails to reach Anthropic rather than quietly
reaching it. `enabled_providers` in the config is the actual confinement; this
is defence in depth.

### Prerequisite

The `opencode` CLI has to be installed for a profile that names this runtime:

```bash
curl -fsSL https://opencode.ai/install | bash
```

No sign-in: the providers are reached with the keys above, not with an opencode
account.

## The `compliant` profile

`harness/agent/agent.json` carries one, and it is what a compliant run selects.
A profile bundles the three things the allowance rests on — the runtime, the
model endpoint and the capability set:

```jsonc
{
  "compliant": {
    // Each capability decided on its own merits rather than inherited: a
    // cleared model with mail and Notion mounted is still non-compliant
    // egress. What survives is egress, google-calendar, email-team, reply,
    // introspect, local-rag, purge.
    "removeCapabilities": ["notion", "google-gmail", "email", "browser", "linear", "artifacts"],
    "enableChrome": false,
    "runtime": {
      "type": "opencode",
      "options": {
        "model": "amazon-bedrock/us.anthropic.claude-sonnet-5-5",
        // Titles and summaries go to this one, so the allowance covers it too.
        "smallModel": "amazon-bedrock/us.zai.glm-5.3",
        "enabledProviders": ["amazon-bedrock"],
        "provider": {
          "amazon-bedrock": {
            "options": { "region": "us-east-1" },
            // `us.` inference profiles only — never `global.`, and no Fable
            // model, which Bedrock would have to retain inputs for.
            "whitelist": [
              "us.anthropic.claude-sonnet-5-5",
              "us.anthropic.claude-haiku-5-5",
              "us.zai.glm-5.3"
            ]
          }
        }
      }
    }
  }
}
```

`reply` is the capability to keep whatever else goes: an inbound run without it
executes and then says nothing. `browser` has to be off — the runtime has no
analogue of `--chrome` and refuses a run that asks for it.

The capability set is a judgement call, not a derivation, and the ones left in
are worth re-reading before the first real run: `egress` can post to Slack,
`google-calendar` reads the calendar, `email-team` sends mail. Each is a path
out of the run, so each belongs in the set only if a compliant run genuinely
needs it. Narrow it by adding to `removeCapabilities`.

`agent.json` is per install, so an install that has no Bedrock keys and no
`opencode` binary still parses this fine — the profile fails only when a run
selects it.

## Related

- [PERMISSIONS.md](./PERMISSIONS.md) — the policy both runtimes enforce
- [SETUP.md](./SETUP.md) — installing the CLIs
- `harness/src/runtime/opencode.ts` — the implementation and its reasoning

## MCP transports

A capability's server is one of two kinds, declared in its JSON and carried
through `MCPServerConfig`:

| Kind | Declared | Claude Code | opencode |
|---|---|---|---|
| local | `command`, `args`, `env` | `type: "stdio"` | `type: "local"`, `command` as an array, `environment` |
| hosted | `transport: "http"`, `url`, `headers` | `type: "http"` | `type: "remote"`, `oauth: false` |

**A hosted server is never wrapped in a local proxy process.** `mcp-remote` and
its kin exist to give an OAuth-negotiating local endpoint to clients that can't
speak remote MCP; both runtimes here can. Putting one in front of Linear's
hosted server is what produced MAT-169: the proxy's OAuth fallback cannot
complete in a headless run, so it sat in the handshake until the 30s connect
timeout and the capability went absent — and an absent capability is
indistinguishable from one that was never configured.

Two consequences worth keeping:

- **`${VAR}` is resolved by the harness, not the runtime.** Claude Code
  expands a denylisted credential variable to empty inside a remote `url` or
  `headers`; the resolver substitutes first and *skips* a capability whose
  credential is unset, so the choice is between a mounted capability and no
  capability, never a blank bearer token.
- **The launcher's `CADDIE_*` variables only reach local servers.** A hosted
  server has no environment on this machine. The workspace path, trust tier
  and roster are for the tool processes the harness itself ships.
- **The health check differs too.** A local server is spawned and watched for
  an immediate crash; a hosted one gets a real JSON-RPC `initialize` with the
  run's credential (`portal/lib/mcp-http-probe.ts`), because "a process stayed
  alive" said `ok` for a capability that could not connect.

## A capability that fails to connect

A capability is in one of three states for a run, and the agent has to be able
to tell them apart:

| State | How it arises | What the run is told |
|---|---|---|
| not configured | its credential is unset, so the resolver skips it (`capabilityVars()` in `portal/lib/harness.ts` leaves Linear unset without a token) | nothing — "it isn't set up" is the true answer |
| mounted | the normal case | nothing |
| **configured but failed** | the credential is there and the server doesn't connect: timeout, rejected token, endpoint down, process exit | a run-context line: ``Capability `linear` is configured but failed to connect: <reason>`` |

Before MAT-169 the third state was silent: the tools were simply absent, an
empty tool search read exactly like the first state, and the agent told people
an integration wasn't set up when it had timed out.

Where it is detected (`harness/src/capability/mcp-preflight.ts`):

- **Hosted servers are probed by the launcher before the run starts** — the
  same authenticated `initialize` as the portal's health check, 10s deadline,
  all in parallel. A failure goes in the run context (or, on a resumed run,
  which gets no run context, ahead of the message), and the server is **not
  mounted**, so what the agent is told and what it has agree and the engine
  doesn't spend its own 30s timeout on a server that just refused the same
  handshake.
- **Everything else comes from the engine's own report.** Neither engine says
  anything before startup: the Claude Code CLI connects its servers once it has
  the first message and reports each one's status in its `init` event (a status
  word, not a reason), by which time the prompt carrying the run context is
  already sent. The live session reads that event (`mcpFailuresOf` in
  `claude-code-session.ts`); a failure is recorded on the turn's result and
  told to the agent at the start of its next turn. Local servers aren't
  preflighted because probing one means spawning it twice, and some are heavy
  or stateful (`local-rag` loads a model and opens its DB, `browser` takes a
  persistent profile). opencode's `run` reports no MCP status at all, and the
  one-shot Claude Code path (`--output-format json`) emits no `init` event, so
  on those paths only the preflight applies.

Either way the failures come back on `AgentResult.capabilityFailures`, and the
portal puts them on the run's Langfuse trace (`completeTrace`) with the reason.
