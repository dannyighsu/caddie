#!/usr/bin/env node
/**
 * Writes wrangler.staging.toml for the preview end-to-end check
 * (containers/README.md, "Verifying previews end to end"):
 *
 *   node scripts/staging-config.mjs <preview host suffix> <zone> [name]
 *   node scripts/staging-config.mjs -preview-test.example.com example.com
 *
 * The suffix is the staging Worker's PREVIEW_HOST_SUFFIX: a label suffix
 * ending in `-preview-test`, then the zone, so staging previews are
 * `<id>-preview-test.<zone>` — first-level names, like production's
 * `<id>-preview.<zone>`, that production's `*-preview.<zone>/*` route and
 * Access application don't match. (Pass it after `--` if your shell or npm
 * would read the leading dash as an option; this script doesn't care.)
 *
 * From wrangler.toml, with exactly these differences, so nothing the staging
 * Worker does can reach a production resource:
 *
 *   - the Worker is `<name>` (default caddie-runner-preview-test), so its
 *     Durable Object namespaces are its own;
 *   - the container application is named `<name>` too, not the derived
 *     `<worker>-caddierunner`;
 *   - the `[[r2_buckets]]` binding is dropped. It is production's dev-env
 *     snapshot bucket, and the staging Worker (and the agent run it hosts)
 *     must not be able to write to it. Without it `dev-env` builds in full,
 *     which the check never needs anyway;
 *   - the preview route is set to `*<suffix>/*` on `<zone>`, e.g.
 *     `*-preview-test.example.com/*`;
 *   - `preview_urls = false`, which otherwise defaults on alongside
 *     workers.dev and adds per-version URLs nothing here needs.
 *
 * `workers_dev = true` comes from wrangler.toml and must stay: the verifier
 * drives the Worker at its workers.dev URL, and wrangler turns workers.dev off
 * for a config with routes unless it is set.
 *
 * Written next to wrangler.toml because the image path is relative to the
 * config file. Never commit the output.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const [suffix, zone, name = "caddie-runner-preview-test"] = process.argv.slice(2).filter((a) => a !== "--");
if (!suffix || !zone || !suffix.endsWith(`.${zone}`)) {
  console.error("usage: staging-config.mjs <preview host suffix> <zone> [name]   e.g. -preview-test.example.com example.com");
  process.exit(2);
}
// The label suffix: everything before the zone. One label, ending in
// -preview-test, so the staging route is `*-preview-test.<zone>/*` and can
// never be production's `*-preview.<zone>/*`.
const labelSuffix = suffix.slice(0, -(zone.length + 1));
if (!/^-(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?preview-test$/.test(labelSuffix)) {
  console.error(`refusing the suffix ${suffix}: staging previews are <id>-preview-test.<zone>, so the suffix is -preview-test.<zone> (or -<something>-preview-test.<zone>)`);
  process.exit(2);
}
if (!/-preview-test$/.test(name)) {
  console.error(`refusing the name ${name}: staging resources are named *-preview-test`);
  process.exit(2);
}

const dir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const lines = readFileSync(resolve(dir, "wrangler.toml"), "utf-8").split("\n");
const out = [];
let skipping = false;
let renamed = false;
let containerNamed = false;
let inRoutes = false;
for (const line of lines) {
  if (skipping) {
    if (/^bucket_name\s*=/.test(line)) skipping = false;
    continue;
  }
  if (line === "[[r2_buckets]]") {
    skipping = true;
    continue;
  }
  if (/^name = "caddie-runner"$/.test(line)) {
    out.push(`name = "${name}"`);
    renamed = true;
    continue;
  }
  if (line === "[[containers]]") {
    out.push(line, `name = "${name}"`);
    containerNamed = true;
    continue;
  }
  // Production's route, commented or not, never reaches the staging config:
  // carried over it is either a duplicate `routes` key (TOML refuses it) or,
  // worse, a staging Worker claiming production's preview hostnames.
  if (inRoutes) {
    if (/^#?\s*\]\s*$/.test(line)) inRoutes = false;
    continue;
  }
  if (/^#?\s*routes\s*=\s*\[/.test(line)) {
    inRoutes = !/\]\s*$/.test(line);
    continue;
  }
  out.push(line);
  // A top-level key: it has to come before the first [table], or TOML files it
  // under that table. Right after compatibility_date is before all of them.
  if (/^compatibility_date\s*=/.test(line)) {
    out.push(
      `preview_urls = false`,
      `routes = [`,
      `  { pattern = "*${suffix}/*", zone_name = "${zone}" },`,
      `]`
    );
  }
}
const text = `${out.join("\n").trimEnd()}\n`;

const live = text.replace(/^#.*$/gm, "");
const patterns = [...live.matchAll(/pattern\s*=\s*"([^"]*)"/g)].map((m) => m[1]);
if (
  (live.match(/^routes\s*=/gm) ?? []).length !== 1 ||
  patterns.length !== 1 ||
  patterns[0] !== `*${suffix}/*`
) {
  console.error(`refusing to write a staging config whose routes aren't exactly *${suffix}/*: ${patterns.join(", ") || "none"}`);
  process.exit(1);
}
if (!renamed || !containerNamed || !text.includes(`pattern = "*${suffix}/*"`) || !/^workers_dev = true$/m.test(text) || /\[\[r2_buckets\]\]|caddie-dev-env-cache"/.test(text.replace(/^#.*$/gm, ""))) {
  console.error("wrangler.toml no longer has the shape this script expects; refusing to write a staging config");
  process.exit(1);
}
writeFileSync(resolve(dir, "wrangler.staging.toml"), text);
console.log(`wrote wrangler.staging.toml: Worker and container app "${name}", route *${suffix}/* on ${zone}, workers.dev on, no R2 binding`);
