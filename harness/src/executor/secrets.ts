/**
 * Secret Provisioning
 *
 * How a run's environment is assembled, and which parts of it may leave the
 * orchestrator machine.
 *
 * On `persistent` this is the behaviour it has always been: the agent's own
 * `.env` goes into the run's subprocess environment, and capability `${VAR}`
 * references resolve from the host's environment. The machine holds the
 * secrets; the run is on the machine.
 *
 * On `ephemeral` the run executes somewhere else, so an environment has to be
 * *built and shipped* rather than inherited. That is this module. It is
 * default-deny: a secret reaches a container only if `harness/secrets.json`
 * names it and says why, and a capability that references anything else
 * refuses placement (see placement.ts) rather than mounting in a container
 * with a blank credential.
 *
 * The decision this encodes — and the reason it's a policy file rather than a
 * list in code — is that porting a secret to cloud runs should be a deliberate
 * act with a written reason, not a side effect of adding a capability.
 */

import { readFile } from "fs/promises";
import { resolve } from "path";
import { parseEnv } from "util";
import type { ExecutorClass } from "./types.js";

/** The policy file, at the harness root. Committed; names and reasons only. */
export const SECRET_POLICY_FILE = "secrets.json";

/**
 * The install's own additions to that policy, beside it and untracked.
 *
 * `secrets.json` is shared by every install, so it can only name the secrets
 * every install has — model credentials and a git token. An install with its
 * own integration had no way to port that secret to its cloud runs except by
 * editing a committed file, which means carrying a local diff on a repo that
 * upgrades by `git pull` and re-resolving it on every upgrade. In practice that
 * means the secret never travels and the capability that needs it is refused
 * ephemeral placement forever.
 *
 * So the policy is the committed file plus this one. Same shape, same
 * default-deny, same requirement that every exported name state why — an
 * overlay is a shorter list, not a weaker one. It holds names and reasons only,
 * exactly like the file it extends; the values stay in `harness/agent/.env`.
 */
export const SECRET_POLICY_LOCAL_FILE = "secrets.local.json";

/**
 * The agent's own secrets: API tokens its jobs use, as `NAME=value` lines in
 * the agent directory. Not tracked (gitignored by `.env*`), and kept apart from
 * the portal's `.env.local` so the agent's environment holds only what was put
 * there on purpose. Read on every run, so a new token needs no restart.
 */
export const SECRETS_FILE = ".env";

export interface SecretPolicy {
  /** Name -> why it may leave the machine. Everything else is host-only. */
  exportable: Record<string, string>;
  /**
   * Loser -> winner. Two exportable names that must not travel together,
   * because the tool that reads them has its own precedence and would pick the
   * one the install didn't mean. The only case today is model credentials:
   * Claude Code ranks `ANTHROPIC_API_KEY` above `CLAUDE_CODE_OAUTH_TOKEN` and
   * in `-p` mode uses the key whenever it is set, so an install that lends its
   * subscription to cloud runs and *also* happens to hold an API key would
   * bill the API and never be told. The loser is withheld, with the reason
   * logged.
   */
  conflicts: Record<string, string>;
  /**
   * Names that are not secrets: paths and endpoints the harness computes per
   * run and supplies on whichever machine the run lands on. Listed so a
   * capability referencing one isn't mistaken for one that needs a credential.
   */
  harnessProvided: string[];
}

/**
 * Where a value is allowed to be.
 *
 * - `exportable` — may be shipped to an ephemeral executor.
 * - `harness` — not a secret; the harness supplies it on any executor.
 * - `host` — stays on the orchestrator. The default for anything unlisted.
 */
export type SecretScope = "exportable" | "harness" | "host";

/** Nothing leaves. What an unreadable or absent policy file means. */
export const DENY_ALL_POLICY: SecretPolicy = {
  exportable: {},
  conflicts: {},
  harnessProvided: [],
};

/** One policy file's contents, or why it isn't there. */
type PolicyRead =
  | { found: true; obj: Partial<SecretPolicy> }
  | { found: false; absent: boolean; why: string };

async function readPolicyFile(path: string): Promise<PolicyRead> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    const absent = (err as NodeJS.ErrnoException)?.code === "ENOENT";
    return { found: false, absent, why: err instanceof Error ? err.message : String(err) };
  }
  try {
    return { found: true, obj: (JSON.parse(text) ?? {}) as Partial<SecretPolicy> };
  } catch (err) {
    // Present but unparseable is never "absent": somebody meant to say
    // something here and the file doesn't say it.
    return {
      found: false,
      absent: false,
      why: err instanceof Error ? err.message : String(err),
    };
  }
}

