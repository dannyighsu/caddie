/**
 * Previews — the runner's half of a cloud coding session's preview URL.
 *
 * A coding session that wants a reviewer to click through its branch calls
 * `expose_preview` (harness/tools/preview-mcp.mjs) with a port and a start
 * command. That tool posts to the runner's loopback listener, and this module
 * does the rest:
 *
 *   1. Registers the port with the executor Worker and gets the URL back. The
 *      Worker is reached through outbound interception (`preview.internal`,
 *      the same trick as the dev-env snapshot cache), so it knows which lane is
 *      asking from the interception itself — a container can only ever expose
 *      its own ports. See containers/worker/src/index.ts and ./preview.ts there.
 *   2. Starts the command as a child **of the runner**, not of the agent. A
 *      process the agent backgrounds from its Bash tool belongs to the turn and
 *      can go with it; this one lives until the container does, or until the
 *      session replaces or stops it. That is the whole reason the runner owns it.
 *   3. Waits until something accepts connections on the port, and answers with
 *      the URL — so a URL handed back is one that serves.
 *
 * **Lifecycle.** A preview dies with its container on the `sleepAfter`
 * timeout. Nothing here keeps a container awake: the Worker lets preview
 * traffic renew the timeout only within `PREVIEW_KEEP_AWAKE_MINUTES` of the
 * session's own last activity (containers/worker/src/preview.ts,
 * `previewKeepsAwake`), and the runner holds no extra work open for it. The URL survives
 * the sleep — one id per lane and port — and answers "asleep" until the session
 * is woken and exposes the preview again.
 *
 * **What the app is given.** The runner's environment minus credentials: the
 * executor token, the model credential and the run's secrets stay out of a
 * process that serves the branch to browsers. The exception is the secrets the
 * repo's `.caddie/dev-env.json` lists under `secrets` and the run was actually
 * given: `dev-env up` records their names (never values) in
 * `/var/lib/dev-env/secrets.json`, and this copies those names' values from
 * the runner's own environment. A harness-owned name (`harnessOwnedNames` in
 * ./secrets.ts) is refused there even if the record names it — `dev-env`
 * refuses it first, and this is the second lock. The dev environment's variables
 * still arrive, because the command runs in bash and `BASH_ENV` sources them
 * (containers/dev-env/bash-env.sh). `PORT` is the preview's port and
 * `PREVIEW_URL` its public address, for an app that needs to know its own
 * origin (`APP_URL`). `HOST` is 0.0.0.0 unless set: the Worker reaches the app
 * on the container's network interface, so an app bound to loopback only is
 * unreachable. Anything else the app needs, the session passes in `env`.
 */

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { resolve } from "node:path";
import { HARNESS_OWNED_FLOOR } from "./secrets.js";

/** What the Worker answers a registration with. */
export interface PreviewRegistration {
  id: string;
  url: string;
}

export interface ExposePreviewRequest {
  port: number;
  /** A shell command, run with `bash -lc` in `cwd`. */
  command: string;
  /** Relative to the workspace, or absolute inside it. Defaults to the workspace. */
  cwd?: string;
  /** Extra environment for the app. */
  env?: Record<string, string>;
  /** How long to wait for the port to accept connections. */
  readyTimeoutMs?: number;
}

export interface PreviewInfo {
  port: number;
  /** Secrets passed through because the repo's dev-env manifest listed them. Names only. */
  secrets: string[];
  url: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  /** Where the app's stdout and stderr go. */
  log: string;
}

export type ExposeResult =
  | ({ ok: true; ready: true } & PreviewInfo)
  | ({ ok: true; ready: false; note: string; logTail: string } & PreviewInfo)
  | { ok: false; status: number; error: string; logTail?: string };

