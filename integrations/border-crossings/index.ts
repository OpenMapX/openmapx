import { createAddressOnlyResolver } from "@openmapx/integration-data-source/resolver";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { createBorderCrossingDataSource } from "./data-source.js";

/**
 * The `border-crossings` data source orchestrates every enabled integration
 * that registers a `BorderCrossingProvider` (domain `border-crossings`); it
 * fetches nothing itself.
 */
export function setup(ctx: HostIntegrationContext): void {
  const source = createBorderCrossingDataSource(ctx);
  ctx.registerMobilityDataSource(source);
  registerPlaceResolver(source.id, createAddressOnlyResolver(source));
}
