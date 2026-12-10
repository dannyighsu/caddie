#!/usr/bin/env node
/**
 * End-to-end check of preview URLs (MAT-179) against a *deployed* executor
 * Worker — meant for a staging deployment under its own name, so production
 * lanes are never touched. containers/README.md, "Verifying previews end to
 * end", has the setup; this is the part that runs.
 *
 *   node containers/worker/scripts/verify-preview.mjs [--skip-sleep] [--access-only] [--lane <name>]
 *
 * Env:
 *   WORKER_URL               the staging Worker, e.g. https://caddie-runner-preview-test.<sub>.workers.dev
 *   EXECUTOR_TOKEN           that Worker's executor token
 *   CLAUDE_CODE_OAUTH_TOKEN  model credential for the one agent run
 *   PREVIEW_HOST_SUFFIX      what the Worker has, e.g. -preview-test.example.com
 *                            (previews are then <id>-preview-test.example.com)
 *   ACCESS_CLIENT_ID         an Access service token allowed by the preview
 *   ACCESS_CLIENT_SECRET     application's policy (a Service Auth rule)
 *   PREVIEW_KEEP_AWAKE_MINUTES  what the Worker has; needed for steps 6–7. Set it
 *                            low on staging (5): the wait is about cap + 20 min
 *
 * What it proves, in order:
 *   1. Access is in front of the preview hostname (or, if it isn't, that the
 *      Worker refuses on its own — fail closed).
 *   2. A request Access lets through is verified by the Worker and routed.
 *      2b. A made-up non-preview host on the same zone gets neither Access's
 *      login nor a preview page: the route and the Access app match only
 *      `*<suffix>`.
 *   3. An agent run on the `cloud-preview` profile can call `expose_preview`,
 *      and the runner registers the port and hands back a URL.
 *   4. After that run has *ended*, the URL serves the app (the runner owns the
 *      process), with the Access credentials stripped and no runner secrets in
 *      the app's environment.
 *   5. A WebSocket upgrade passes through (HMR).
 *   6. Preview traffic keeps the container awake, but only for
 *      PREVIEW_KEEP_AWAKE_MINUTES after the session's own last activity:
 *      hitting the URL once a minute, the lane is still up past the normal
 *      `sleepAfter`, and sleeps once the cap has run out. The URL then shows
 *      the asleep page.
 *   7. Requests to a sleeping lane's preview do not start it.
 *
 * Steps 6–7 take up to ~25 minutes; `--skip-sleep` stops after 5.
 * `--access-only` runs steps 1–2b and stops: no agent run, no container. Run it
 * once with the Access application's policy temporarily removed to see the
 * Worker refuse on its own (step 1 then expects the Worker's 403).
 */

