/**
 * Integrations whose credentials the portal keeps in app_settings rather than
 * the environment, each one key holding a flat record of strings. Pure logic:
 * the settings route, the vault script and each integration's reader do the
 * reads and writes.
 *
 * Secrets are write-only. A team run has Bash and can reach this portal on
 * localhost, so nothing here ever puts one in a response: the view says only
 * whether each is set, and a blank secret in a form submission keeps the
 * stored one.
 *
 * Linear and Artifacts predate this and keep their own modules: Linear's key
 * also holds an OAuth installation, and both validate across fields.
 */

export interface FieldSpec {
  label: string;
  /** Write-only: never returned, and a blank submission keeps the stored value. */
  secret?: boolean;
  /** The integration works without it. */
  optional?: boolean;
  placeholder?: string;
  /** Rejects or normalizes a non-blank value. */
  check?: (value: string) => { value: string } | { error: string };
}

export interface IntegrationSpec<F extends string = string> {
  /** The app_settings key. */
  key: string;
  /** Shown in Settings and in error messages. */
  title: string;
  fields: Record<F, FieldSpec>;
}

export type Stored<F extends string = string> = Partial<Record<F, string>>;

/** What the settings API returns: non-secret values, and only whether each secret is set. */
export interface IntegrationView {
  values: Record<string, string>;
  secretsSet: Record<string, boolean>;
  /** Every required field is present. */
  configured: boolean;
}

function names<F extends string>(spec: IntegrationSpec<F>): F[] {
  return Object.keys(spec.fields) as F[];
}

/** The stored settings with every required field present, or null. */
export function complete<F extends string>(
  spec: IntegrationSpec<F>,
  s: Stored<F> | null,
): (Stored<F> & Record<F, string>) | null {
  if (!s) return null;
  return names(spec).every((f) => spec.fields[f].optional || !!s[f]) ? (s as Stored<F> & Record<F, string>) : null;
}

export function viewOf<F extends string>(spec: IntegrationSpec<F>, s: Stored<F> | null): IntegrationView {
  const values: Record<string, string> = {};
  const secretsSet: Record<string, boolean> = {};
  for (const f of names(spec)) {
    if (spec.fields[f].secret) secretsSet[f] = !!s?.[f];
    else values[f] = s?.[f] ?? "";
  }
  return { values, secretsSet, configured: !!complete(spec, s) };
}

/**
 * Merge a form submission into the stored settings. A blank secret keeps the
 * stored one; a blank non-secret clears it. Fails on a value its field rejects
 * or a required field left empty.
 */
export function applyUpdate<F extends string>(
  spec: IntegrationSpec<F>,
  current: Stored<F> | null,
  update: Partial<Record<string, unknown>>,
): { settings: Stored<F> } | { error: string } {
  const next: Stored<F> = {};
  for (const f of names(spec)) {
    const field = spec.fields[f];
    const raw = update[f];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (!value) {
      if (field.secret && current?.[f]) next[f] = current[f];
      continue;
    }
    const checked = field.check ? field.check(value) : { value };
    if ("error" in checked) return { error: `${field.label}: ${checked.error}` };
    next[f] = checked.value;
  }
  const missing = names(spec).filter((f) => !spec.fields[f].optional && !next[f]);
  if (missing.length) return { error: `Missing: ${missing.map((f) => spec.fields[f].label).join(", ")}.` };
  return { settings: next };
}

/** A check for a token Slack, Langfuse and the like mark with a fixed prefix. */
export function prefixed(prefix: string, what: string): FieldSpec["check"] {
  return (value) => (value.startsWith(prefix) ? { value } : { error: `${what} starts with ${prefix}` });
}

/** A check for an http(s) origin, kept without a trailing slash. */
export function httpUrl(value: string): { value: string } | { error: string } {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { error: "must be a URL, like https://cloud.langfuse.com" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { error: "must be an http(s) URL" };
  return { value: url.toString().replace(/\/+$/, "") };
}
