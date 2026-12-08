/**
 * Move an install's secrets between this machine and its Bitwarden Secrets
 * Manager project. `make vault-pull` and `make vault-push` wrap this.
 *
 *   node scripts/vault.ts pull [--project caddie-<install>] [--force] [--dry-run]
 *   node scripts/vault.ts push [--project caddie-<install>] [--only NAME,…] [--dry-run]
 *
 * `pull` puts each secret where lib/vault.ts routes it: portal/.env.local,
 * harness/agent/.env, the portal's app_settings in Postgres, or a file such as
 * PERSONA.md. It fills what's missing and never overwrites a value that differs
 * locally unless given --force; what it left alone, it names.
 *
 * `push` is the reverse, for publishing an install that already runs: it adds
 * and changes vault secrets to match this machine and removes nothing. A
 * variable portal/.env.example doesn't document is skipped and named, since
 * it's either retired or belongs in harness/agent/.env. `--only` pushes just
 * the vault names it lists: what a project that several installs share needs,
 * since pushing everything would publish one install's identity (its Slack
 * app, its Google account) for the others to pull.
 *
 * `bws` signs in only as a machine account. Its token comes from
 * BWS_ACCESS_TOKEN or ~/.config/bws/access-token. The project is --project, or
 * BWS_PROJECT, or else the one project the token reaches whose name starts with
 * "caddie".
 */

import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

import {
  AGENT_PREFIX,
  FILES,
  SETTINGS,
  documentedNames,
  envSafe,
  mergeEnv,
  parseEnvText,
  routeOf,
} from "../lib/vault.ts";
import { integrationByKey } from "../lib/integrations.ts";
import { applyUpdate as applyIntegrationUpdate } from "../lib/integration-settings.ts";

const REPO = resolve(import.meta.dirname, "..", "..");
const PORTAL_ENV = resolve(REPO, "portal/.env.local");
const PORTAL_EXAMPLE = resolve(REPO, "portal/.env.example");
const AGENT_ENV = resolve(REPO, "harness/agent/.env");
const PERSONA_EXAMPLE = resolve(REPO, "harness/agent/PERSONA.example.md");
const CAPABILITIES_DIR = resolve(REPO, "harness/capabilities");
const TOKEN_FILE = resolve(homedir(), ".config/bws/access-token");

const { positionals, values: opts } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: "string" },
    force: { type: "boolean" },
    "dry-run": { type: "boolean" },
    only: { type: "string" },
  },
});
const action = positionals[0];
const dryRun = !!opts["dry-run"];
const force = !!opts.force;

if (action !== "pull" && action !== "push") {
  console.error("Usage: vault.ts <pull|push> [--project <name>] [--force] [--dry-run]");
  process.exit(1);
}

// --- bws --------------------------------------------------------------------

interface VaultSecret {
  id: string;
  key: string;
  value: string;
}

function accessToken(): string {
  const fromEnv = process.env.BWS_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  if (existsSync(TOKEN_FILE)) {
    const fromFile = readFileSync(TOKEN_FILE, "utf8").trim();
    if (fromFile) return fromFile;
  }
  fail(
    "No Bitwarden access token. Set BWS_ACCESS_TOKEN, or store a machine account's token with:\n" +
      "  mkdir -p ~/.config/bws && pbpaste > ~/.config/bws/access-token && chmod 600 ~/.config/bws/access-token",
  );
}

let token: string | undefined;

/**
 * Run bws, waiting out Secrets Manager's rate limit. `label` is what an error
 * names: never the arguments, since a create or edit carries the value there.
 */
function bws(args: string[], label: string): string {
  token ??= accessToken();
  for (let attempt = 1; ; attempt++) {
    try {
      return execFileSync("bws", args, {
        env: { ...process.env, BWS_ACCESS_TOKEN: token },
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 64 * 1024 * 1024,
      });
    } catch (err) {
      const e = err as { code?: string; stderr?: string };
      if (e.code === "ENOENT") {
        fail("bws isn't installed. Put the binary from https://github.com/bitwarden/sdk-sm/releases (bws-v*) on PATH.");
      }
      const stderr = String(e.stderr ?? "").trim();
      if (stderr.includes("429") && attempt < 5) {
        console.error("  rate-limited; waiting a minute…");
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 65_000);
        continue;
      }
      fail(`bws ${label} failed:\n${stderr}`);
    }
  }
}