export interface PreviewManagerConfig {
  workspace: string;
  /** Registers a port with the Worker. */
  register?: (port: number) => Promise<PreviewRegistration>;
  /** Tells the Worker a port no longer serves. Best-effort. */
  withdraw?: (port: number) => Promise<void>;
  /** Where app logs go. */
  logDir?: string;
  spawn?: typeof nodeSpawn;
  /** Whether something accepts TCP connections on a loopback port. */
  listening?: (port: number) => Promise<boolean>;
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
  /** How long a stopped app gets between SIGTERM and SIGKILL. */
  killGraceMs?: number;
  /**
   * Names of the run's provisioned secrets — the agent's materialized `.env`.
   * Withheld from the app unless the dev-env manifest listed them, whatever
   * they are named. Unset, only the name patterns and the harness's own names
   * are withheld.
   */
  runSecretNames?: () => Promise<Iterable<string>>;
  /** Where `dev-env up` records which secrets the manifest listed. */
  devEnvSecretsFile?: string;
  /** Names that never pass, listed or not. Defaults to `HARNESS_OWNED_FLOOR`. */
  harnessOwned?: ReadonlySet<string>;
}

/** The plain-HTTP host the Worker intercepts. Never leaves Cloudflare. */
export const PREVIEW_CONTROL_URL = "http://preview.internal";

/** Ports that are the runner's own: the Worker-fronted API and the control broker. */
export const RESERVED_PREVIEW_PORTS: ReadonlySet<number> = new Set([8080, 8081]);

export const DEFAULT_READY_TIMEOUT_MS = 180_000;
const MAX_READY_TIMEOUT_MS = 600_000;

/** What `dev-env up` writes: the manifest's `secrets`, by name. */
export const DEV_ENV_SECRETS_FILE = "/var/lib/dev-env/secrets.json";

/** Runner-environment names that never reach a previewed app. */
const WITHHELD_EXACT = new Set(HARNESS_OWNED_FLOOR);
const WITHHELD_PATTERN = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIALS?)$/i;

/** Which of the runner's secrets a preview may have. */
export interface PreviewSecrets {
  /** The run's provisioned secrets: withheld unless listed. */
  runSecretNames?: Iterable<string>;
  /** What the repo's dev-env manifest listed: passed when the runner has a value. */
  listed?: readonly string[];
  /** Never passed, listed or not. */
  harnessOwned?: ReadonlySet<string>;
}

export function previewEnv(
  base: NodeJS.ProcessEnv,
  extra: Record<string, string> | undefined,
  port: number,
  url: string,
  secrets: PreviewSecrets = {}
): Record<string, string> {
  const runSecrets = new Set(secrets.runSecretNames ?? []);
  const owned = secrets.harnessOwned ?? WITHHELD_EXACT;
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || WITHHELD_EXACT.has(name) || WITHHELD_PATTERN.test(name) || runSecrets.has(name)) continue;
    env[name] = value;
  }
  // Then back in, by name, what the repo asked for and the run has — never a
  // name the harness owns, whatever wrote the list.
  for (const name of secrets.listed ?? []) {
    const value = base[name];
    if (value === undefined || value === "" || owned.has(name) || WITHHELD_EXACT.has(name)) continue;
    env[name] = value;
  }
  // The session's own `env` wins over the runner's, and the two the preview
  // defines win over both: `PORT` in the image is the runner's 8080.
  // `HOST` because the Worker reaches the app on the container's network
  // interface, not its loopback: an app bound to 127.0.0.1 answers the
  // readiness check here and nothing from outside. Frameworks that read `HOST`
  // bind where it says; the rest need their own flag (`--host 0.0.0.0`).
  return {
    HOST: "0.0.0.0",
    ...env,
    ...(extra ?? {}),
    PORT: String(port),
    PREVIEW_PORT: String(port),
    PREVIEW_URL: url,
  };
}

export function validPreviewPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    !RESERVED_PREVIEW_PORTS.has(port)
  );
}

async function defaultRegister(port: number): Promise<PreviewRegistration> {
  const res = await fetch(`${PREVIEW_CONTROL_URL}/previews`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ port }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<PreviewRegistration> & { error?: string };
  if (!res.ok || !body.id || !body.url) {
    throw new Error(body.error ?? `the executor Worker answered ${res.status}`);
  }
  return { id: body.id, url: body.url };
}

