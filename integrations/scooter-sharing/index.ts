import { createAddressOnlyResolver } from "@openmapx/integration-data-source/resolver";
import { createBuiltInSharingRuntime } from "@openmapx/integration-data-source/shared-mobility-runtime";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { createDeNwMobidromScooterClient } from "./providers/de-nw-mobidrom-scooter-client.js";
import { searchFelyx } from "./providers/felyx-client.js";
import { createScooterSharingProvider } from "./providers/provider.js";

export function setup(ctx: HostIntegrationContext): void {
  const { runtime, dataSources, resolveContributors, canSupply } = createBuiltInSharingRuntime(ctx);
  const scooterSharingProvider = createScooterSharingProvider({
    runtime,
    canSupply,
    dataSources,
    searchDeNwMobidromScooter: createDeNwMobidromScooterClient({
      clientId: ctx.config.deNwMobidromScooterClientId as string | undefined,
      clientSecret: ctx.config.deNwMobidromScooterClientSecret as string | undefined,
      http: ctx.http,
      transport: runtime.transport,
      contributors: resolveContributors(["de-nw-mobidrom-scooter"]),
    }),
    searchFelyx,
  });
  ctx.registerMobilityDataSource(scooterSharingProvider);
  registerPlaceResolver(
    scooterSharingProvider.id,
    createAddressOnlyResolver(scooterSharingProvider),
  );
}
