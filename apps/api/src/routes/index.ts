import type { FastifyInstance } from "fastify";
import { adminRoute } from "./admin";
import { adminAccountsRoute } from "./admin-accounts";
import { adminActivityRoute } from "./admin-activity";
import { adminArtifactTransfersRoute } from "./admin-artifact-transfers";
import { adminBackupMaintenanceRoute } from "./admin-backup-maintenance";
import { adminBackupTransferRoute } from "./admin-backup-transfer";
import { adminCacheRoute } from "./admin-cache";
import { registerCapabilityBindingRoutes } from "./admin-capability-bindings";
import { registerAdminComposeRoutes } from "./admin-compose";
import { adminConfigurationMigrationRoute } from "./admin-configuration-migration";
import { adminCoverageRoute } from "./admin-coverage";
import { adminCredentialTransferRoute } from "./admin-credential-transfer";
import { adminDawarichRoute } from "./admin-dawarich";
import { adminExtensionsRoute } from "./admin-extensions";
import { adminJobEventsRoute } from "./admin-job-events";
import { adminOperationsRoute } from "./admin-operations";
import { adminPlatformRoute } from "./admin-platform";
import { adminProviderHealthRoute } from "./admin-provider-health";
import { adminProviderOrderRoute } from "./admin-provider-order";
import { adminReauthenticationRoute } from "./admin-reauthentication";
import { adminReleaseControlsRoute } from "./admin-release-controls";
import { adminSafeModeRoute } from "./admin-safe-mode";
import { adminServicesRoute } from "./admin-services";
import { adminSettingsRoute } from "./admin-settings";
import { adminStandaloneIntegrationsRoute } from "./admin-standalone-integrations";
import { adminSystemRoute } from "./admin-system";
import { adminTransitCredentialsRoute } from "./admin-transit-credentials";
import { adminTransitPinsRoute } from "./admin-transit-pins";
import { ambientPlacesRoute } from "./ambient-places";
import { attributionRoute } from "./attribution";
import { authRoute } from "./auth";
import { capabilitiesRoute } from "./capabilities";
import { dataManagerRoute } from "./data-manager";
import { elevationRoute } from "./elevation";
import { garageRoute } from "./garage";
import { imageProxyRoute } from "./image-proxy";
import { integrationFilesRoute } from "./integration-files";
import { integrationsRoute } from "./integrations";
import { internalMetricsRoute } from "./internal-metrics";
import { isochroneRoute } from "./isochrone";
import { legalConfigRoute } from "./legal-config";
import { mapConfigRoute } from "./map-config";
import { mapterhornRoute } from "./mapterhorn";
import { maptilerRoute } from "./maptiler";
import { meRoute } from "./me";
import { metaRoute } from "./meta";
import { mobileAuthRoute } from "./mobile-auth";
import { neighborhoodsRoute } from "./neighborhoods";
import { offlinePackagesRoute } from "./offline-packages";
import { osmContributionsRoute } from "./osm-contributions";
import { placesRoute } from "./places";
import { privacyAdminRoute } from "./privacy-admin";
import type { PrivacyAdminRouteOptions } from "./privacy-admin.js";
import { privacyRequestsRoute } from "./privacy-requests";
import type { PrivacyRequestsRouteOptions } from "./privacy-requests.js";
import { reviewsKeypairRoute } from "./reviews-keypair";
import { savedRoute } from "./saved";
import { sharesRoute } from "./shares";
import { statusRoute } from "./status";
import { streetLevelRoute } from "./street-level-imagery";
import { tilesRoute } from "./tiles";
import { timelineRoute } from "./timeline";
import { trafficRoute } from "./traffic";
import { winterSportsRoute } from "./winter-sports";

export interface CoreRouteOptions {
  /** Better Auth's Fetch-API handler, bridged by `authRoute`. */
  authHandler: (request: Request) => Promise<Response>;
  /** Origin the auth interaction pages redirect to. */
  authUiOrigin: string;
  privacyRequests?: PrivacyRequestsRouteOptions;
  privacyAdmin?: PrivacyAdminRouteOptions;
}

/**
 * Registers every route the API serves that is not contributed by an
 * integration. This is the single source of truth for the core HTTP surface:
 * `app.ts` mounts it on the real server, and the OpenAPI generator mounts it
 * on a bare Fastify instance with no database, cache, or integration host.
 *
 * Registering a core route anywhere else makes it invisible to the generated
 * `openapi.json` and therefore to the surface gate — add it here instead.
 */
