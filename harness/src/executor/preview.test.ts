/**
 * The runner's preview manager, against real processes and real sockets: the
 * Worker registration is the only thing faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:net";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPreviewManager, previewEnv, tcpListening, type PreviewManager } from "./preview.js";

async function freePort(): Promise<number> {
  return new Promise((done) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => done(port));
    });
  });
}

/** A one-line app: an HTTP server on $PORT that reports its environment. */
const APP = `node -e 'require("http").createServer((q,s)=>s.end(JSON.stringify(process.env))).listen(process.env.PORT,"0.0.0.0")'`;

let dir: string;
let manager: PreviewManager;
let register: ReturnType<typeof vi.fn>;
let withdraw: ReturnType<typeof vi.fn>;
const foreign: Server[] = [];

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "preview-test-"));
  register = vi.fn(async (port: number) => ({ id: "abc", url: `https://abc-preview.example.test/?p=${port}` }));
  withdraw = vi.fn(async () => {});
  manager = createPreviewManager({
    workspace: dir,
    logDir: join(dir, "logs"),
    register,
    withdraw,
    pollMs: 50,
    killGraceMs: 1000,
    // Not the container's own record, which a run of these tests may sit beside.
    devEnvSecretsFile: join(dir, "no-dev-env-secrets.json"),
    env: { PATH: process.env.PATH, EXECUTOR_TOKEN: "secret", GH_TOKEN: "gh", OPENAI_API_KEY: "k", PORT: "8080", KEEP_ME: "yes" },
  });
});

afterEach(async () => {
  for (const p of manager.list()) await manager.stop(p.port);
  for (const s of foreign.splice(0)) s.close();
  await rm(dir, { recursive: true, force: true });
});

describe("previewEnv", () => {
  it("withholds credentials and sets the preview's own variables", () => {
    const env = previewEnv(
      { EXECUTOR_TOKEN: "t", CLAUDE_CODE_OAUTH_TOKEN: "t", GH_TOKEN: "t", AWS_SECRET: "t", DB_PASSWORD: "t", PORT: "8080", PATH: "/bin" },
      { APP_URL: "https://x" },
      3000,
      "https://x"
    );
    expect(env).toEqual({ HOST: "0.0.0.0", PATH: "/bin", APP_URL: "https://x", PORT: "3000", PREVIEW_PORT: "3000", PREVIEW_URL: "https://x" });
  });

  it("lets the session choose HOST", () => {
    expect(previewEnv({}, { HOST: "::" }, 3000, "u").HOST).toBe("::");
  });

  it("withholds every run secret except those the dev-env manifest listed", () => {
    const env = previewEnv(
      { BEDROCK_ACCESS_KEY_ID: "id", BEDROCK_SECRET_ACCESS_KEY: "sk", VENDOR_CLI_SESSION: "v", PATH: "/bin" },
      undefined,
      3000,
      "u",
      {
        runSecretNames: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "VENDOR_CLI_SESSION"],
        listed: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_REGION"],
      }
    );
    expect(env.BEDROCK_ACCESS_KEY_ID).toBe("id");
    expect(env.BEDROCK_SECRET_ACCESS_KEY).toBe("sk");
    // Listed but not given to this run: absent, not empty.
    expect("BEDROCK_REGION" in env).toBe(false);
    // Given to the run but not listed: withheld even though nothing in its name says secret.
    expect("VENDOR_CLI_SESSION" in env).toBe(false);
    expect(env.PATH).toBe("/bin");
  });

  it("never passes a harness-owned name, even when listed", () => {
    const env = previewEnv(
      { CLAUDE_CODE_OAUTH_TOKEN: "t", GH_TOKEN: "g", ANTHROPIC_BASE_URL: "b" },
      undefined,
      3000,
      "u",
      {
        runSecretNames: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "ANTHROPIC_BASE_URL"],
        listed: ["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "ANTHROPIC_BASE_URL"],
        harnessOwned: new Set(["CLAUDE_CODE_OAUTH_TOKEN", "GH_TOKEN", "ANTHROPIC_BASE_URL"]),
      }
    );
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
  });
});

