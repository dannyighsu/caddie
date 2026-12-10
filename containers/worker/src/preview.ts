/**
 * Preview URLs — a coding session's running app, reachable from a browser.
 *
 * A cloud coding session can start its repo's app inside its own container and
 * ask for it to be exposed (`expose_preview`, harness/tools/preview-mcp.mjs).
 * The runner owns the app's process; this Worker owns the URL:
 *
 *   https://<preview id><PREVIEW_HOST_SUFFIX>/...
 *   e.g. https://<preview id>-preview.example.com/   (suffix `-preview.example.com`)
 *
 * The id is 128 random bits, one per (lane, port), and it is the only variable
 * thing in the hostname — the lane name never appears, so a URL says nothing
 * about whose session it is and cannot be guessed from one.
 *
 * The preview is a *first-level* name on the zone: one label, the id plus a
 * fixed label suffix (`-preview`). A second-level name (`<id>.preview.<zone>`)
 * would need an Advanced Certificate, because Universal SSL covers only
 * `<zone>` and `*.<zone>`. A bare `<id>.<zone>` won't do either: the Worker
 * route and the Access application would then match every other proxied host
 * on the zone too (`www`, `staging`, ...). The fixed label suffix is what lets
 * the route (`*-preview.<zone>/*`) and the Access application
 * (`*-preview.<zone>`) match previews and nothing else.
 *
 * Kept free of `cloudflare:` imports on purpose, so the parts that decide who
 * gets in and whether a container may be touched run under plain vitest
 * (preview.test.ts). The Durable Object glue is in index.ts.
 *
 * ## Who gets in
 *
 * Preview hostnames skip the executor's bearer check — a reviewer's browser has
 * no executor token — and sit behind a Cloudflare Access application on the
 * wildcard hostname instead. The Worker does not *trust* that Access is there:
 * every request must carry a `Cf-Access-Jwt-Assertion` that verifies against
 * the team's signing keys, for this application's audience. A missing Access
 * application, a policy someone set to Bypass, or a Worker with no Access
 * configuration all fail closed (403 / 503), never open.
 *
 * ## What it must never do
 *
 * Start a container. `getContainer(...).fetch()` through the library's own
 * `containerFetch` starts an instance that isn't running, and a preview URL is
 * something people click on hours later: a fresh container has nothing on the
 * app's port, and starting one is billable compute for anyone holding the
 * link. So the Durable Object answers preview requests through
 * `previewFetch` below, which goes to the running instance's TCP port directly
 * and returns the "asleep" page when there is no instance — it has no path that
 * starts one.
 */

/**
 * Marks a request the Worker forwarded to a lane's Durable Object as preview
 * traffic, carrying the preview id. Set only by the Worker after the Access
 * check; stripped from everything arriving from outside.
 */
export const PREVIEW_ID_HEADER = "x-caddie-preview-id";

/**
 * 16 random bytes in lowercase RFC 4648 base32, unpadded: 26 characters.
 * No `-` and no `.`, so an id can't itself end in a label suffix like
 * `-preview` or span two labels, and `<id><suffix>` parses back one way only.
 */
export const PREVIEW_ID_PATTERN = /^[a-z2-7]{26}$/;
const PREVIEW_ID_LENGTH = 26;

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** A new preview id: 128 bits from the platform CSPRNG, as a DNS-safe label. */
export function newPreviewId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

/**
 * Ports a preview may expose. The runner's own ports are excluded: 8080 is
 * what the Worker fronts behind the bearer token, and 8081 is the loopback
 * control broker. Exposing either at a URL that skips the bearer check would
 * be a way around it.
 */
export const RESERVED_PORTS: ReadonlySet<number> = new Set([8080, 8081]);

export function validPreviewPort(port: unknown): port is number {
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port >= 1024 &&
    port <= 65535 &&
    !RESERVED_PORTS.has(port)
  );
}

/**
 * `PREVIEW_HOST_SUFFIX`, checked and normalized: everything in a preview's
 * hostname after the id, starting with the label suffix — `-preview.<zone>` in
 * production, `-preview-test.<zone>` for the staging check. Lowercased, one
 * trailing dot dropped.
 *
 * Anything else is `undefined`, which means previews are off. In particular a
 * suffix in the old shape (`preview.example.com`, `.preview.example.com`) is
 * refused rather than glued onto an id as `<id>preview.example.com`: the label
 * suffix must start with `-`, must keep `<id><label suffix>` within DNS's 63
 * characters, and be followed by at least a two-label zone.
 */