function findProject(createIfMissing: boolean): { id: string; name: string } | null {
  const projects = JSON.parse(bws(["project", "list", "-o", "json"], "project list")) as { id: string; name: string }[];
  const wanted = opts.project ?? process.env.BWS_PROJECT;
  if (wanted) {
    const found = projects.find((p) => p.name === wanted);
    if (found) return found;
    if (!createIfMissing) fail(`No project "${wanted}" that this access token can reach.`);
    if (dryRun) return null;
    const created = JSON.parse(bws(["project", "create", wanted, "-o", "json"], "project create")) as { id: string };
    console.log(`Created project "${wanted}".`);
    return { id: created.id, name: wanted };
  }
  const candidates = projects.filter((p) => p.name.toLowerCase().startsWith("caddie"));
  if (candidates.length === 1) return candidates[0];
  if (candidates.length === 0) {
    fail(
      'This access token reaches no project named "caddie…". Name one with --project (make … PROJECT=caddie-<install>); ' +
        (action === "push" ? "push creates it." : "push from an install that runs creates it."),
    );
  }
  fail(`More than one project could be this install's: ${candidates.map((p) => p.name).join(", ")}. Name one with --project.`);
}

function listSecrets(projectId: string): VaultSecret[] {
  const secrets = JSON.parse(bws(["secret", "list", projectId, "-o", "json"], "secret list")) as VaultSecret[];
  const seen = new Set<string>();
  const dupes = new Set<string>();
  for (const s of secrets) (seen.has(s.key) ? dupes : seen).add(s.key);
  if (dupes.size) {
    fail(`The project holds more than one secret named: ${[...dupes].join(", ")}. Delete the extras in Secrets Manager first.`);
  }
  return secrets;
}

// --- local state ------------------------------------------------------------