async function defaultWithdraw(port: number): Promise<void> {
  await fetch(`${PREVIEW_CONTROL_URL}/previews/${port}`, { method: "DELETE" });
}

export function tcpListening(port: number, host = "127.0.0.1", timeoutMs = 1000): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect({ port, host });
    const finish = (ok: boolean) => {
      socket.destroy();
      done(ok);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function tail(path: string, bytes = 4000): Promise<string> {
  try {
    const text = await readFile(path, "utf-8");
    return text.length > bytes ? text.slice(-bytes) : text;
  } catch {
    return "";
  }
}

interface Running {
  info: PreviewInfo;
  child: ChildProcess;
  exited: Promise<number | null>;
  /** Set when we stop or replace it ourselves, so its exit isn't reported as a crash. */
  superseded: boolean;
}

export function createPreviewManager(config: PreviewManagerConfig) {
  const register = config.register ?? defaultRegister;
  const withdraw = config.withdraw ?? defaultWithdraw;
  const spawn = config.spawn ?? nodeSpawn;
  const listening = config.listening ?? ((port: number) => tcpListening(port));
  const logDir = config.logDir ?? "/tmp/caddie-previews";
  const pollMs = config.pollMs ?? 500;
  const killGraceMs = config.killGraceMs ?? 5000;
  const devEnvSecretsFile = config.devEnvSecretsFile ?? DEV_ENV_SECRETS_FILE;
  const harnessOwned = config.harnessOwned ?? new Set(HARNESS_OWNED_FLOOR);
  const running = new Map<number, Running>();

  /**
   * The names `dev-env up` recorded from the manifest's `secrets`. No record —
   * no dev environment, or one that lists none — is no secrets.
   */
  async function listedSecrets(): Promise<{ listed: string[] } | { error: string }> {
    let text: string;
    try {
      text = await readFile(devEnvSecretsFile, "utf-8");
    } catch {
      return { listed: [] };
    }
    try {
      const record = JSON.parse(text) as { listed?: unknown };
      const listed = Array.isArray(record.listed) ? record.listed.filter((n): n is string => typeof n === "string") : [];
      return { listed };
    } catch (err) {
      return { error: `${devEnvSecretsFile} is not valid JSON (${err instanceof Error ? err.message : String(err)}) — run \`dev-env up\` again` };
    }
  }

  async function kill(entry: Running): Promise<void> {
    entry.superseded = true;
    const signal = (sig: NodeJS.Signals) => {
      try {
        // The child leads its own process group (`detached`), so this reaches
        // what the command started — `pnpm dev` is a tree, not a process.
        if (entry.child.pid) process.kill(-entry.child.pid, sig);
      } catch {
        // Already gone.
      }
    };
    signal("SIGTERM");
    const exited = await Promise.race([
      entry.exited.then(() => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), killGraceMs)),
    ]);
    if (!exited) {
      signal("SIGKILL");
      await entry.exited;
    }
  }

  async function expose(request: ExposePreviewRequest): Promise<ExposeResult> {
    const { port, command } = request;
    if (!validPreviewPort(port)) {
      return { ok: false, status: 400, error: "port must be an integer from 1024 to 65535, and not 8080 or 8081 (the runner's own)" };
    }
    if (typeof command !== "string" || !command.trim()) {
      return { ok: false, status: 400, error: "a preview needs the command that starts the app" };
    }
    const cwd = resolve(config.workspace, request.cwd ?? ".");
    if (cwd !== config.workspace && !cwd.startsWith(`${config.workspace}/`)) {
      return { ok: false, status: 400, error: `cwd must be inside the workspace (${config.workspace})` };
    }
    const secrets = await listedSecrets();
    if ("error" in secrets) return { ok: false, status: 422, error: secrets.error };
    const refused = secrets.listed.filter((name) => harnessOwned.has(name) || WITHHELD_EXACT.has(name));
    if (refused.length) {
      return {
        ok: false,
        status: 400,
        error:
          `the dev environment lists ${refused.join(", ")} under secrets, and ${refused.length === 1 ? "that is" : "those are"} ` +
          "the harness's own — never passed to an app. Remove " + (refused.length === 1 ? "it" : "them") +
          " from .caddie/dev-env.json and run `dev-env up` again.",
      };
    }
    const runSecretNames = config.runSecretNames ? [...(await config.runSecretNames())] : [];
    const readyTimeoutMs = Math.min(Math.max(request.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS, 1000), MAX_READY_TIMEOUT_MS);

    // Replacing our own preview on this port is the normal way to restart it.
    const previous = running.get(port);
    if (previous) {
      await kill(previous);
      running.delete(port);
    }
    // Anything else on the port is somebody else's — most likely a dev server
    // the session started from Bash. Starting ours would fail to bind, and the
    // URL would serve the other one, owned by a turn that is about to end.
    if (await listening(port)) {
      return {
        ok: false,
        status: 409,
        error:
          `something not started by expose_preview is already listening on port ${port}. ` +
          "Stop it (it would die with your turn anyway) and call expose_preview again, so the runner owns the server.",
      };
    }

    let registration: PreviewRegistration;
    try {
      registration = await register(port);
    } catch (err) {
      return {
        ok: false,
        status: 503,
        error: `the executor Worker wouldn't register a preview: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    await mkdir(logDir, { recursive: true });
    const log = resolve(logDir, `preview-${port}.log`);
    const out = createWriteStream(log, { flags: "a" });
    out.write(`\n--- ${new Date().toISOString()} $ ${command}\n`);
    const base = config.env ?? process.env;
    const env = previewEnv(base, request.env, port, registration.url, {
      runSecretNames,
      listed: secrets.listed,
      harnessOwned,
    });
    const passed = secrets.listed.filter((name) => env[name] !== undefined && env[name] === base[name]);
    const child = spawn("bash", ["-lc", command], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout?.pipe(out, { end: false });
    child.stderr?.pipe(out, { end: false });
    const exited = new Promise<number | null>((done) => {
      child.once("exit", (code) => done(code));
      child.once("error", () => done(null));
    });

    const info: PreviewInfo = { port, url: registration.url, secrets: passed, command, cwd, pid: child.pid, log };
    const entry: Running = { info, child, exited, superseded: false };
    running.set(port, entry);
    void exited.then(async (code) => {
      out.write(`--- exited with ${code}\n`);
      if (running.get(port) === entry) running.delete(port);
      if (!entry.superseded) await withdraw(port).catch(() => {});
    });

    // Ready when the port accepts connections; failed if the command exits first.
    const deadline = Date.now() + readyTimeoutMs;
    let gone = false;
    void exited.then(() => {
      gone = true;
    });
    while (Date.now() < deadline) {
      if (gone) break;
      if (await listening(port)) return { ok: true, ready: true, ...info };
      await new Promise((r) => setTimeout(r, pollMs));
    }
    if (gone) {
      const code = await exited;
      return {
        ok: false,
        status: 422,
        error: `the command exited (code ${code}) before anything listened on port ${port}`,
        logTail: await tail(log),
      };
    }
    return {
      ok: true,
      ready: false,
      note:
        `nothing is listening on port ${port} after ${Math.round(readyTimeoutMs / 1000)}s. The process is still running ` +
        "and the URL will serve once it binds; check the log, and make sure the app listens on $PORT on 0.0.0.0.",
      logTail: await tail(log),
      ...info,
    };
  }

  async function stop(port: number): Promise<boolean> {
    const entry = running.get(port);
    if (!entry) return false;
    await kill(entry);
    running.delete(port);
    await withdraw(port).catch(() => {});
    return true;
  }

  function list(): PreviewInfo[] {
    return [...running.values()].map((r) => r.info);
  }

  return { expose, stop, list };
}

export type PreviewManager = ReturnType<typeof createPreviewManager>;
