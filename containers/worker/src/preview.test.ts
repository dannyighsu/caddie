/**
 * The preview route's two promises: nobody without a valid Cloudflare Access
 * token gets through, and nothing on this path ever starts a container.
 *
 * Plain vitest, no workerd: preview.ts keeps everything that decides those
 * things free of `cloudflare:` imports, so the real code runs here against a
 * real RSA key pair and a container double that records what was asked of it.
 */

import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PREVIEW_ID_HEADER,
  clearAccessCertsCache,
  handlePreviewRequest,
  newPreviewId,
  previewFetch,
  previewHostSuffix,
  previewIdFromHost,
  previewKeepAwakeMs,
  previewKeepsAwake,
  previewUrl,
  validPreviewPort,
  verifyAccessJwt,
  type CertsFetcher,
  type PreviewRouteDeps,
  type RunningContainer,
} from "./preview";

const TEAM = "caddie-test.cloudflareaccess.com";
const AUD = "aud-tag-for-previews";
const NOW = Date.UTC(2026, 11, 10, 1, 0, 0);
const ZONE = "example.com";
const SUFFIX = `-preview.${ZONE}`;

let signingKey: CryptoKey;
let otherKey: CryptoKey;
let jwks: { keys: JsonWebKey[] };

const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes)
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function rsaPair(): Promise<CryptoKeyPair> {
  return (await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"]
  )) as CryptoKeyPair;
}

beforeAll(async () => {
  const pair = await rsaPair();
  signingKey = pair.privateKey;
  otherKey = (await rsaPair()).privateKey;
  const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  jwks = { keys: [{ ...pub, kid: "kid-1", alg: "RS256" } as JsonWebKey] };
});

beforeEach(() => clearAccessCertsCache());

