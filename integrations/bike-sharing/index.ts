import { createDataSourceResolver } from "@openmapx/integration-data-source/resolver";
import { createBuiltInSharingRuntime } from "@openmapx/integration-data-source/shared-mobility-runtime";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { searchCityBikes } from "./providers/citybikes-client.js";
import { createDbBikeClient } from "./providers/db-bike-client.js";
import { searchDonkey } from "./providers/donkey-client.js";
import { searchNextbike } from "./providers/nextbike-client.js";
import { createBikeSharingProvider } from "./providers/provider.js";

export function setup(ctx: HostIntegrationContext): void {
  const { runtime, dataSources, resolveContributors, canSupply } = createBuiltInSharingRuntime(ctx);
  const bikeSharingProvider = createBikeSharingProvider({
    runtime,
    canSupply,
    dataSources,
    searchCityBikes,
    searchDbBikes: createDbBikeClient({
      clientId: ctx.config.dbBikeClientId as string | undefined,
      apiKey: ctx.config.dbBikeApiKey as string | undefined,
      http: ctx.http,
      contributors: resolveContributors(["db-bike"]),
    }),
    searchDonkey,
    searchNextbike,
  });
  ctx.registerMobilityDataSource(bikeSharingProvider);
  registerPlaceResolver(bikeSharingProvider.id, createDataSourceResolver(bikeSharingProvider));
}
