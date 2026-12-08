/**
 * Workspace Trust
 *
 * Claude Code gates a *project's* own `.claude/settings.json` behind a trust
 * dialog. Until the directory has been trusted, the CLI reads that file,
 * discards its `permissions.allow` entries and its `hooks`, and says so on
 * stderr:
 *
 *   Ignoring 2 permissions.allow entries from .claude/settings.json: this
 *   workspace has not been trusted. Run Claude Code interactively here once
 *   and accept the trust dialog, or set
 *   projects["/workspace"].hasTrustDialogAccepted: true in /root/.claude.json.
 *
 * Both halves of that instruction are impossible in an ephemeral container.
 * Nobody is at a terminal, so the dialog can never be answered; and the record
 * it would write lives in `~/.claude.json`, which dies with the instance. So
 * the gate is not a thing a container can pass — it is a thing a container
 * fails forever, on every turn, silently discarding the repo's settings.
 *
 * That is why this is written per run rather than baked into the image: the
 * path is `CADDIE_WORKSPACE`, and the runner is the only place that knows it.
 *
 * ## Why trusting it is the right answer here, not a loosening
 *
 * The dialog exists to stop a repo you merely *opened* from running code you
 * never agreed to run. A coding container is the opposite situation: running
 * the repo's own tooling is the entire job. The agent already executes
 * `pnpm install`, the repo's build and the repo's test suite — arbitrary code
 * from that repo, by design and on purpose. A `hooks` entry in the same repo's
 * `.claude/settings.json` is strictly weaker than that, so honouring it adds
 * no capability the run did not already have.
 *
 * What it does *not* touch is the harness's own policy. The run is still
 * launched with `--permission-prompts none`, still gets the command ruleset and
 * capability allow-list the launcher computed via `--settings`, and still has
 * `--strict-mcp-config`. Trust decides whether the *project file* is read at
 * all; it decides nothing about what the harness itself permits.
 *
 * This is deliberately the runner's behaviour and not the launcher's. On the
 * orchestrator a person accepted the dialog once, for a workspace that
 * persists. An agent that trusted directories on its own durable machine would
 * be granting itself something; a container that trusts the throwaway directory
 * it was built to work in is just answering a question nobody is there to
 * answer.
 */

import { readFile, writeFile } from "fs/promises";
import { homedir } from "os";
import { resolve } from "path";

export interface WorkspaceTrustLocation {
  /** The directory the run executes in (`/workspace` in the image). */
  workspace: string;
  /** Home directory holding `.claude.json`. Defaults to the real one. */
  home?: string;
}

/** Where the trust record lives. */
export function claudeConfigPath(home = homedir()): string {
  return resolve(home, ".claude.json");
}

/**
 * Record that `workspace` is trusted, so the repo cloned there has its own
 * `.claude/settings.json` honoured.
 *
 * Merges into whatever is already in `~/.claude.json` rather than writing a
 * fresh file: the CLI keeps real state there (onboarding, cached flags, other
 * projects), and a run that clobbered it would be fixing trust by breaking
 * everything else. An unreadable or unparseable file is treated as absent —
 * the alternative is refusing to launch over a cache file.
 *
 * Returns whether the record had to be written. Idempotent: a second call on a
 * container that stayed awake between turns is a no-op.
 */
export async function trustWorkspace({
  workspace,
  home,
}: WorkspaceTrustLocation): Promise<boolean> {
  const path = claudeConfigPath(home);

  let config: Record<string, unknown> = {};
  const raw = await readFile(path, "utf-8").catch(() => null);
  if (raw !== null) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        config = parsed as Record<string, unknown>;
      }
    } catch {
      // Treated as absent; see above.
    }
  }

  const projects =
    config.projects && typeof config.projects === "object" && !Array.isArray(config.projects)
      ? (config.projects as Record<string, Record<string, unknown>>)
      : {};
  const existing =
    projects[workspace] && typeof projects[workspace] === "object"
      ? projects[workspace]
      : {};

  if (existing.hasTrustDialogAccepted === true) return false;

  const next = {
    ...config,
    projects: {
      ...projects,
      [workspace]: { ...existing, hasTrustDialogAccepted: true },
    },
  };

  await writeFile(path, `${JSON.stringify(next, null, 2)}\n`, {
    encoding: "utf-8",
    mode: 0o600,
  });
  return true;
}