/** The `name -> reason` entries of one `exportable` block that are usable. */
function readExportable(obj: Partial<SecretPolicy>, file: string): Record<string, string> {
  const exportable: Record<string, string> = {};
  for (const [name, reason] of Object.entries(obj.exportable ?? {})) {
    // A stated reason is the whole discipline of this file: the point of
    // porting a secret being one line is that the line says why. An entry
    // without one is dropped rather than honoured, because an export nobody
    // can account for is the thing the file exists to prevent.
    if (typeof reason === "string" && reason.trim().length > 0) {
      exportable[name] = reason;
      continue;
    }
    console.warn(
      `[Secrets] ${file} lists ${name} with no stated reason — not exporting it. ` +
        `Give it one sentence saying what a cloud run needs it for.`
    );
  }
  return exportable;
}

function readConflicts(obj: Partial<SecretPolicy>): Record<string, string> {
  const conflicts: Record<string, string> = {};
  for (const [loser, winner] of Object.entries(obj.conflicts ?? {})) {
    if (typeof winner === "string") conflicts[loser] = winner;
  }
  return conflicts;
}

/**
 * Read the export policy: `harness/secrets.json`, plus this install's
 * `harness/secrets.local.json` if it has one.
 *
 * A missing or malformed policy file is deny-all, not allow-all: the failure
 * mode of a typo in this file is "cloud runs can't start", never "the install's
 * Google credentials went to a container". That holds for the overlay too — an
 * overlay that is *absent* is the normal case and means "no local additions",
 * but one that exists and can't be read is a deny-all with the reason logged.
 * Falling back to the committed policy there would be the worst of the three
 * outcomes: the install's own secret quietly stops travelling, every cloud run
 * keeps working, and nothing anybody reads says why.
 *
 * The overlay may add to `exportable` and `conflicts`, and may restate a
 * committed name's reason. It may **not** add to `harnessProvided`, which is
 * also an export path (see `secretScope`) but a bare list of names with no
 * reason attached. Everything an install exports goes through the one door
 * that makes it say why.
 */
export async function loadSecretPolicy(harnessRoot: string): Promise<SecretPolicy> {
  const base = await readPolicyFile(resolve(harnessRoot, SECRET_POLICY_FILE));
  if (!base.found) {
    console.warn(
      `[Secrets] Couldn't read ${SECRET_POLICY_FILE} (${base.why}) — ` +
        `treating every value as host-only.`
    );
    return DENY_ALL_POLICY;
  }

  const policy: SecretPolicy = {
    exportable: readExportable(base.obj, SECRET_POLICY_FILE),
    conflicts: readConflicts(base.obj),
    harnessProvided: (base.obj.harnessProvided ?? []).filter((n) => typeof n === "string"),
  };

  const local = await readPolicyFile(resolve(harnessRoot, SECRET_POLICY_LOCAL_FILE));
  if (!local.found) {
    if (local.absent) return policy;
    console.warn(
      `[Secrets] ${SECRET_POLICY_LOCAL_FILE} is there but unusable (${local.why}) — ` +
        `treating every value as host-only rather than silently ignoring this ` +
        `install's additions.`
    );
    return DENY_ALL_POLICY;
  }

  if (local.obj.harnessProvided?.length) {
    console.warn(
      `[Secrets] ${SECRET_POLICY_LOCAL_FILE} sets harnessProvided, which an install ` +
        `doesn't supply — ignoring it. Put the name in exportable, with a reason.`
    );
  }

  return {
    ...policy,
    exportable: {
      ...policy.exportable,
      ...readExportable(local.obj, SECRET_POLICY_LOCAL_FILE),
    },
    conflicts: { ...policy.conflicts, ...readConflicts(local.obj) },
  };
}

/**
 * Names the runner owns that `secrets.json` doesn't list: its own bearer
 * token, the control broker's address, and `GITHUB_TOKEN` — which nothing in the
 * install sets any more (the token is `GH_TOKEN`), but which `gh` and git
 * tooling still honour, so it stays reserved —
 * plus the model credentials and git token, so the floor holds even when the
 * policy file can't be read. Kept in step with the same list in
 * containers/dev-env/dev-env.mjs, which can't import this.
 */
export const HARNESS_OWNED_FLOOR: readonly string[] = [
  "EXECUTOR_TOKEN",
  "CADDIE_CONTROL_URL",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY",
];

/**
 * The harness's own names, which a repo's `.caddie/dev-env.json` `secrets` may
 * never pass to the app it previews: the **committed** policy's `exportable`
 * and `harnessProvided`, plus `HARNESS_OWNED_FLOOR`. Not the overlay —
 * `secrets.local.json` is where an install adds the secrets a repo *should*
 * name (staging keys for the app under work), so reading it here would refuse
 * exactly the names the feature exists for. See docs/DEV-ENV.md § Secrets.
 */
