/**
 * What the GitHub webhook path needs from GitHub's API, and nothing more:
 *
 *   - **which branch a pull request is on** — `issue_comment` is how GitHub
 *     delivers an ordinary comment on a PR's conversation, and that payload
 *     carries the *issue*, which has no `head.ref`;
 *   - **whether a pull request still merges cleanly** — GitHub has no webhook
 *     event for "this PR now has conflicts", so the handler asks after anything
 *     that could have caused one (see `checkMergeConflicts` in ./github-handler);
 *   - **what a repo is called now** — a renamed or transferred repo keeps
 *     answering at its old name with a redirect, which is how a session recorded
 *     under the old name is still found (see `findSessionAcrossRenames`).
 *
 * Deliberately not a client library. A handful of read-only GETs against the
 * REST API is the whole surface, and a token is optional: a public repo answers
 * without one, a private repo needs `GH_TOKEN` with `repo` scope (see
 * `githubToken` for where it is read from).
 */

import { resolve } from "path";
import { loadAgentSecrets } from "@caddie/harness";

/** GitHub asks for a product name; it must not carry anything about the install. */
const USER_AGENT = "caddie-webhook";

/**
 * The head branch of `owner/name#number`, or undefined if GitHub wouldn't say.
 *
 * Undefined rather than throwing: a branch we can't learn means a review we
 * can't route, which is logged and dropped like any other unroutable delivery.
 * Nothing retries, because a comment is not worth a retry queue — the next one
 * will route, and the session's own turns are the main channel anyway.
 */
export async function pullRequestBranch(
  repo: string,
  prNumber: number
): Promise<string | undefined> {
  return (await pullRequest(repo, prNumber))?.headRef;
}

/** The agent definition's directory; the same path as `agentDir` in ./harness. */
const AGENT_DIR = resolve(process.cwd(), "..", "harness", "agent");

/**
 * The install's GitHub token: `GH_TOKEN`, the one name the agent, cloud runs
 * and `gh` all use. Looked up in the portal's own environment first, then in
 * the agent's `.env` — which is where an install keeps it (vault
 * `AGENT__GH_TOKEN`), and which the portal does not otherwise load. Same
 * lookup as a command job's variables (see `buildEnv` in ./command-job).
 *
 * Read per call rather than cached, so a vault pull that rewrites the agent's
 * `.env` is picked up without a restart. Undefined when neither has it: a
 * public repo still answers, a private one 404s and the warning says so.
 */
export async function githubToken(
  env: NodeJS.ProcessEnv = process.env,
  agentDir: string = AGENT_DIR
): Promise<string | undefined> {
  const own = env.GH_TOKEN?.trim();
  if (own) return own;
  const agent = (await loadAgentSecrets(agentDir)).GH_TOKEN?.trim();
  return agent || undefined;
}

/** One GET against the REST API, or undefined with the reason logged. */
async function get<T>(path: string): Promise<T | undefined> {
  const token = await githubToken();
  try {
    // `fetch` follows the 301 GitHub answers a renamed repo's old name with,
    // and keeps the token on it because the redirect stays on api.github.com.
    const response = await fetch(`https://api.github.com/${path}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": USER_AGENT,
        ...(token && { authorization: `Bearer ${token}` }),
      },
    });
    if (!response.ok) {
      // A private repo answers 404, not 401, to a request with no token.
      const hint = token ? "" : " (no GH_TOKEN, so the request was unauthenticated)";
      console.warn(`[GitHub] GET ${path} returned ${response.status}${hint}`);
      return undefined;
    }
    return (await response.json()) as T;
  } catch (err) {
    console.warn(`[GitHub] GET ${path} failed:`, err);
    return undefined;
  }
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A pull request, reduced to what routing it and checking its mergeability need. */
export interface PullRequestState {
  number: number;
  title?: string;
  url?: string;
  /** `open` or `closed`. */
  state?: string;
  headRef?: string;
  /** Where the head branch lives — differs from the base repo for a fork. */
  headRepo?: string;
  headSha?: string;
  baseRef?: string;
  /**
   * GitHub's answer to "does this merge cleanly": `false` is a conflict, and
   * `null` means GitHub hasn't worked it out yet — it computes mergeability in
   * the background, started by the very request that asks.
   */
  mergeable: boolean | null;
  /** `dirty` for a conflict, `clean`, `blocked`, `behind`, `unknown`, … */
  mergeableState?: string;
}

type RawPull = Record<string, unknown> & {
  head?: { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null };
  base?: { ref?: unknown };
};

function toPullState(raw: RawPull): PullRequestState | undefined {
  if (typeof raw.number !== "number") return undefined;
  return {
    number: raw.number,
    ...(str(raw.title) && { title: str(raw.title)! }),
    ...(str(raw.html_url) && { url: str(raw.html_url)! }),
    ...(str(raw.state) && { state: str(raw.state)! }),
    ...(str(raw.head?.ref) && { headRef: str(raw.head?.ref)! }),
    ...(str(raw.head?.repo?.full_name) && { headRepo: str(raw.head?.repo?.full_name)! }),
    ...(str(raw.head?.sha) && { headSha: str(raw.head?.sha)! }),
    ...(str(raw.base?.ref) && { baseRef: str(raw.base?.ref)! }),
    mergeable: typeof raw.mergeable === "boolean" ? raw.mergeable : null,
    ...(str(raw.mergeable_state) && { mergeableState: str(raw.mergeable_state)! }),
  };
}

/** `owner/name#number` as GitHub has it now, or undefined if it wouldn't say. */
export async function pullRequest(
  repo: string,
  prNumber: number
): Promise<PullRequestState | undefined> {
  const raw = await get<RawPull>(`repos/${repo}/pulls/${prNumber}`);
  return raw ? toPullState(raw) : undefined;
}

/**
 * The open pull requests on `repo` whose base is `base`. One page of 100 is
 * plenty: a push to a branch with more open PRs against it than that is not a
 * repo coding sessions work in. The list endpoint never carries mergeability —
 * `pullRequest` is how that is read.
 */
export async function openPullRequestsInto(
  repo: string,
  base: string
): Promise<PullRequestState[]> {
  const raw = await get<RawPull[]>(
    `repos/${repo}/pulls?state=open&base=${encodeURIComponent(base)}&per_page=100`
  );
  return Array.isArray(raw) ? raw.map(toPullState).filter((p) => p !== undefined) : [];
}

/**
 * How long a repo's current name is trusted. Renames are rare and a stale
 * answer only costs a session lookup that misses for an hour, while an
 * unthrottled lookup would be a GitHub call per webhook delivery.
 */
const REPO_NAME_TTL_MS = 60 * 60 * 1000;

function repoNames(): Map<string, { name: string | null; at: number }> {
  const g = globalThis as { __caddieGitHubRepoNames?: Map<string, { name: string | null; at: number }> };
  g.__caddieGitHubRepoNames ??= new Map();
  return g.__caddieGitHubRepoNames;
}

/**
 * What `owner/name` is called now: itself, the name it was renamed or
 * transferred to, or undefined if GitHub doesn't know it (deleted, private
 * without a token, or never existed). Cached, misses included.
 */
export async function currentRepoName(repo: string): Promise<string | undefined> {
  const key = repo.toLowerCase();
  const cache = repoNames();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < REPO_NAME_TTL_MS) return hit.name ?? undefined;
  const raw = await get<{ full_name?: unknown }>(`repos/${repo}`);
  const name = str(raw?.full_name) ?? null;
  cache.set(key, { name, at: Date.now() });
  return name ?? undefined;
}