function read(path: string): string | null {
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

function write(path: string, text: string, mode: number): void {
  if (dryRun) return;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}

/** A file still at its template counts as unset. */
function fileIsUnset(vaultName: string, text: string | null): boolean {
  if (text === null || text.trim() === "") return true;
  return vaultName === "PERSONA_MD" && text === read(PERSONA_EXAMPLE);
}

/** Variables a capability definition references, which count as documented. */
function capabilityNames(): Set<string> {
  const names = new Set<string>();
  for (const f of readdirSync(CAPABILITIES_DIR)) {
    if (!f.endsWith(".json")) continue;
    for (const m of readFileSync(resolve(CAPABILITIES_DIR, f), "utf8").matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) {
      names.add(m[1]);
    }
  }
  return names;
}

/** Postgres, through the portal's own db layer. Null when it can't be reached. */
async function openDb(portalEnvText: string | null) {
  const url = parseEnvText(portalEnvText ?? "").get("POSTGRES_URL");
  const placeholder = parseEnvText(read(PORTAL_EXAMPLE) ?? "").get("POSTGRES_URL");
  if (!url || url === placeholder) {
    return { error: "POSTGRES_URL isn't set in portal/.env.local (make setup sets it)." } as const;
  }
  process.env.POSTGRES_URL = url;
  const db = await import("../lib/db.ts");
  try {
    await db.getPool().query("SELECT 1");
    return { db } as const;
  } catch (err) {
    await db.getPool().end().catch(() => {});
    return { error: `Postgres at POSTGRES_URL isn't reachable: ${(err as Error).message}` } as const;
  }
}

// --- pull -------------------------------------------------------------------

interface Report {
  where: string;
  added: string[];
  changed: string[];
  conflicts: string[];
  notes: string[];
}

function printReport(r: Report): void {
  const parts = [`${r.added.length} added`, `${r.changed.length} changed`];
  if (r.conflicts.length) parts.push(`${r.conflicts.length} kept`);
  console.log(`${r.where}: ${parts.join(", ")}`);
  if (r.added.length) console.log(`    added: ${r.added.join(", ")}`);
  if (r.changed.length) console.log(`    changed: ${r.changed.join(", ")}`);
  if (r.conflicts.length) {
    console.log(`    kept, set differently here: ${r.conflicts.join(", ")} (--force takes the vault's)`);
  }
  for (const n of r.notes) console.log(`    ${n}`);
}

async function pull(): Promise<void> {
  const project = findProject(false)!;
  const secrets = listSecrets(project.id);
  console.log(`Pulling ${secrets.length} secret(s) from "${project.name}"${dryRun ? " (dry run: nothing written)" : ""}.\n`);

  const portalIn = new Map<string, string>();
  const agentIn = new Map<string, string>();
  const settingsIn = new Map<string, Record<string, string>>();
  const filesIn: { name: string; value: string }[] = [];
  const ignored: string[] = [];

  for (const s of secrets) {
    const route = routeOf(s.key);
    switch (route.kind) {
      case "portal-env":
      case "agent-env":
        if (!envSafe(s.value)) {
          ignored.push(`${s.key} (spans lines; an env value can't)`);
          break;
        }
        (route.kind === "portal-env" ? portalIn : agentIn).set(route.name, s.value);
        break;
      case "setting":
        settingsIn.set(route.key, { ...settingsIn.get(route.key), [s.key]: s.value });
        break;
      case "file":
        filesIn.push({ name: s.key, value: s.value });
        break;
      case "per-machine":
        ignored.push(`${s.key} (describes a machine; make setup sets it)`);
        break;
      case "invalid":
        ignored.push(`${s.key} (not a name lib/vault.ts routes)`);
        break;
    }
  }

  // portal/.env.local, started from the template when it doesn't exist yet.
  const example = read(PORTAL_EXAMPLE) ?? "";
  const portal = mergeEnv(read(PORTAL_ENV) ?? example, portalIn, force, parseEnvText(example));
  write(PORTAL_ENV, portal.text, 0o600);
  printReport({ where: "portal/.env.local", ...portal, notes: [] });

  const agent = mergeEnv(read(AGENT_ENV) ?? "", agentIn, force);
  if (agentIn.size || existsSync(AGENT_ENV)) write(AGENT_ENV, agent.text, 0o600);
  printReport({ where: "harness/agent/.env", ...agent, notes: [] });

  const files: Report = { where: "files", added: [], changed: [], conflicts: [], notes: [] };
  for (const { name, value } of filesIn) {
    const { path, mode } = FILES[name];
    const have = read(resolve(REPO, path));
    if (have === value) continue;
    if (fileIsUnset(name, have)) files.added.push(path);
    else if (force) files.changed.push(path);
    else {
      files.conflicts.push(path);
      continue;
    }
    write(resolve(REPO, path), value, mode);
  }
  printReport(files);

  if (settingsIn.size) await pullSettings(settingsIn, portal.text);

  if (ignored.length) {
    console.log(`\nIgnored:\n${ignored.map((i) => `    ${i}`).join("\n")}`);
  }
}

/** The Settings page's own merge and validation for one app_settings key. */
async function validate(
  key: string,
  current: Record<string, unknown> | null,
  update: Record<string, string>,
): Promise<{ settings: unknown } | { error: string }> {
  const spec = integrationByKey(key);
  if (spec) return applyIntegrationUpdate(spec, current as never, update);
  if (key === "artifacts_config") return (await import("../lib/artifacts-settings.ts")).applyUpdate(current as never, update);
  if (key === "linear_config") return (await import("../lib/linear-settings.ts")).applyUpdate(current as never, update);
  return { error: "no validation for this key in scripts/vault.ts" };
}

async function pullSettings(settingsIn: Map<string, Record<string, string>>, portalEnvText: string): Promise<void> {
  const report: Report = { where: "app_settings (Postgres)", added: [], changed: [], conflicts: [], notes: [] };
  for (const [key, byVaultName] of [...settingsIn]) {
    const spec = integrationByKey(key);
    const missing = Object.entries(SETTINGS[key])
      .filter(([n, field]) => !byVaultName[n] && !spec?.fields[field]?.optional)
      .map(([n]) => n);
    if (missing.length) {
      report.notes.push(`${key}: not written — the vault is missing ${missing.join(", ")}`);
      settingsIn.delete(key);
    }
  }
  if (!settingsIn.size) return printReport(report);
  const opened = await openDb(portalEnvText);
  if ("error" in opened) {
    report.notes.push(`not written: ${opened.error} Run make vault-pull again once it is.`);
    printReport(report);
    process.exitCode = 1;
    return;
  }
  const { db } = opened;
  try {
    for (const [key, byVaultName] of settingsIn) {
      const fields = SETTINGS[key];
      const update = Object.fromEntries(Object.entries(byVaultName).map(([n, v]) => [fields[n], v]));
      const current = await db.getSetting<Record<string, unknown>>(key);
      const differs = Object.entries(update).filter(([f, v]) => current?.[f] && current[f] !== v);
      if (current && Object.entries(update).every(([f, v]) => current[f] === v)) continue;
      if (differs.length && !force) {
        report.conflicts.push(`${key} (${differs.map(([f]) => f).join(", ")})`);
        continue;
      }
      if (key === "linear_config" && current?.installation && current.clientId !== update.clientId) {
        report.notes.push(
          "linear_config: not written — a different OAuth app is connected here. Disconnect it in Settings → Linear first.",
        );
        continue;
      }
      const result = await validate(key, current, update);
      if ("error" in result) {
        report.notes.push(`${key}: not written — ${result.error}`);
        process.exitCode = 1;
        continue;
      }
      if (!dryRun) await db.setSetting(key, result.settings);
      (current ? report.changed : report.added).push(key);
    }
    if (settingsIn.has("linear_config")) {
      report.notes.push("Linear's connection itself isn't in the vault: a person clicks Connect in Settings → Linear once.");
    }
  } finally {
    await db.getPool().end();
  }
  printReport(report);
}

// --- push -------------------------------------------------------------------

async function push(): Promise<void> {
  const outgoing = new Map<string, string>();
  const skipped: string[] = [];

  const portalText = read(PORTAL_ENV);
  const example = read(PORTAL_EXAMPLE) ?? "";
  const placeholders = parseEnvText(example);
  const known = new Set([...documentedNames(example), ...capabilityNames()]);
  for (const [name, value] of parseEnvText(portalText ?? "")) {
    if (!value || placeholders.get(name) === value) continue;
    const route = routeOf(name);
    if (route.kind === "per-machine") continue;
    if (route.kind !== "portal-env") {
      skipped.push(`${name} in portal/.env.local (the portal doesn't read it there; see lib/vault.ts)`);
    } else if (!known.has(name)) {
      skipped.push(`${name} in portal/.env.local (not in .env.example: retired, or it belongs in harness/agent/.env)`);
    } else {
      outgoing.set(name, value);
    }
  }

  for (const [name, value] of parseEnvText(read(AGENT_ENV) ?? "")) {
    if (value) outgoing.set(`${AGENT_PREFIX}${name}`, value);
  }

  for (const [name, { path }] of Object.entries(FILES)) {
    const text = read(resolve(REPO, path));
    if (!fileIsUnset(name, text)) outgoing.set(name, text!);
  }

  const opened = await openDb(portalText);
  if ("error" in opened) {
    skipped.push(`app_settings: ${opened.error}`);
  } else {
    try {
      for (const [key, fields] of Object.entries(SETTINGS)) {
        const current = await opened.db.getSetting<Record<string, string>>(key);
        if (!current) continue;
        for (const [vaultName, field] of Object.entries(fields)) {
          if (current[field]) outgoing.set(vaultName, current[field]);
        }
      }
    } finally {
      await opened.db.getPool().end();
    }
  }

  if (opts.only !== undefined) {
    const only = new Set(opts.only.split(/[\s,]+/).filter(Boolean));
    const absent = [...only].filter((n) => !outgoing.has(n));
    if (absent.length) fail(`--only names what this machine has no value for: ${absent.join(", ")}`);
    for (const n of [...outgoing.keys()]) if (!only.has(n)) outgoing.delete(n);
    skipped.length = 0;
  }

  const project = findProject(true);
  const existing = project ? listSecrets(project.id) : [];
  const byName = new Map(existing.map((s) => [s.key, s]));
  const create = [...outgoing].filter(([n]) => !byName.has(n));
  const change = [...outgoing].filter(([n, v]) => byName.has(n) && byName.get(n)!.value !== v);
  const unchanged = outgoing.size - create.length - change.length;
  const vaultOnly = existing.filter((s) => !outgoing.has(s.key)).map((s) => s.key);

  const name = project?.name ?? opts.project ?? process.env.BWS_PROJECT;
  console.log(`Pushing to "${name}"${dryRun ? " (dry run: nothing sent)" : ""}.`);
  if (!dryRun) {
    for (const [n, v] of create) bws(["secret", "create", n, v, project!.id, "-o", "none"], `secret create ${n}`);
    for (const [n, v] of change) bws(["secret", "edit", byName.get(n)!.id, "--value", v, "-o", "none"], `secret edit ${n}`);
  }
  console.log(`  ${create.length} added, ${change.length} changed, ${unchanged} unchanged.`);
  if (create.length) console.log(`    added: ${create.map(([n]) => n).join(", ")}`);
  if (change.length) console.log(`    changed: ${change.map(([n]) => n).join(", ")}`);
  if (vaultOnly.length) console.log(`  In the vault but not on this machine (left alone): ${vaultOnly.join(", ")}`);
  if (skipped.length) console.log(`  Not pushed:\n${skipped.map((s) => `    ${s}`).join("\n")}`);
}

function fail(message: string): never {
  console.error(`Error: ${message}`);
  process.exit(1);
}

await (action === "pull" ? pull() : push());