describe("createPreviewManager with dev-env secrets", () => {
  async function managerWith(listed: string[] | null, extra: Partial<Parameters<typeof createPreviewManager>[0]> = {}) {
    const record = join(dir, "dev-env-secrets.json");
    if (listed) await writeFile(record, JSON.stringify({ listed, passed: listed, unavailable: [] }));
    return createPreviewManager({
      workspace: dir,
      logDir: join(dir, "logs"),
      register,
      withdraw,
      pollMs: 50,
      killGraceMs: 1000,
      devEnvSecretsFile: record,
      runSecretNames: async () => ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "UNLISTED_STAGING_KEY", "GH_TOKEN"],
      harnessOwned: new Set(["GH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "PATH"]),
      env: {
        PATH: process.env.PATH,
        BEDROCK_ACCESS_KEY_ID: "AKIA-preview",
        BEDROCK_SECRET_ACCESS_KEY: "sk-preview",
        UNLISTED_STAGING_KEY: "nope",
        GH_TOKEN: "gh",
        EXECUTOR_TOKEN: "exec",
      },
      ...extra,
    });
  }

  it("gives the app the listed secrets the run has, and nothing else of the run's", async () => {
    const m = await managerWith(["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY", "BEDROCK_REGION"]);
    const port = await freePort();
    try {
      const result = await m.expose({ port, command: APP });
      expect(result).toMatchObject({ ok: true, ready: true, secrets: ["BEDROCK_ACCESS_KEY_ID", "BEDROCK_SECRET_ACCESS_KEY"] });
      const env = JSON.parse(await (await fetch(`http://127.0.0.1:${port}/`)).text());
      expect(env.BEDROCK_ACCESS_KEY_ID).toBe("AKIA-preview");
      expect(env.BEDROCK_SECRET_ACCESS_KEY).toBe("sk-preview");
      expect(env.BEDROCK_REGION).toBeUndefined();
      expect(env.UNLISTED_STAGING_KEY).toBeUndefined();
      expect(env.GH_TOKEN).toBeUndefined();
      expect(env.EXECUTOR_TOKEN).toBeUndefined();
    } finally {
      await m.stop(port);
    }
  });

  it("passes no run secret when there is no dev-env record", async () => {
    const m = await managerWith(null);
    const port = await freePort();
    try {
      expect(await m.expose({ port, command: APP })).toMatchObject({ ok: true, secrets: [] });
      const env = JSON.parse(await (await fetch(`http://127.0.0.1:${port}/`)).text());
      expect(env.BEDROCK_ACCESS_KEY_ID).toBeUndefined();
      expect(env.BEDROCK_SECRET_ACCESS_KEY).toBeUndefined();
    } finally {
      await m.stop(port);
    }
  });

  it("refuses to start when the record names a harness-owned secret, before registering", async () => {
    const m = await managerWith(["BEDROCK_ACCESS_KEY_ID", "GH_TOKEN"]);
    const result = await m.expose({ port: await freePort(), command: APP });
    expect(result).toMatchObject({ ok: false, status: 400 });
    expect(!result.ok && result.error).toContain("GH_TOKEN");
    expect(register).not.toHaveBeenCalled();
  });
});

describe("createPreviewManager", () => {
  it("registers, starts the app as its own child, and answers once the port serves", async () => {
    const port = await freePort();
    const result = await manager.expose({ port, command: APP });
    expect(result).toMatchObject({ ok: true, ready: true, port, url: `https://abc-preview.example.test/?p=${port}`, cwd: dir });
    expect(register).toHaveBeenCalledWith(port);

    const env = JSON.parse(await (await fetch(`http://127.0.0.1:${port}/`)).text());
    expect(env.PORT).toBe(String(port));
    expect(env.PREVIEW_URL).toBe(`https://abc-preview.example.test/?p=${port}`);
    expect(env.KEEP_ME).toBe("yes");
    expect(env.EXECUTOR_TOKEN).toBeUndefined();
    expect(env.GH_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(manager.list().map((p) => p.port)).toEqual([port]);
  });

  it("refuses the runner's own ports and a cwd outside the workspace, before registering", async () => {
    for (const port of [8080, 8081, 80]) {
      expect(await manager.expose({ port, command: APP })).toMatchObject({ ok: false, status: 400 });
    }
    expect(await manager.expose({ port: 3000, command: APP, cwd: "../elsewhere" })).toMatchObject({ ok: false, status: 400 });
    expect(await manager.expose({ port: 3000, command: "  " })).toMatchObject({ ok: false, status: 400 });
    expect(register).not.toHaveBeenCalled();
  });

  it("refuses a port something else already serves — a dev server started from Bash", async () => {
    const port = await freePort();
    const other = createServer().listen(port, "127.0.0.1");
    foreign.push(other);
    await new Promise((r) => other.once("listening", r));
    const result = await manager.expose({ port, command: APP });
    expect(result).toMatchObject({ ok: false, status: 409 });
    expect(register).not.toHaveBeenCalled();
  });

  it("reports a command that dies before binding, with its log, and withdraws the port", async () => {
    const port = await freePort();
    const result = await manager.expose({ port, command: "echo boom from the app >&2; exit 3" });
    expect(result).toMatchObject({ ok: false, status: 422 });
    expect(result.ok === false && result.logTail).toContain("boom from the app");
    await vi.waitFor(() => expect(withdraw).toHaveBeenCalledWith(port));
  });

  it("doesn't start anything when the Worker won't register", async () => {
    register.mockRejectedValueOnce(new Error("previews aren't configured on this Worker"));
    const port = await freePort();
    const result = await manager.expose({ port, command: APP });
    expect(result).toMatchObject({ ok: false, status: 503 });
    expect(await tcpListening(port)).toBe(false);
    expect(manager.list()).toEqual([]);
  });

  it("replaces its own preview on the same port without treating the old exit as a crash", async () => {
    const port = await freePort();
    const first = await manager.expose({ port, command: APP });
    const second = await manager.expose({ port, command: APP });
    expect(second).toMatchObject({ ok: true, ready: true });
    expect(first.ok && second.ok && first.pid !== second.pid).toBe(true);
    expect(withdraw).not.toHaveBeenCalled();
    expect(manager.list()).toHaveLength(1);
  });

  it("stops a preview's whole process group and withdraws it", async () => {
    const port = await freePort();
    // A shell that starts the server as a grandchild, like `pnpm dev` does.
    await manager.expose({ port, command: `${APP} & wait` });
    expect(await manager.stop(port)).toBe(true);
    expect(withdraw).toHaveBeenCalledWith(port);
    await vi.waitFor(async () => expect(await tcpListening(port)).toBe(false));
    expect(await manager.stop(port)).toBe(false);
  });

  it("reports a slow app as registered but not ready, and leaves it running", async () => {
    const port = await freePort();
    const result = await manager.expose({ port, command: `sleep 2; ${APP}`, readyTimeoutMs: 1000 });
    expect(result).toMatchObject({ ok: true, ready: false });
    await vi.waitFor(async () => expect(await tcpListening(port)).toBe(true), { timeout: 5000 });
  });

  it("logs the app's output", async () => {
    const port = await freePort();
    const result = await manager.expose({ port, command: `echo hello from the app; ${APP}` });
    expect(result.ok).toBe(true);
    if (result.ok) await vi.waitFor(async () => expect(await readFile(result.log, "utf-8")).toContain("hello from the app"));
  });
});
