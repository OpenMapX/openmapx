import { FetchJsonHttpError } from "@openmapx/core";
import { type IntegrationContext, ProviderInputError } from "@openmapx/integration-framework";
import { createKeyedTransitClient } from "@openmapx/integration-framework/keyed-transit-client";

const BASE_URL = "https://transit.land/api/v2/rest";

export type TransitlandAccess = ReturnType<typeof createTransitlandAccess>;

export function createTransitlandAccess(ctx: IntegrationContext) {
  const configuredBudget = ctx.config.requestBudget;
  if (
    configuredBudget !== undefined &&
    (typeof configuredBudget !== "number" ||
      !Number.isSafeInteger(configuredBudget) ||
      configuredBudget < 1 ||
      configuredBudget > 100_000_000)
  )
    throw Error("Invalid Transitland request budget");
  // A local allowance starting at the first admission. Provider billing dates
  // and use of the same key outside OpenMapX are not observable here.
  const policy = {
    id: "transitland-rest-31-days",
    durationMs: 31 * 86400000,
    minIntervalMs: 0,
    limit: configuredBudget ?? 5000,
  };
  const client = createKeyedTransitClient(ctx, {
    origin: "https://transit.land",
    credential: { header: "apikey" },
    sourceId: "transitland",
    policy,
  });
  async function get(
    path: string,
    params: Record<string, string>,
    what: string,
    callerKeyed = false,
  ): Promise<unknown> {
    if (!client.configured) return null;
    let data: unknown;
    try {
      data = await client.get(BASE_URL + path, params);
    } catch (error) {
      if (callerKeyed && error instanceof FetchJsonHttpError && error.status === 404)
        throw new ProviderInputError(`Unknown Transitland ${what} identifier`, { cause: error });
      throw new Error(`Transitland ${what} unavailable`, { cause: error });
    }

    if (data === null || data === undefined) throw new Error(`Transitland ${what} unavailable`);
    return data;
  }
  return { get, configured: client.configured };
}
