/**
 * What a self-closing session's report says, and what it refuses to post.
 *
 * Separate from the MCP server beside it (close-session-mcp.mjs) because these
 * two rules are the substance of MAT-182's design decision and are worth
 * testing without standing up a stdio server:
 *
 *  - a closing report is never empty, and never silent about where the work
 *    stands;
 *  - an open pull request is allowed, and *disclosed in the report itself*
 *    rather than left to the agent's memory — see the server's header comment
 *    for why that consequence is real.
 */

/** The three answers to "where does this session's work stand". */
export const PR_STATES = ["merged", "open", "none"];

/** The line an open pull request adds to the report, so the consequence is in it. */
function unmergedNotice(pr) {
  return (
    `This session is closing with ${pr} still open and unmerged. ` +
    `Review feedback on it will not reach this channel once it is archived — ` +
    `if the work resumes, it opens this ticket's next channel as a new session.`
  );
}

/** What the tool refuses before it posts anything, and why. Null when it's fine. */
export function validate(args) {
  if (!args?.summary || !args.summary.trim()) {
    return (
      "Nothing closed: `close_session` needs a `summary` — the closing report is " +
      "the session's final word in its channel, so it cannot be empty."
    );
  }
  if (!PR_STATES.includes(args.prState)) {
    return (
      'Nothing closed: `prState` must be one of "merged", "open" or "none" — ' +
      "say where this session's work stands. Closing without saying is what this refuses."
    );
  }
  if (args.prState !== "none" && !(args.pr && args.pr.trim())) {
    return (
      `Nothing closed: \`prState: "${args.prState}"\` needs \`pr\` — the closing ` +
      "report has to link the pull request it is talking about."
    );
  }
  return null;
}

/** The report as it will be posted: the agent's text, plus where the work stands. */
export function composeReport(args) {
  const text = args.summary.trim();
  const pr = (args.pr ?? "").trim();
  const lines = [text];
  if (args.prState === "open") lines.push(unmergedNotice(pr));
  // Merged work still has to be findable from the report. Only added when the
  // agent didn't already name it, so a report that links its PR reads as one
  // the agent wrote rather than as a form it filled in.
  else if (args.prState === "merged" && !text.includes(pr)) {
    lines.push(`Pull request: ${pr} (merged).`);
  }
  return lines.join("\n\n");
}
