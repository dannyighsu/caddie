/**
 * The integrations ./integration-settings covers, by the name their settings
 * route and Settings panel use. Pure, so the vault script can import it.
 */

import { GITHUB } from "./github-settings.ts";
import { LANGFUSE } from "./langfuse-settings.ts";
import { SLACK } from "./slack-settings.ts";
import type { IntegrationSpec } from "./integration-settings.ts";

export const INTEGRATIONS: Record<string, IntegrationSpec> = {
  github: GITHUB,
  langfuse: LANGFUSE,
  slack: SLACK,
};

/** The spec stored under an app_settings key, if it is one of these. */
export function integrationByKey(key: string): IntegrationSpec | undefined {
  return Object.values(INTEGRATIONS).find((s) => s.key === key);
}