export function previewHostSuffix(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const suffix = raw.trim().toLowerCase().replace(/\.$/, "");
  const match = /^(-[a-z0-9-]*[a-z0-9])\.((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)$/.exec(suffix);
  if (!match) return undefined;
  if (PREVIEW_ID_LENGTH + match[1].length > 63) return undefined;
  return suffix;
}

/**
 * Whether a request is for a preview hostname, and which.
 *
 *   undefined  not a preview hostname — the executor's own route. Includes
 *              every other host on the same zone (`www.<zone>`,
 *              `staging.<zone>`, the apex, `a.b.<zone>`) and any name with
 *              more than one label in front of the zone, so none of them ever
 *              sees Access's login or the "no such preview" page.
 *   null       one label ending in the label suffix, but not a well-formed id
 *   string     the preview id
 */
export function previewIdFromHost(host: string | null, suffix: string | undefined): string | null | undefined {
  const tail = previewHostSuffix(suffix);
  if (!tail || !host) return undefined;
  const name = host.toLowerCase().replace(/:\d+$/, "").replace(/\.$/, "");
  if (!name.endsWith(tail)) return undefined;
  const label = name.slice(0, -tail.length);
  // One DNS label, or it isn't a first-level preview name at all.
  if (!label || label.includes(".")) return undefined;
  return PREVIEW_ID_PATTERN.test(label) ? label : null;
}

/** A preview's URL. Throws on a suffix `previewHostSuffix` refuses; check that first. */
export function previewUrl(id: string, suffix: string): string {
  const tail = previewHostSuffix(suffix);
  if (!tail) throw new Error(`not a usable PREVIEW_HOST_SUFFIX: ${JSON.stringify(suffix)}`);
  if (!PREVIEW_ID_PATTERN.test(id)) throw new Error(`not a preview id: ${JSON.stringify(id)}`);
  return `https://${id}${tail}/`;
}

// ---------------------------------------------------------------------------
// Cloudflare Access
// ---------------------------------------------------------------------------

export interface AccessConfig {
  /** `<team>.cloudflareaccess.com`, with or without `https://`. */
  teamDomain: string;
  /** The Access application's Audience (AUD) tag. */
  aud: string;
}

interface Jwk extends JsonWebKey {
  kid?: string;
}

/** Fetches a team's signing keys. Injected so tests needn't reach Cloudflare. */
export type CertsFetcher = (certsUrl: string) => Promise<{ keys: Jwk[] }>;

const defaultCertsFetcher: CertsFetcher = async (url) => {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Access certs answered ${res.status}`);
  return (await res.json()) as { keys: Jwk[] };
};

/** Signing keys per team, kept for the life of the isolate with a short TTL. */
const certsCache = new Map<string, { keys: Jwk[]; at: number }>();
const CERTS_TTL_MS = 10 * 60_000;
/** A token naming a kid we don't have refetches — but not more often than this. */
const CERTS_REFETCH_MIN_MS = 30_000;

/** For tests: forget every cached key set. */
export function clearAccessCertsCache(): void {
  certsCache.clear();
}

export function normalizeTeamDomain(teamDomain: string): string {
  return teamDomain.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "").toLowerCase();
}

async function signingKey(cfg: AccessConfig, kid: string, fetchCerts: CertsFetcher, now: number): Promise<Jwk | undefined> {
  const team = normalizeTeamDomain(cfg.teamDomain);
  const url = `https://${team}/cdn-cgi/access/certs`;
  let cached = certsCache.get(team);
  const find = () => cached?.keys.find((k) => k.kid === kid);
  if (cached && now - cached.at < CERTS_TTL_MS && find()) return find();
  if (cached && find() === undefined && now - cached.at < CERTS_REFETCH_MIN_MS) return undefined;
  const fetched = await fetchCerts(url);
  cached = { keys: Array.isArray(fetched?.keys) ? fetched.keys : [], at: now };
  certsCache.set(team, cached);
  return find();
}

function base64UrlDecode(input: string): Uint8Array {
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(input.length / 4) * 4, "=");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function decodeJson(segment: string): Record<string, unknown> {
  return JSON.parse(new TextDecoder().decode(base64UrlDecode(segment))) as Record<string, unknown>;
}

export type AccessVerdict = { ok: true; email?: string } | { ok: false; reason: string };

/**
 * Verifies a Cloudflare Access application token: RS256, signed by one of the
 * team's current keys, issued by the team, for this application's audience,
 * and within its validity window. Anything else — including a token we can't
 * parse or keys we can't fetch — is a refusal.
 */
export async function verifyAccessJwt(
  token: string | null,
  cfg: AccessConfig,
  opts: { fetchCerts?: CertsFetcher; now?: number } = {}
): Promise<AccessVerdict> {
  if (!token) return { ok: false, reason: "no Cf-Access-Jwt-Assertion" };
  const now = opts.now ?? Date.now();
  const parts = token.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed token" };

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = decodeJson(parts[0]);
    payload = decodeJson(parts[1]);
  } catch {
    return { ok: false, reason: "malformed token" };
  }
  // Pinned, never read from the token: accepting the token's own `alg` is how
  // "alg: none" and key-confusion attacks get in.
  if (header.alg !== "RS256" || typeof header.kid !== "string") {
    return { ok: false, reason: "unexpected token algorithm" };
  }

  let jwk: Jwk | undefined;
  try {
    jwk = await signingKey(cfg, header.kid, opts.fetchCerts ?? defaultCertsFetcher, now);
  } catch (err) {
    return { ok: false, reason: `couldn't fetch Access signing keys: ${err instanceof Error ? err.message : err}` };
  }
  if (!jwk) return { ok: false, reason: "token signed by an unknown key" };

  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlDecode(parts[2]),
      new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
    );
  } catch {
    valid = false;
  }
  if (!valid) return { ok: false, reason: "bad signature" };

  const team = normalizeTeamDomain(cfg.teamDomain);
  if (payload.iss !== `https://${team}`) return { ok: false, reason: "wrong issuer" };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(cfg.aud)) return { ok: false, reason: "wrong audience" };
  const seconds = Math.floor(now / 1000);
  // A minute of leeway each way for clock skew between Access and this isolate.
  if (typeof payload.exp !== "number" || payload.exp < seconds - 60) return { ok: false, reason: "expired" };
  if (typeof payload.nbf === "number" && payload.nbf > seconds + 60) return { ok: false, reason: "not yet valid" };

  return { ok: true, email: typeof payload.email === "string" ? payload.email : undefined };
}