export async function harnessOwnedNames(harnessRoot: string): Promise<Set<string>> {
  const names = new Set(HARNESS_OWNED_FLOOR);
  const base = await readPolicyFile(resolve(harnessRoot, SECRET_POLICY_FILE));
  if (!base.found) {
    console.warn(
      `[Secrets] Couldn't read ${SECRET_POLICY_FILE} (${base.why}) — ` +
        `refusing only the built-in harness names in a repo's dev-env secrets.`
    );
    return names;
  }
  for (const name of Object.keys(base.obj.exportable ?? {})) names.add(name);
  for (const name of base.obj.harnessProvided ?? []) if (typeof name === "string") names.add(name);
  return names;
}

/** Where one named value is allowed to be. Unlisted names are host-only. */
export function secretScope(name: string, policy: SecretPolicy): SecretScope {
  if (name in policy.exportable) return "exportable";
  if (policy.harnessProvided.includes(name)) return "harness";
  return "host";
}

/** The agent's `.env`, or `{}` if it has none. */
export async function loadAgentSecrets(agentDir: string): Promise<Record<string, string>> {
  try {
    const content = await readFile(resolve(agentDir, SECRETS_FILE), "utf-8");
    return parseEnv(content) as Record<string, string>;
  } catch {
    return {}; // No secrets file
  }
}

export interface ProvisionQuery {
  /** Where the run will execute. */
  executor: ExecutorClass;
  /** The install's secrets (the agent's `.env`, and anything else the caller holds). */
  secrets: Record<string, string>;
  /** The export policy. */
  policy: SecretPolicy;
  /**
   * Per-run values the dispatcher mints rather than reads from the install —
   * a scoped git token, a run callback token. Always provisioned: they exist
   * for this one run and are not install secrets, so the policy doesn't gate
   * them.
   */
  perRun?: Record<string, string>;
}

export interface ProvisionedEnv {
  /** The environment to give the run. */
  env: Record<string, string>;
  /** Secret names deliberately left behind, with the reason they can't travel. */
  withheld: string[];
}

/**
 * Build the environment for a run.
 *
 * `persistent` gets the install's secrets as it always has — the run is on the
 * machine that owns them, so withholding anything here would only break
 * capabilities for no gain.
 *
 * `ephemeral` gets the policy's intersection plus the per-run values, and
 * nothing else. The withheld names are returned (not thrown) so the dispatcher
 * can log exactly what a cloud run is missing: that log is the thing that makes
 * "why didn't the agent have Notion in that run?" answerable.
 */
export function provisionRunEnv(query: ProvisionQuery): ProvisionedEnv {
  const { executor, secrets, policy, perRun = {} } = query;

  if (executor === "persistent") {
    return { env: { ...secrets, ...perRun }, withheld: [] };
  }

  const env: Record<string, string> = {};
  const withheld: string[] = [];
  for (const [name, value] of Object.entries(secrets)) {
    if (secretScope(name, policy) === "host") withheld.push(name);
    else env[name] = value;
  }

  // Resolve the policy's conflicts last, over the merged environment: a
  // per-run value can be the winner too (a brokered model credential, say).
  const merged = { ...env, ...perRun };
  for (const [loser, winner] of Object.entries(policy.conflicts)) {
    if (merged[loser] === undefined || merged[winner] === undefined) continue;
    delete merged[loser];
    withheld.push(loser);
    console.warn(
      `[Secrets] Withholding ${loser} from this run: ${winner} is also set, ` +
        `and ${loser} would take precedence over it. See harness/secrets.json.`
    );
  }

  return { env: merged, withheld: withheld.sort() };
}

/**
 * The `${VAR}` names a capability declaration references, across its command,
 * args and env. Used by placement: a capability that needs a host-only value is
 * unplaceable on an ephemeral executor, and saying so before the run beats
 * mounting it with an empty credential.
 *
 * Deliberately a string scan of the declaration rather than a typed walk — the
 * declaration format is JSON the resolver interpolates, and a new field that
 * takes a `${VAR}` should be covered the day it's added, not the day someone
 * remembers to update this.
 */
export function declaredEnvRefs(declaration: unknown): string[] {
  const names = new Set<string>();
  const pattern = /\$\{([^}]+)\}/g;
  for (const match of JSON.stringify(declaration ?? {}).matchAll(pattern)) {
    names.add(match[1]);
  }
  return [...names];
}

/**
 * The names from a capability declaration that can't leave the machine.
 * Empty for nearly every capability — most reference no `${VAR}` at all, or
 * only harness-provided paths.
 */
export function hostOnlyRefs(declaration: unknown, policy: SecretPolicy): string[] {
  return declaredEnvRefs(declaration)
    .filter((name) => secretScope(name, policy) === "host")
    .sort();
}
