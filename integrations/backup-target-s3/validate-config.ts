import { prepareS3Target, systemLookup } from "./provider.js";

/**
 * Refuses a configuration with a value that is set but invalid, such as a
 * public `http://` endpoint, before it is saved. Blank fields are accepted:
 * the target waits for them.
 */
export async function validateConfig(config: Record<string, unknown>): Promise<void> {
  await prepareS3Target(config, systemLookup);
}