// ---------------------------------------------------------------------------
// The route
// ---------------------------------------------------------------------------

/** Where a preview id leads: a lane's Durable Object, and the app's port in it. */
export interface PreviewTarget {
  /** `DurableObjectId.toString()` of the lane's `CaddieRunner`. */
  runner: string;
  port: number;
}

export interface PreviewRouteDeps {
  access: Partial<AccessConfig>;
  /** The registry lookup. Must not touch a container. */
  lookup(id: string): Promise<PreviewTarget | null>;
  /** Hands the request to the lane's Durable Object (which decides if it's awake). */
  forward(target: PreviewTarget, request: Request): Promise<Response>;
  fetchCerts?: CertsFetcher;
  now?: number;
}

/** The cookie Access sets on an application's own hostname. */
const ACCESS_COOKIE = "CF_Authorization";

/**
 * Answers a request on a preview hostname.
 *
 * In order, and each step fails closed: the Worker must be configured for
 * Access, the request must carry a valid Access token, the id must be one we
 * issued. Only then is the request forwarded — minus the Access token and
 * cookie, which are the reviewer's credentials and none of the previewed app's
 * business: it is a branch of somebody's repo that nobody has reviewed yet.
 */
export async function handlePreviewRequest(id: string | null, request: Request, deps: PreviewRouteDeps): Promise<Response> {
  if (!deps.access.teamDomain || !deps.access.aud) {
    return page(503, "Previews aren't configured", "This Worker has no Cloudflare Access configuration (ACCESS_TEAM_DOMAIN and ACCESS_AUD), so it refuses every preview request rather than serving one unprotected.");
  }
  const verdict = await verifyAccessJwt(request.headers.get("cf-access-jwt-assertion"), deps.access as AccessConfig, {
    fetchCerts: deps.fetchCerts,
    now: deps.now,
  });
  if (!verdict.ok) {
    return page(403, "Forbidden", "This preview is only reachable through Cloudflare Access.");
  }
  if (!id) return page(404, "No such preview", "This preview link isn't one this install issued.");

  const target = await deps.lookup(id);
  if (!target) return page(404, "No such preview", "This preview link isn't one this install issued.");

  const headers = new Headers(request.headers);
  headers.delete("cf-access-jwt-assertion");
  headers.delete("authorization");
  const cookie = stripCookie(headers.get("cookie"), ACCESS_COOKIE);
  if (cookie) headers.set("cookie", cookie);
  else headers.delete("cookie");
  headers.set(PREVIEW_ID_HEADER, id);
  return deps.forward(target, new Request(request, { headers }));
}

function stripCookie(header: string | null, name: string): string {
  if (!header) return "";
  return header
    .split(";")
    .map((c) => c.trim())
    .filter((c) => c && c.split("=")[0] !== name)
    .join("; ");
}

// ---------------------------------------------------------------------------
// Inside the lane's Durable Object
// ---------------------------------------------------------------------------

