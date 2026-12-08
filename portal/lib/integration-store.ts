/**
 * Reads an integration's settings from app_settings. Read on every use rather
 * than cached, so a change in Settings takes effect without a restart; the
 * query is one row from local Postgres.
 */

import { getSetting } from "./db";
import { complete, type IntegrationSpec, type Stored } from "./integration-settings";

/** The integration's settings when every required field is set, else null. */
export async function readIntegration<F extends string>(
  spec: IntegrationSpec<F>,
): Promise<(Stored<F> & Record<F, string>) | null> {
  return complete(spec, await getSetting<Stored<F>>(spec.key));
}