import { connect } from "node:tls";
import { randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const SKIP_SLEEP = args.includes("--skip-sleep");
const ACCESS_ONLY = args.includes("--access-only");
const laneArg = args.indexOf("--lane");
const LANE = laneArg >= 0 ? args[laneArg + 1] : `preview-e2e-${Date.now().toString(36)}`;
const MIN = 60_000;
/** The Worker's `sleepAfter` (CaddieRunner in src/index.ts). */
const SLEEP_AFTER_MIN = 15;
const RUN_TIMEOUT_MS = 20 * 60_000;

const env = (name) => {
  const v = process.env[name];
  if (!v) {
    console.error(`missing ${name} — see the header of this file`);
    process.exit(2);
  }
  return v;
};
const WORKER = env("WORKER_URL").replace(/\/+$/, "");
const TOKEN = env("EXECUTOR_TOKEN");
const MODEL_TOKEN = ACCESS_ONLY ? "" : env("CLAUDE_CODE_OAUTH_TOKEN");
const SUFFIX = env("PREVIEW_HOST_SUFFIX").trim().toLowerCase().replace(/\.$/, "");
if (!/^-[a-z0-9-]*[a-z0-9]\.[a-z0-9.-]+\.[a-z0-9-]+$/.test(SUFFIX)) {
  console.error(`PREVIEW_HOST_SUFFIX should be -<label>.<zone>, e.g. -preview-test.example.com; got ${SUFFIX}`);
  process.exit(2);
}
// The zone: a made-up host on it that isn't a preview name must not reach the preview path.
const ZONE = SUFFIX.slice(SUFFIX.indexOf(".") + 1);
const KEEP_AWAKE_MIN = ACCESS_ONLY || SKIP_SLEEP ? 0 : Number(env("PREVIEW_KEEP_AWAKE_MINUTES"));
if (!Number.isInteger(KEEP_AWAKE_MIN) || KEEP_AWAKE_MIN < 0) {
  console.error("PREVIEW_KEEP_AWAKE_MINUTES should be a whole number of minutes, as set on the Worker");
  process.exit(2);
}
if (KEEP_AWAKE_MIN > 15) console.log(`note: PREVIEW_KEEP_AWAKE_MINUTES=${KEEP_AWAKE_MIN} makes steps 6–7 take ~${KEEP_AWAKE_MIN + 20} min; staging normally sets 5`);
let sessionLastSeen;
const ACCESS = { "CF-Access-Client-Id": env("ACCESS_CLIENT_ID"), "CF-Access-Client-Secret": env("ACCESS_CLIENT_SECRET") };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const pass = (msg) => console.log(`  PASS  ${msg}`);
const fail = (msg) => {
  failures++;
  console.log(`  FAIL  ${msg}`);
};
const step = (msg) => console.log(`\n${msg}`);

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
const randomId = () => Array.from(randomBytes(26), (b) => BASE32[b & 31]).join("");

const executor = (path, init = {}) =>
  fetch(`${WORKER}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, "x-caddie-lane": LANE, "content-type": "application/json", ...init.headers },
  });

async function laneState() {
  const res = await executor("/lane/state");
  if (!res.ok) throw new Error(`/lane/state answered ${res.status}`);
  return res.json();
}

console.log(`Worker ${WORKER}, lane ${LANE}, previews at *${SUFFIX}`);

// 1 ─────────────────────────────────────────────────────────────────────────
step("1. Without credentials, a preview hostname is refused");
{
  const res = await fetch(`https://${randomId()}${SUFFIX}/`, { redirect: "manual" });
  const location = res.headers.get("location") ?? "";
  const text = res.status === 403 ? await res.text() : "";
  if ((res.status === 302 || res.status === 303) && /cloudflareaccess\.com/.test(location)) {
    pass(`Access is in front: ${res.status} to the Access login`);
  } else if (res.status === 403 && /only reachable through Cloudflare Access/.test(text)) {
    console.log("  NOTE  Access did NOT intercept this request — check the Access application covers *" + SUFFIX);
    pass("…but the Worker refused it on its own (fail closed): 403");
  } else {
    fail(`expected a redirect to Access (or the Worker's 403), got ${res.status} ${location}`);
  }
}

// 2 ─────────────────────────────────────────────────────────────────────────
step("2. Through Access, the Worker verifies the token and routes by id");
{
  const res = await fetch(`https://${randomId()}${SUFFIX}/`, { headers: ACCESS, redirect: "manual" });
  const text = await res.text();
  if (res.status === 404 && /No such preview/.test(text)) pass("an unknown id is a 404 from the Worker — the Access JWT verified");
  else if (res.status === 403 && /only reachable through Cloudflare Access/.test(text))
    fail("the Worker rejected Access's token: check ACCESS_TEAM_DOMAIN and ACCESS_AUD on the Worker");
  else if (res.status === 503 && /aren't configured/.test(text)) fail("the Worker has no Access configuration (ACCESS_TEAM_DOMAIN / ACCESS_AUD)");
  else fail(`expected the Worker's 404, got ${res.status}: ${text.slice(0, 200)}`);
}

// 2b ────────────────────────────────────────────────────────────────────────
step(`2b. A made-up host on ${ZONE} that isn't a preview name is neither Access's nor the preview route's`);
{
  const host = `caddie-verify-${randomId().slice(0, 10)}.${ZONE}`;
  try {
    const res = await fetch(`https://${host}/`, { headers: ACCESS, redirect: "manual" });
    const location = res.headers.get("location") ?? "";
    const text = await res.text();
    if (/cloudflareaccess\.com/.test(location)) fail(`${host} was sent to the Access login: the Access application covers more than *${SUFFIX}`);
    else if (/No such preview|only reachable through Cloudflare Access|Previews aren't configured/.test(text))
      fail(`${host} reached the preview route: the Worker route covers more than *${SUFFIX}/*`);
    else pass(`${host} answered ${res.status}, not a preview page (522 is expected with a *.${ZONE} wildcard record)`);
  } catch (err) {
    pass(`${host} didn't connect (${err.cause?.code ?? err.message}) — no wildcard DNS record, nothing to route`);
  }
}

if (ACCESS_ONLY) {
  console.log(failures ? `\n${failures} check(s) failed.` : "\nAccess checks passed.");
  process.exit(failures ? 1 : 0);
}

// 3 ─────────────────────────────────────────────────────────────────────────
step(`3. An agent run on lane ${LANE} exposes the fixture app (cold start can take a few minutes)`);
let url;
{
  const prompt =
    "Call the expose_preview tool with port 3000 and command " +
    "`node /caddie/containers/worker/scripts/preview-fixture.mjs`. " +
    "Then answer with the preview URL it returned and nothing else. Use no other tool.";
  const body = JSON.stringify({
    input: {
      prompt,
      profile: "cloud-preview",
      identity: { trustTier: "team", senderIdentity: "preview verifier", originChannel: "portal" },
    },
    env: { CLAUDE_CODE_OAUTH_TOKEN: MODEL_TOKEN },
  });
  let runId;
  const startDeadline = Date.now() + 10 * 60_000;
  while (!runId && Date.now() < startDeadline) {
    const res = await executor("/run", { method: "POST", body });
    if (res.ok) runId = (await res.json()).runId;
    else if (res.status === 503 || res.status === 500) await sleep(10_000); // warming up
    else {
      fail(`POST /run answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      break;
    }
  }
  if (runId) {
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let status;
    while (Date.now() < deadline) {
      const res = await executor(`/run/${runId}`);
      status = res.ok ? await res.json() : null;
      if (status?.status === "done") {
        sessionLastSeen = Date.now();
        break;
      }
      await sleep(5000);
    }
    const text = status?.result?.rawText ?? "";
    const match = new RegExp(`https://[a-z2-7]{26}${SUFFIX.replace(/\./g, "\\.")}/`).exec(text);
    if (match) {
      url = match[0];
      pass(`expose_preview returned ${url}`);
    } else {
      fail(`no preview URL in the run's answer: ${JSON.stringify(text).slice(0, 500)}`);
    }
  } else if (!failures) fail("the Worker never accepted the run");
}

if (url) {
  sessionLastSeen ??= Date.now();
  const host = new URL(url).host;

  // 4 ───────────────────────────────────────────────────────────────────────
  step("4. With the run over, the URL serves the app the runner owns");
  {
    const res = await fetch(`${url}hello?x=1`, { headers: { ...ACCESS, cookie: "theirs=1" }, redirect: "manual" });
    const text = await res.text();
    let app;
    try {
      app = JSON.parse(text);
    } catch {
      app = null;
    }
    if (res.status === 200 && app?.marker === "preview-fixture-ok") {
      pass("200 from the fixture app, after the turn that started it ended");
      app.path === "/hello?x=1" ? pass("path and query preserved") : fail(`path arrived as ${app.path}`);
      !app.headers["cf-access-jwt-assertion"] ? pass("Access JWT stripped") : fail("the app received Cf-Access-Jwt-Assertion");
      !/CF_Authorization/.test(app.headers.cookie ?? "") ? pass("CF_Authorization cookie stripped") : fail("the app received CF_Authorization");
      !app.headers.authorization ? pass("no Authorization header reached the app") : fail("the app received an Authorization header");
      app.env.PORT === "3000" && app.env.PREVIEW_URL === url ? pass("PORT and PREVIEW_URL set") : fail(`app env ${JSON.stringify(app.env)}`);
      !app.env.EXECUTOR_TOKEN && !app.env.CLAUDE_CODE_OAUTH_TOKEN
        ? pass("no executor or model token in the app's environment")
        : fail(`credentials reached the app: ${JSON.stringify(app.env)}`);
    } else {
      fail(`expected the fixture's JSON, got ${res.status}: ${text.slice(0, 300)}`);
    }
  }

  // 5 ───────────────────────────────────────────────────────────────────────
  step("5. A WebSocket upgrade passes through");
  {
    const got = await new Promise((done) => {
      let buf = Buffer.alloc(0);
      const socket = connect({ host, port: 443, servername: host }, () => {
        socket.write(
          `GET /hmr HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
            `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${randomBytes(16).toString("base64")}\r\n` +
            `CF-Access-Client-Id: ${ACCESS["CF-Access-Client-Id"]}\r\nCF-Access-Client-Secret: ${ACCESS["CF-Access-Client-Secret"]}\r\n\r\n`
        );
      });
      const finish = () => {
        socket.destroy();
        done(buf.toString("latin1"));
      };
      socket.on("data", (d) => {
        buf = Buffer.concat([buf, d]);
        if (buf.includes("preview-fixture-ws-ok")) finish();
      });
      socket.on("error", finish);
      socket.on("end", finish);
      setTimeout(finish, 15_000);
    });
    /^HTTP\/1\.1 101/.test(got) ? pass("101 Switching Protocols") : fail(`no 101: ${got.split("\r\n")[0] || "(nothing)"}`);
    got.includes("preview-fixture-ws-ok") ? pass("the app's WebSocket frame arrived") : fail("the app's frame never arrived");
  }

  // 6–7 ─────────────────────────────────────────────────────────────────────
  const state = await laneState().catch((err) => ({ error: String(err) }));
  state.running ? pass(`lane is running, previews ${JSON.stringify(state.previews)}`) : fail(`lane state ${JSON.stringify(state)}`);

  if (SKIP_SLEEP) {
    console.log("\n--skip-sleep: not waiting for the lane to sleep (steps 6–7).");
  } else {
    // The session's own last request to the lane was the run's final poll;
    // /lane/state is RPC and counts for nothing. Preview traffic may renew the
    // timer until KEEP_AWAKE_MIN after that, so the lane sleeps about
    // SLEEP_AFTER_MIN after the cap runs out. With a cap of at least 3 minutes
    // it must still be up a couple of minutes past a plain sleepAfter, which is
    // what proves preview traffic renewed it.
    const awakeCheck = KEEP_AWAKE_MIN >= 3 ? sessionLastSeen + (SLEEP_AFTER_MIN + 2) * MIN : null;
    const deadline = sessionLastSeen + (KEEP_AWAKE_MIN + SLEEP_AFTER_MIN + 5) * MIN;
    step(
      KEEP_AWAKE_MIN
        ? `6. Preview traffic keeps the lane awake for ${KEEP_AWAKE_MIN} min after the session, then lets it sleep (up to ${Math.round((deadline - Date.now()) / MIN)} min)`
        : "6. With keep-awake off, preview traffic does not keep the lane awake (up to 25 min)"
    );
    const minutes = () => ((Date.now() - sessionLastSeen) / MIN).toFixed(0);
    let asleep = false;
    let awakeChecked = false;
    while (Date.now() < deadline) {
      await sleep(MIN);
      const res = await fetch(url, { headers: ACCESS, redirect: "manual" });
      const text = await res.text();
      if (res.status === 503 && /asleep/i.test(text)) {
        asleep = true;
        if (awakeCheck && !awakeChecked) {
          fail(`asleep ~${minutes()} min after the session, before ${SLEEP_AFTER_MIN + 2} min — preview traffic didn't keep it awake`);
        } else {
          pass(`asleep page ~${minutes()} min after the session's last activity`);
        }
        break;
      }
      if (awakeCheck && !awakeChecked && Date.now() >= awakeCheck) {
        awakeChecked = true;
        res.status === 200
          ? pass(`still serving ~${minutes()} min after the session, past the ${SLEEP_AFTER_MIN} min sleepAfter: preview traffic renewed it`)
          : fail(`~${minutes()} min after the session the preview answered ${res.status}`);
      }
      console.log(`  …${minutes()} min: ${res.status}`);
    }
    if (!asleep) fail(`the lane was still serving ${minutes()} min after the session — past the cap, preview traffic is still keeping it awake`);

    if (asleep) {
      step("7. Requests to the sleeping lane's preview don't start it");
      const before = await laneState();
      before.running ? fail("lane reports running right after the asleep page") : pass("lane is not running");
      Object.values(before.previews).every((p) => !p.active)
        ? pass("its previews were withdrawn on stop")
        : fail(`previews still active after stop: ${JSON.stringify(before.previews)}`);
      for (let i = 0; i < 5; i++) {
        const res = await fetch(`${url}?n=${i}`, { headers: ACCESS, redirect: "manual" });
        if (res.status !== 503) fail(`request ${i} answered ${res.status}, not the asleep page`);
        await sleep(2000);
      }
      await sleep(30_000);
      const after = await laneState();
      after.running ? fail("the lane is running again — a preview request started it") : pass("still not running 30s after five preview requests");
    }
  }
}

console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
process.exit(failures ? 1 : 0);
