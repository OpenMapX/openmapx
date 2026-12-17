import { failedIntegrationLoads, heldBackIntegrationLoads } from "../integration-host";
import type { JobContext } from "./job-runner";

/** A successful reload can still omit individual backends. Only safe mode is intentional here. */
export async function assertExtensionActivated(
  ctx: JobContext,
  ids: readonly string[],
): Promise<void> {
  const [failed] = failedIntegrationLoads(ids);
  if (failed) throw new Error(`Integration ${failed.id} failed to load: ${failed.message}`);
  for (const held of heldBackIntegrationLoads(ids)) {
    if (held.loadState === "disabled") throw new Error(held.message);
    await ctx.log(held.message);
  }
}

export const EXTENSION_ATTENTION_KEYS = [
  "incompatible",
  "advisory",
  "withdrawn",
  "disable-unfinished",
] as const;
