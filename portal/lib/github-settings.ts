/**
 * The GitHub webhook's settings, kept in app_settings (see
 * ./integration-settings). The webhook turns a review comment on a coding
 * session's pull request into a turn of that session — docs/GITHUB-WEBHOOK.md.
 *
 * The API token is not here: it is the install's GH_TOKEN, kept in the agent's
 * `.env` because runs use it too, and ./github reads it from there.
 */

import type { IntegrationSpec } from "./integration-settings.ts";

export const GITHUB = {
  key: "github_config",
  title: "GitHub",
  fields: {
    webhookSecret: {
      label: "Webhook secret",
      secret: true,
    },
    webhookRepos: {
      label: "Repos",
      optional: true,
      placeholder: "owner/*, owner/name",
      // Normalized to the comma-separated form repoAllowed reads.
      check: (value: string) => {
        const entries = value.split(/[\s,]+/).filter(Boolean);
        const bad = entries.find((e) => !/^[\w.-]+\/(\*|[\w.-]+)$/.test(e));
        return bad ? { error: `"${bad}" isn't owner/name or owner/*` } : { value: entries.join(",") };
      },
    },
    // Which bots' reviews reach a session — see `reviewerBotAllowed` in
    // ./github-webhook. Blank means `github-actions[bot]` on every repo.
    reviewerBots: {
      label: "Reviewer bots",
      optional: true,
      placeholder: "github-actions[bot], owner/name:some-app[bot]",
      // Normalized to the comma-separated form reviewerBotAllowed reads.
      check: (value: string) => {
        const entries = value.split(/[\s,]+/).filter(Boolean);
        const bad = entries.find((e) => !REVIEWER_BOT_ENTRY.test(e));
        return bad
          ? { error: `"${bad}" isn't a bot login, owner/name:login or owner/*:login` }
          : { value: entries.join(",") };
      },
    },
  },
} satisfies IntegrationSpec<"webhookSecret" | "webhookRepos" | "reviewerBots">;

/** `login`, `owner/name:login` or `owner/*:login`. Neither half can hold a colon. */
const REVIEWER_BOT_ENTRY = /^(?:[\w.-]+\/(?:\*|[\w.-]+):)?[\w.-]+(?:\[bot\])?$/;