async function token(
  claims: Record<string, unknown> = {},
  opts: { key?: CryptoKey; header?: Record<string, unknown> } = {}
): Promise<string> {
  const seconds = Math.floor(NOW / 1000);
  const header = b64url(JSON.stringify({ alg: "RS256", kid: "kid-1", typ: "JWT", ...opts.header }));
  const payload = b64url(
    JSON.stringify({
      iss: `https://${TEAM}`,
      aud: [AUD],
      email: "reviewer@example.com",
      iat: seconds - 10,
      nbf: seconds - 10,
      exp: seconds + 3600,
      ...claims,
    })
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", opts.key ?? signingKey, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

const fetchCerts: CertsFetcher = async () => jwks as { keys: JsonWebKey[] & { kid?: string }[] };

function deps(overrides: Partial<PreviewRouteDeps> = {}) {
  const forward = vi.fn(async (_t, req: Request) => new Response(`proxied ${new URL(req.url).pathname}`));
  const lookup = vi.fn(async (id: string) => (id === KNOWN_ID ? { runner: "do-id", port: 3000 } : null));
  return {
    forward,
    lookup,
    deps: { access: { teamDomain: TEAM, aud: AUD }, lookup, forward, fetchCerts, now: NOW, ...overrides } as PreviewRouteDeps,
  };
}

const KNOWN_ID = newPreviewId();

function previewRequest(jwt?: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (jwt) headers.set("cf-access-jwt-assertion", jwt);
  return new Request(`https://${KNOWN_ID}${SUFFIX}/dashboard`, { ...init, headers });
}

describe("preview ids and hostnames", () => {
  it("ids are 26 base32 characters and don't repeat", () => {
    const ids = new Set(Array.from({ length: 200 }, () => newPreviewId()));
    expect(ids.size).toBe(200);
    for (const id of ids) expect(id).toMatch(/^[a-z2-7]{26}$/);
  });

  it("recognises a first-level <id>-preview.<zone> name", () => {
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}`, SUFFIX)).toBe(KNOWN_ID);
    // Case, a port, a trailing dot (fully qualified), or all three.
    expect(previewIdFromHost(`${KNOWN_ID.toUpperCase()}-PREVIEW.EXAMPLE.COM`, SUFFIX)).toBe(KNOWN_ID);
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}:443`, SUFFIX)).toBe(KNOWN_ID);
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}.`, SUFFIX)).toBe(KNOWN_ID);
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}.:8443`, SUFFIX)).toBe(KNOWN_ID);
    // The setting may itself carry a trailing dot or capitals.
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}`, "-Preview.Example.com.")).toBe(KNOWN_ID);
  });

  it("a label ending in the suffix that isn't an id is a preview host with no preview", () => {
    expect(previewIdFromHost(`not-an-id${SUFFIX}`, SUFFIX)).toBeNull();
    expect(previewIdFromHost(`${KNOWN_ID}x${SUFFIX}`, SUFFIX)).toBeNull();
    expect(previewIdFromHost(`${KNOWN_ID}-preview${SUFFIX}`, SUFFIX)).toBeNull();
  });

  it("every other host on the zone falls through to the executor route", () => {
    for (const host of [
      ZONE,
      `www.${ZONE}`,
      `staging.${ZONE}`,
      `staging.${ZONE}:443`,
      `sftp.${ZONE}.`,
      `foo.bar.${ZONE}`,
      `preview.${ZONE}`,
      `${KNOWN_ID}.${ZONE}`,
      `${KNOWN_ID}.preview.${ZONE}`,
      // More than one label in front of the zone is never a first-level preview name.
      `a.${KNOWN_ID}${SUFFIX}`,
      `${KNOWN_ID}.x${SUFFIX}`,
      // Only the label suffix, no id.
      SUFFIX.slice(1),
      // Another zone that merely ends the same way.
      `${KNOWN_ID}-preview.notexample.com`,
      `${KNOWN_ID}-preview.example.com.evil.com`,
      "caddie-runner.acct.workers.dev",
    ]) {
      expect(previewIdFromHost(host, SUFFIX), host).toBeUndefined();
    }
  });

  it("production and staging suffixes on one zone don't claim each other's hosts", () => {
    const staging = `-preview-test.${ZONE}`;
    expect(previewIdFromHost(`${KNOWN_ID}-preview-test.${ZONE}`, staging)).toBe(KNOWN_ID);
    expect(previewIdFromHost(`${KNOWN_ID}-preview-test.${ZONE}`, SUFFIX)).toBeUndefined();
    expect(previewIdFromHost(`${KNOWN_ID}${SUFFIX}`, staging)).toBeUndefined();
  });

  it("previews are off unless the suffix is of the form -<label>.<zone>", () => {
    for (const suffix of [
      undefined,
      "",
      // The old second-level shape: would otherwise glue the id on as `<id>preview.example.com`.
      "preview.example.com",
      ".preview.example.com",
      // No zone, a one-label zone, or a label suffix that ends badly.
      "-preview",
      "-preview.com",
      "-.example.com",
      "-preview-.example.com",
      "-pre view.example.com",
      // `<id><label suffix>` would be longer than a DNS label's 63 characters.
      `-${"x".repeat(37)}.example.com`,
    ]) {
      expect(previewHostSuffix(suffix), String(suffix)).toBeUndefined();
      expect(previewIdFromHost(`${KNOWN_ID}${suffix ?? ""}`, suffix), String(suffix)).toBeUndefined();
    }
    expect(previewHostSuffix(`-${"x".repeat(36)}.example.com`)).toBe(`-${"x".repeat(36)}.example.com`);
    expect(previewHostSuffix(" -Preview.Example.COM. ")).toBe("-preview.example.com");
  });

  it("builds the URL it parses", () => {
    const url = previewUrl(KNOWN_ID, SUFFIX);
    expect(url).toBe(`https://${KNOWN_ID}-preview.example.com/`);
    expect(previewIdFromHost(new URL(url).host, SUFFIX)).toBe(KNOWN_ID);
    expect(previewUrl(KNOWN_ID, "-preview-test.example.com.")).toBe(`https://${KNOWN_ID}-preview-test.example.com/`);
    expect(() => previewUrl(KNOWN_ID, "preview.example.com")).toThrow();
    expect(() => previewUrl("not-an-id", SUFFIX)).toThrow();
  });

  it("never exposes the runner's own ports", () => {
    expect(validPreviewPort(3000)).toBe(true);
    for (const port of [8080, 8081, 80, 0, 70000, 3000.5, "3000"]) expect(validPreviewPort(port)).toBe(false);
  });
});

