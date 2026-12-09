/**
 * Langfuse tracing's settings, kept in app_settings (see
 * ./integration-settings). Without both keys tracing is a no-op.
 */

import { httpUrl, prefixed, type IntegrationSpec } from "./integration-settings.ts";

export const DEFAULT_LANGFUSE_BASE_URL = "https://us.cloud.langfuse.com";

export const LANGFUSE = {
  key: "langfuse_config",
  title: "Langfuse",
  fields: {
    publicKey: {
      label: "Public key",
      placeholder: "pk-lf-...",
      check: prefixed("pk-lf-", "A Langfuse public key"),
    },
    secretKey: {
      label: "Secret key",
      secret: true,
      check: prefixed("sk-lf-", "A Langfuse secret key"),
    },
    baseUrl: {
      label: "Base URL",
      optional: true,
      placeholder: DEFAULT_LANGFUSE_BASE_URL,
      check: httpUrl,
    },
  },
} satisfies IntegrationSpec<"publicKey" | "secretKey" | "baseUrl">;