/** What a lane's Durable Object keeps for one of its previews. */
export interface PreviewEntry {
  port: number;
  /** False once the runner's process for it is gone, or the container stopped. */
  active: boolean;
}

/**
 * How long after the session's own last activity preview traffic may still keep
 * a lane awake, by default. A reviewer clicking through a preview keeps it up;
 * a tab left open after the session went quiet can't hold an instance (billing,
 * and one of `max_instances` lanes) for longer than this.
 */
export const DEFAULT_PREVIEW_KEEP_AWAKE_MINUTES = 60;

/**
 * The keep-awake cap in milliseconds, from the Worker's optional
 * `PREVIEW_KEEP_AWAKE_MINUTES`. Unset or unparseable is the default; `0` turns
 * keep-awake off (preview traffic never renews the timeout).
 */
export function previewKeepAwakeMs(setting: string | undefined): number {
  const raw = setting?.trim();
  if (raw === undefined || raw === "" || !/^\d+$/.test(raw)) return DEFAULT_PREVIEW_KEEP_AWAKE_MINUTES * 60_000;
  return Number(raw) * 60_000;
}

/**
 * Whether this preview request should count as activity toward the lane's
 * `sleepAfter`. Only when all hold:
 *
 * - the container is running and the preview active — it renews a timeout,
 *   it never starts anything (that rule is `previewFetch`'s and stays);
 * - it is a plain HTTP request, not a WebSocket upgrade: a dev server's HMR
 *   socket reconnects on its own with nobody looking, so it isn't a person;
 * - the session itself was active within `keepAwakeMs`. Unknown counts as
 *   not recent: a lane with no recorded activity has nobody to vouch for it.
 */
export function previewKeepsAwake(o: {
  running: boolean;
  entry: PreviewEntry | null | undefined;
  request: Request;
  lastSessionActivity: number | undefined;
  now: number;
  keepAwakeMs: number;
}): boolean {
  if (!o.running || !o.entry?.active) return false;
  if ((o.request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") return false;
  if (o.keepAwakeMs <= 0 || o.lastSessionActivity === undefined) return false;
  return o.now - o.lastSessionActivity < o.keepAwakeMs;
}

/** The two things `previewFetch` needs from `ctx.container`. Nothing that starts one. */
export interface RunningContainer {
  readonly running: boolean;
  getTcpPort(port: number): { fetch(input: string, init: Request): Promise<Response> };
}

/**
 * Proxies one preview request into the lane's running container, or explains
 * why it can't. **Has no code path that starts a container**: when the lane
 * isn't running the answer is the asleep page and nothing else.
 *
 * Deliberately one level below the library's `switchPort` + `containerFetch`,
 * which is the same `getTcpPort(port).fetch()` behind a start-if-stopped and a
 * `renewActivityTimeout()`. The first is the cold start this must never cause.
 * The second, unconditionally, would let an open tab — a dev server's HMR socket
 * pings forever — keep a finished session's container awake indefinitely, so
 * whether a preview request renews the timeout is decided by the caller, with
 * `previewKeepsAwake`, and only within a cap.
 *
 * A WebSocket upgrade (a dev server's HMR) is passed through as-is: the
 * container's 101 response, socket and all, is what this returns.
 */
export async function previewFetch(
  container: RunningContainer | undefined,
  entry: PreviewEntry | null | undefined,
  request: Request
): Promise<Response> {
  if (!entry) return page(404, "No such preview", "This preview link isn't one this install issued.");
  if (!container?.running) {
    return page(
      503,
      "This preview is asleep",
      "The coding session's container has gone to sleep, and its preview with it. Ask the session to bring it back up — it will answer at this same address."
    );
  }
  if (!entry.active) return notServing();

  const headers = new Headers(request.headers);
  headers.delete(PREVIEW_ID_HEADER);
  const url = request.url.replace(/^https:/, "http:");
  try {
    return await container.getTcpPort(entry.port).fetch(url, new Request(request, { headers }));
  } catch {
    return notServing();
  }
}

function notServing(): Response {
  return page(
    502,
    "This preview isn't running",
    "The session's container is awake, but the app behind this preview isn't serving. Ask the session to expose the preview again."
  );
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A plain page: these are read by a person in a browser, not parsed. */
export function page(status: number, title: string, body: string): Response {
  const html =
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">` +
    `<title>${escapeHtml(title)}</title>` +
    `<body style="font:16px/1.5 system-ui,sans-serif;max-width:36em;margin:4em auto;padding:0 1em">` +
    `<h1 style="font-size:1.4em">${escapeHtml(title)}</h1><p>${escapeHtml(body)}</p></body>`;
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}
