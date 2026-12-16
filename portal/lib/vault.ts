/**
 * Where each secret in an install's vault goes. Pure logic for
 * scripts/vault.ts, which does the Bitwarden, file and Postgres I/O.
 *
 * An install keeps its secrets in one Bitwarden Secrets Manager project, one
 * secret per value. The secret's name says where it lands on the machine:
 *
 *   AGENT__<NAME>                    harness/agent/.env, as <NAME>
 *   SETTINGS (below): ARTIFACTS_*,   the portal's app_settings, in Postgres
 *     LINEAR_*, SLACK_*, LANGFUSE_*,
 *     GITHUB_WEBHOOK_*
 *   PERSONA_MD, GOOGLE_TOKENS_JSON,  a file (FILES below)
 *     PRE_RUN
 *   anything else, <NAME>            portal/.env.local, as <NAME>
 *
 * Variables that describe the machine rather than the install — where its
 * Postgres is, where the workspace lives — never travel either way.
 */

/** Describe this machine, not the install. Never pushed, never pulled. */
export const PER_MACHINE = new Set([
  "POSTGRES_URL",
  "REDIS_URL",
  "WORKSPACE_DIR",
  "PORTAL_URL",
  "LOCAL_RAG_ENTRY",
  "GOOGLE_TOKENS_FILE",
  "CLAUDE_BINARY",
]);

export const AGENT_PREFIX = "AGENT__";

/**
 * Settings the portal keeps in app_settings rather than the environment, by
 * vault name. Each group is written whole or not at all, through the same
 * validation as the Settings page; a field the Settings page marks optional
 * may be absent from the vault.
 */
export const SETTINGS: Record<string, Record<string, string>> = {
  artifacts_config: {
    ARTIFACTS_ORIGIN: "origin",
    ARTIFACTS_PASSWORD: "password",
    ARTIFACTS_R2_ACCOUNT_ID: "accountId",
    ARTIFACTS_R2_ACCESS_KEY_ID: "accessKeyId",
    ARTIFACTS_R2_SECRET_ACCESS_KEY: "secretAccessKey",
  },
  // The OAuth app only. The installation (its rotating tokens) comes from
  // Connect in Settings → Linear and can't be copied between machines.
  linear_config: {
    LINEAR_CLIENT_ID: "clientId",
    LINEAR_CLIENT_SECRET: "clientSecret",
    LINEAR_WEBHOOK_SECRET: "webhookSecret",
  },
  // lib/slack-settings.ts. SLACK_SIGNING_SECRET and SLACK_CODE_CHANNEL_PROFILE are optional.
  slack_config: {
    SLACK_BOT_TOKEN: "botToken",
    SLACK_APP_TOKEN: "appToken",
    SLACK_SIGNING_SECRET: "signingSecret",
    SLACK_CODE_CHANNEL_PROFILE: "codeChannelProfile",
  },
  // lib/langfuse-settings.ts. LANGFUSE_BASE_URL is optional.
  langfuse_config: {
    LANGFUSE_PUBLIC_KEY: "publicKey",
    LANGFUSE_SECRET_KEY: "secretKey",
    LANGFUSE_BASE_URL: "baseUrl",
  },
  // lib/github-settings.ts. GITHUB_WEBHOOK_REPOS and GITHUB_REVIEWER_BOTS are optional. The API
  // token isn't here: it is AGENT__GH_TOKEN, which runs use too; lib/github.ts reads it from there.
  github_config: {
    GITHUB_WEBHOOK_SECRET: "webhookSecret",
    GITHUB_WEBHOOK_REPOS: "webhookRepos",
    GITHUB_REVIEWER_BOTS: "reviewerBots",
  },
};