describe("Access token verification", () => {
  it("accepts a token from the team, for this application, in date", async () => {
    expect(await verifyAccessJwt(await token(), { teamDomain: TEAM, aud: AUD }, { fetchCerts, now: NOW })).toEqual({
      ok: true,
      email: "reviewer@example.com",
    });
  });

  it("accepts the team domain written as a URL", async () => {
    const verdict = await verifyAccessJwt(await token(), { teamDomain: `https://${TEAM}/`, aud: AUD }, { fetchCerts, now: NOW });
    expect(verdict.ok).toBe(true);
  });

  it.each([
    ["no token at all", async () => null],
    ["garbage", async () => "not.a.jwt"],
    ["two segments", async () => "abc.def"],
    ["signed by another key", () => token({}, { key: otherKey })],
    ["an unknown kid", () => token({}, { header: { kid: "kid-2" } })],
    ["alg none", async () => (await token({}, { header: { alg: "none" } })).replace(/\.[^.]+$/, ".")],
    ["HS256", () => token({}, { header: { alg: "HS256" } })],
    ["another Access application", () => token({ aud: ["some-other-app"] })],
    ["another team", () => token({ iss: "https://someone-else.cloudflareaccess.com" })],
    ["expired", () => token({ exp: Math.floor(NOW / 1000) - 120 })],
    ["not yet valid", () => token({ nbf: Math.floor(NOW / 1000) + 600 })],
    ["no exp", () => token({ exp: undefined })],
  ])("refuses %s", async (_name, make) => {
    const verdict = await verifyAccessJwt(await make(), { teamDomain: TEAM, aud: AUD }, { fetchCerts, now: NOW });
    expect(verdict.ok).toBe(false);
  });

  it("refuses a tampered payload", async () => {
    const [h, , s] = (await token()).split(".");
    const forged = b64url(JSON.stringify({ iss: `https://${TEAM}`, aud: [AUD], exp: Math.floor(NOW / 1000) + 3600, email: "x@y" }));
    const verdict = await verifyAccessJwt(`${h}.${forged}.${s}`, { teamDomain: TEAM, aud: AUD }, { fetchCerts, now: NOW });
    expect(verdict.ok).toBe(false);
  });

  it("fails closed when the team's keys can't be fetched", async () => {
    const verdict = await verifyAccessJwt(
      await token(),
      { teamDomain: TEAM, aud: AUD },
      { fetchCerts: async () => { throw new Error("network down"); }, now: NOW }
    );
    expect(verdict.ok).toBe(false);
  });

  it("caches the team's keys", async () => {
    const counted = vi.fn(fetchCerts);
    for (let i = 0; i < 3; i++) {
      await verifyAccessJwt(await token(), { teamDomain: TEAM, aud: AUD }, { fetchCerts: counted, now: NOW });
    }
    expect(counted).toHaveBeenCalledTimes(1);
  });
});