export async function registerCoreRoutes(
  // biome-ignore lint/suspicious/noExplicitAny: accept any Fastify logger variant
  server: FastifyInstance<any, any, any, any>,
  options: CoreRouteOptions,
): Promise<void> {
  await server.register(authRoute, options);
  await server.register(adminAccountsRoute, { prefix: "/api" });
  await server.register(adminConfigurationMigrationRoute, { prefix: "/api" });
  await server.register(adminCredentialTransferRoute, { prefix: "/api" });
  await server.register(adminReauthenticationRoute, { prefix: "/api" });

  await server.register(metaRoute);

  await server.register(capabilitiesRoute, { prefix: "/api" });
  await server.register(integrationsRoute);
  await server.register(integrationFilesRoute);
  await server.register(legalConfigRoute, { prefix: "/api" });
  await server.register(privacyRequestsRoute, {
    prefix: "/api",
    ...(options.privacyRequests ?? {}),
  });
  await server.register(privacyAdminRoute, { prefix: "/api", ...(options.privacyAdmin ?? {}) });
  await server.register(mobileAuthRoute, { prefix: "/api" });

  await server.register(placesRoute, { prefix: "/api" });
  await server.register(ambientPlacesRoute, { prefix: "/api" });
  await server.register(neighborhoodsRoute, { prefix: "/api" });
  await server.register(offlinePackagesRoute, { prefix: "/api" });

  await server.register(elevationRoute, { prefix: "/api" });
  await server.register(trafficRoute, { prefix: "/api" });
  await server.register(tilesRoute, { prefix: "/api" });
  await server.register(streetLevelRoute, { prefix: "/api" });
  await server.register(mapConfigRoute, { prefix: "/api" });
  await server.register(maptilerRoute, { prefix: "/api" });
  await server.register(mapterhornRoute, { prefix: "/api" });
  await server.register(isochroneRoute, { prefix: "/api" });
  await server.register(imageProxyRoute, { prefix: "/api" });
  await server.register(internalMetricsRoute, { prefix: "/api" });
  await server.register(winterSportsRoute, { prefix: "/api" });
  await server.register(reviewsKeypairRoute, { prefix: "/api" });
  await server.register(savedRoute, { prefix: "/api" });
  await server.register(garageRoute, { prefix: "/api" });
  await server.register(sharesRoute, { prefix: "/api" });
  await server.register(osmContributionsRoute(), { prefix: "/api" });
  await server.register(timelineRoute, { prefix: "/api" });
  await server.register(meRoute, { prefix: "/api" });
  await server.register(statusRoute, { prefix: "/api" });
  await server.register(adminRoute, { prefix: "/api" });
  await server.register(adminServicesRoute, { prefix: "/api" });
  await server.register(adminPlatformRoute, { prefix: "/api" });
  await server.register(adminArtifactTransfersRoute, { prefix: "/api" });
  await server.register(adminTransitCredentialsRoute, { prefix: "/api" });
  await server.register(adminTransitPinsRoute, { prefix: "/api" });
  await server.register(adminOperationsRoute, { prefix: "/api" });
  await server.register(adminCoverageRoute, { prefix: "/api" });
  await server.register(adminActivityRoute, { prefix: "/api" });
  await server.register(adminJobEventsRoute, { prefix: "/api" });
  await server.register(adminDawarichRoute, { prefix: "/api" });
  await server.register(dataManagerRoute, { prefix: "/api" });
  await server.register(adminSettingsRoute, { prefix: "/api" });
  await server.register(adminExtensionsRoute, { prefix: "/api" });
  await server.register(adminStandaloneIntegrationsRoute, { prefix: "/api" });
  await server.register(adminCacheRoute, { prefix: "/api" });
  await server.register(adminProviderHealthRoute, { prefix: "/api" });
  await server.register(adminProviderOrderRoute, { prefix: "/api" });
  await server.register(adminSafeModeRoute, { prefix: "/api" });
  await server.register(adminReleaseControlsRoute, { prefix: "/api" });
  await server.register(adminBackupMaintenanceRoute, { prefix: "/api" });
  await server.register(adminBackupTransferRoute, { prefix: "/api" });
  await server.register(adminSystemRoute, { prefix: "/api" });
  await server.register(attributionRoute, { prefix: "/api" });

  await registerCapabilityBindingRoutes(server);
  await server.register(registerAdminComposeRoutes, { prefix: "/api" });
}