/** Whole files, by vault name. Paths are relative to the repo root. */
export const FILES: Record<string, { path: string; mode: number }> = {
  PERSONA_MD: { path: "harness/agent/PERSONA.md", mode: 0o644 },
  // Google's refresh token doesn't rotate, so a copy stays good on a new
  // machine and `make google-auth` (a browser consent) isn't needed there.
  GOOGLE_TOKENS_JSON: { path: "harness/credentials/google-calendar-tokens.json", mode: 0o600 },
  PRE_RUN: { path: "harness/agent/pre-run", mode: 0o755 },
  // Which of this install's secrets may reach a container. Routed because a
  // new machine that has the secrets but not this file exports none of them:
  // every cloud run keeps working, on the committed policy, and the install's
  // own integrations go quietly missing from them.
  SECRETS_LOCAL_JSON: { path: "harness/secrets.local.json", mode: 0o644 },
};

export type Route =
  | { kind: "portal-env"; name: string }
  | { kind: "agent-env"; name: string }
  | { kind: "setting"; key: string; field: string }
  | { kind: "file"; path: string; mode: number }
  | { kind: "per-machine"; name: string }
  | { kind: "invalid" };

const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;

export function routeOf(vaultName: string): Route {
  if (vaultName.startsWith(AGENT_PREFIX)) {
    const name = vaultName.slice(AGENT_PREFIX.length);
    return ENV_NAME.test(name) ? { kind: "agent-env", name } : { kind: "invalid" };
  }
  for (const [key, fields] of Object.entries(SETTINGS)) {
    if (vaultName in fields) return { kind: "setting", key, field: fields[vaultName] };
  }
  if (vaultName in FILES) return { kind: "file", ...FILES[vaultName] };
  if (!ENV_NAME.test(vaultName)) return { kind: "invalid" };
  if (PER_MACHINE.has(vaultName)) return { kind: "per-machine", name: vaultName };
  return { kind: "portal-env", name: vaultName };
}

/**
 * The variables portal/.env.example documents, set or commented out. Lines in
 * its "no longer used" list have no `=` and so aren't matched.
 */
export function documentedNames(example: string): Set<string> {
  const names = new Set<string>();
  for (const line of example.split("\n")) {
    const m = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (m) names.add(m[1]);
  }
  return names;
}

/** `NAME=value` lines of an env file, last one winning, quotes removed. */
export function parseEnvText(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const m = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out.set(m[1], value);
  }
  return out;
}

export interface MergeResult {
  text: string;
  added: string[];
  changed: string[];
  /** Set locally to something else, and left alone because `force` was off. */
  conflicts: string[];
}

/**
 * Write `incoming` into an env file's text. A name already set is replaced
 * only when its value is empty or still the template's placeholder, or with
 * `force`; a commented-out `# NAME=` line (as in .env.example) is filled in
 * where it stands, so its comment stays beside it; anything else is appended.
 * Every other line is kept as it was.
 */
export function mergeEnv(
  text: string,
  incoming: Map<string, string>,
  force: boolean,
  placeholders: Map<string, string> = new Map(),
): MergeResult {
  const lines = text.split("\n");
  const current = parseEnvText(text);
  const added: string[] = [];
  const changed: string[] = [];
  const conflicts: string[] = [];
  const pending = new Map(incoming);

  for (const [name, value] of incoming) {
    if (!current.has(name)) continue;
    pending.delete(name);
    const have = current.get(name)!;
    if (have === value) continue;
    const unset = have === "" || placeholders.get(name) === have;
    if (!unset && !force) {
      conflicts.push(name);
      continue;
    }
    // Replace the last assignment, the one that wins.
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].startsWith(`${name}=`)) {
        lines[i] = `${name}=${value}`;
        break;
      }
    }
    (unset ? added : changed).push(name);
  }

  for (const [name, value] of [...pending]) {
    const i = lines.findIndex((l) => new RegExp(`^#\\s*${name}=`).test(l));
    if (i === -1) continue;
    lines[i] = `${name}=${value}`;
    added.push(name);
    pending.delete(name);
  }

  if (pending.size) {
    while (lines.length && lines.at(-1) === "") lines.pop();
    lines.push("");
    for (const [name, value] of pending) {
      lines.push(`${name}=${value}`);
      added.push(name);
    }
    lines.push("");
  }

  return { text: lines.join("\n"), added, changed, conflicts };
}

/** An env value has to sit on one line of a dotenv file. */
export function envSafe(value: string): boolean {
  return !value.includes("\n");
}