describe("the preview route", () => {
  it("refuses everything when the Worker has no Access configuration", async () => {
    for (const access of [{}, { teamDomain: TEAM }, { aud: AUD }]) {
      const { deps: d, forward, lookup } = deps({ access });
      const res = await handlePreviewRequest(KNOWN_ID, previewRequest(await token()), d);
      expect(res.status).toBe(503);
      expect(forward).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
    }
  });

  it("refuses a request with no Access token, before looking anything up", async () => {
    const { deps: d, forward, lookup } = deps();
    const res = await handlePreviewRequest(KNOWN_ID, previewRequest(), d);
    expect(res.status).toBe(403);
    expect(lookup).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it("ignores a bearer token — previews are Access-only", async () => {
    const { deps: d, forward } = deps();
    const res = await handlePreviewRequest(KNOWN_ID, previewRequest(undefined, { headers: { authorization: "Bearer executor-token" } }), d);
    expect(res.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  });

  it("refuses an invalid Access token", async () => {
    const { deps: d, forward } = deps();
    const res = await handlePreviewRequest(KNOWN_ID, previewRequest(await token({ aud: ["other"] })), d);
    expect(res.status).toBe(403);
    expect(forward).not.toHaveBeenCalled();
  });

  it("404s an id it never issued, without forwarding", async () => {
    const { deps: d, forward } = deps();
    const res = await handlePreviewRequest(newPreviewId(), previewRequest(await token()), d);
    expect(res.status).toBe(404);
    expect(forward).not.toHaveBeenCalled();
    const malformed = await handlePreviewRequest(null, previewRequest(await token()), d);
    expect(malformed.status).toBe(404);
  });

  it("forwards a valid request to the lane, marked, without the reviewer's credentials", async () => {
    const { deps: d, forward } = deps();
    const jwt = await token();
    const res = await handlePreviewRequest(
      KNOWN_ID,
      previewRequest(jwt, { headers: { cookie: `CF_Authorization=${jwt}; session=abc`, authorization: "Bearer x" } }),
      d
    );
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("proxied /dashboard");
    const [target, forwarded] = forward.mock.calls[0];
    expect(target).toEqual({ runner: "do-id", port: 3000 });
    expect(forwarded.headers.get(PREVIEW_ID_HEADER)).toBe(KNOWN_ID);
    expect(forwarded.headers.get("cf-access-jwt-assertion")).toBeNull();
    expect(forwarded.headers.get("authorization")).toBeNull();
    expect(forwarded.headers.get("cookie")).toBe("session=abc");
  });
});

/** A container double that records every way it was touched. */
function container(running: boolean) {
  const fetch = vi.fn(async (url: string, req: Request) =>
    new Response(`app saw ${url} ${req.headers.get(PREVIEW_ID_HEADER) ?? "(no marker)"}`)
  );
  const getTcpPort = vi.fn((_port: number) => ({ fetch }));
  const start = vi.fn();
  return { double: { running, getTcpPort, start } as RunningContainer & { start: typeof start }, getTcpPort, fetch, start };
}

const marked = () =>
  new Request(`https://${KNOWN_ID}${SUFFIX}/x?y=1`, { headers: { [PREVIEW_ID_HEADER]: KNOWN_ID } });

describe("inside the lane: no cold starts", () => {
  it("answers the asleep page when the container isn't running, and touches nothing", async () => {
    const c = container(false);
    const res = await previewFetch(c.double, { port: 3000, active: true }, marked());
    expect(res.status).toBe(503);
    expect(await res.text()).toMatch(/asleep/i);
    expect(c.getTcpPort).not.toHaveBeenCalled();
    expect(c.start).not.toHaveBeenCalled();
  });

  it("answers the asleep page when the object has no container at all", async () => {
    const res = await previewFetch(undefined, { port: 3000, active: true }, marked());
    expect(res.status).toBe(503);
  });

  it("doesn't reach a port whose preview was withdrawn, even while awake", async () => {
    const c = container(true);
    const res = await previewFetch(c.double, { port: 3000, active: false }, marked());
    expect(res.status).toBe(502);
    expect(c.getTcpPort).not.toHaveBeenCalled();
  });

  it("404s an id the lane doesn't know", async () => {
    const c = container(true);
    expect((await previewFetch(c.double, undefined, marked())).status).toBe(404);
    expect(c.getTcpPort).not.toHaveBeenCalled();
  });

  it("proxies to the app's port on a running container, over plain http, without the marker", async () => {
    const c = container(true);
    const res = await previewFetch(c.double, { port: 3000, active: true }, marked());
    expect(res.status).toBe(200);
    expect(c.getTcpPort).toHaveBeenCalledWith(3000);
    expect(await res.text()).toBe(`app saw http://${KNOWN_ID}${SUFFIX}/x?y=1 (no marker)`);
    expect(c.start).not.toHaveBeenCalled();
  });

  it("says the app isn't serving when nothing listens on the port", async () => {
    const c = container(true);
    c.fetch.mockRejectedValueOnce(new Error("connection refused"));
    const res = await previewFetch(c.double, { port: 3000, active: true }, marked());
    expect(res.status).toBe(502);
    expect(c.start).not.toHaveBeenCalled();
  });
});

describe("preview traffic and the lane's sleep timer", () => {
  const MIN = 60_000;
  const base = {
    running: true,
    entry: { port: 3000, active: true },
    request: new Request("https://x/"),
    lastSessionActivity: NOW - 10 * MIN,
    now: NOW,
    keepAwakeMs: 60 * MIN,
  };

  it("keeps a running lane awake within the cap after the session's own activity", () => {
    expect(previewKeepsAwake(base)).toBe(true);
    expect(previewKeepsAwake({ ...base, lastSessionActivity: NOW - 59 * MIN })).toBe(true);
  });

  it("stops at the cap", () => {
    expect(previewKeepsAwake({ ...base, lastSessionActivity: NOW - 60 * MIN })).toBe(false);
    expect(previewKeepsAwake({ ...base, lastSessionActivity: NOW - 6 * 60 * MIN })).toBe(false);
  });

  it("never counts for a lane with no recorded session activity", () => {
    expect(previewKeepsAwake({ ...base, lastSessionActivity: undefined })).toBe(false);
  });

  it("never counts when the lane isn't running or the preview isn't active", () => {
    expect(previewKeepsAwake({ ...base, running: false })).toBe(false);
    expect(previewKeepsAwake({ ...base, entry: { port: 3000, active: false } })).toBe(false);
    expect(previewKeepsAwake({ ...base, entry: undefined })).toBe(false);
  });

  it("doesn't count a WebSocket upgrade, which a dev server's HMR makes with nobody looking", () => {
    const upgrade = new Request("https://x/", { headers: { Upgrade: "WebSocket", Connection: "Upgrade" } });
    expect(previewKeepsAwake({ ...base, request: upgrade })).toBe(false);
  });

  it("is off when the cap is 0", () => {
    expect(previewKeepsAwake({ ...base, keepAwakeMs: 0 })).toBe(false);
  });

  it("reads the cap from PREVIEW_KEEP_AWAKE_MINUTES, defaulting to 60", () => {
    expect(previewKeepAwakeMs(undefined)).toBe(60 * MIN);
    expect(previewKeepAwakeMs("")).toBe(60 * MIN);
    expect(previewKeepAwakeMs("nonsense")).toBe(60 * MIN);
    expect(previewKeepAwakeMs("-5")).toBe(60 * MIN);
    expect(previewKeepAwakeMs(" 5 ")).toBe(5 * MIN);
    expect(previewKeepAwakeMs("0")).toBe(0);
  });
});
