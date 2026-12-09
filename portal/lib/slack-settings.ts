/**
 * The Slack app's credentials, kept in app_settings (see
 * ./integration-settings). Both tokens are required together; without them
 * the Slack channel is absent. Saving reconnects Socket Mode, so a new token
 * takes effect without a restart.
 *
 * The default notification channel is a separate key, `default_slack_channel`.
 */

import { prefixed, type IntegrationSpec } from "./integration-settings.ts";

export const SLACK = {
  key: "slack_config",
  title: "Slack",
  fields: {
    botToken: {
      label: "Bot token",
      secret: true,
      check: prefixed("xoxb-", "The Bot User OAuth Token"),
    },
    appToken: {
      label: "App-level token",
      secret: true,
      check: prefixed("xapp-", "The App-Level Token"),
    },
    // Verifies the Interactivity Request URL, which Slack calls only with
    // Socket Mode off. From Basic Information.
    signingSecret: {
      label: "Signing secret",
      secret: true,
      optional: true,
    },
    // Unset runs the install's default profile. See docs/SLACK-CODE.md.
    codeChannelProfile: {
      label: "Code channel profile",
      optional: true,
      placeholder: "coding",
    },
  },
} satisfies IntegrationSpec<"botToken" | "appToken" | "signingSecret" | "codeChannelProfile">;
