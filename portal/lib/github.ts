/**
 * The one thing the GitHub webhook path needs from GitHub's API: which branch a
 * pull request is on.
 *
 * `issue_comment` is how GitHub delivers an ordinary comment on a pull request's
 * conversation, and that payload carries the *issue*, which has no `head.ref` —
 * so the branch, which is half of how the session is found, has to be asked for.
 * The review events carry it and never come here.
 *
 * Deliberately not a client library. One unauthenticated-or-token GET against
 * the REST API is the whole surface, and a token is optional: a public repo
 * answers without one, a private repo needs `GITHUB_TOKEN` with `repo` scope.
 */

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
  const token = process.env.GITHUB_TOKEN?.trim();
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${prNumber}`, {
      headers: {
        accept: "application/vnd.github+json",
        "user-agent": USER_AGENT,
        ...(token && { authorization: `Bearer ${token}` }),
      },
    });
    if (!response.ok) {
      console.warn(`[GitHub] GET pulls/${prNumber} on ${repo} returned ${response.status}`);
      return undefined;
    }
    const body = (await response.json()) as { head?: { ref?: string } };
    const branch = body.head?.ref;
    return typeof branch === "string" && branch.trim() ? branch.trim() : undefined;
  } catch (err) {
    console.warn(`[GitHub] Could not read ${repo}#${prNumber}:`, err);
    return undefined;
  }
}
