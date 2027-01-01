/**
 * Server-safe exports from @openmapx/core.
 *
 * These re-exports pull in Node-only modules (`node:fs`, `node:child_process`,
 * `node:path`, …) and therefore cannot live in the main `./index.ts` barrel:
 * Next.js / Turbopack refuses to bundle `node:*` imports into the client
 * chunk, even when the importing component never reaches the server-only
 * symbols at runtime (the module graph is walked eagerly). Apps that need
 * these symbols must import them from `@openmapx/core/server` instead:
 *
 *   ```ts
 *   import { repoPaths, services, gitShallowClone } from "@openmapx/core/server";
 *   ```
 */

export { fetchIntegrationMetadata } from "./api/integrations";
export { fetchLegalConfig, type PublicLegalConfig } from "./api/legal-config";
export { serverApiUrl } from "./api/server-url";
export { buildAttributionHtml } from "./attribution/attribution";
export { readBoundedRegularFile } from "./bounded-regular-file";
export {
  DELIVERY_PROVIDER_HOSTS,
  deliveryProviderIdForHost,
} from "./deep-links/deliveryProviderHosts";
// Git clone helpers (shared by community service repos + community integrations)
export {
  assertCloneWithinBudget,
  assertGitTreeMetadataWithinBudget,
  GIT_CLONE_MAX_ENTRIES,
  GIT_CLONE_MAX_FILE_BYTES,
  GIT_CLONE_MAX_PATH_BYTES,
  GIT_CLONE_MAX_TOTAL_BYTES,
  GIT_CLONE_TIMEOUT_MS,
  GitCloneQuotaError,
  type GitShallowCloneOptions,
  type GitShallowCloneResult,
  gitShallowClone,
  gitShallowCloneSnapshot,
} from "./git-clone";
// Git URL validation (allow-list for community integration / service repo installs)
export {
  ALLOWED_GIT_HOSTS,
  type AllowedGitUrl,
  assertAllowedGitUrl,
  canonicalGitUrl,
  InvalidGitUrlError,
} from "./git-url";
export {
  type BoundedBinaryProxy,
  type BoundedBinaryResponseOptions,
  createBoundedBinaryProxyStream,
  MAX_RASTER_TILE_BYTES,
  MAX_VECTOR_TILE_BYTES,
  RASTER_IMAGE_MEDIA_TYPES,
  readBoundedBinaryResponse,
  VECTOR_TILE_MEDIA_TYPES,
} from "./http/boundedBinaryResponse";
export { bareDomain, toHttpUrl } from "./http/httpUrl";
// Safe downloader (DNS-aware SSRF protection for server-side fetches).
export {
  assertResolvesToPublicIp,
  privateFeedHostAllowlist,
  resolvePublicConnectionAddresses,
  type SafeDownloadOptions,
  type SafeDownloadResult,
  SafeFetchHttpError,
  type SafeFetchJsonOptions,
  type SafeFetchStatusOptions,
  type SafeJsonResponse,
  SafePostError,
  type SafePostErrorCode,
  type SafePostJsonOptions,
  type SafeStatusResponse,
  type SafeTextResponse,
  safeDownload,
  safeFetchJson,
  safeFetchJsonResponse,
  safeFetchStatus,
  safeFetchText,
  safeFetchTextResponse,
  safePostJson,
} from "./http/safe-download";
// Reads a venue's own website for the links it offers.
export {
  readVenueWebsite,
  type VenueWebsitePage,
  venueWebsiteUrl,
} from "./http/venue-website";
export {
  currentlyOpen,
  currentOpeningHoursInfo,
  openThroughout,
} from "./opening-hours/currentOpeningHours";
// Server-only opening-hours runtime (imports the LGPL-3 `opening_hours`
// package). Web code never touches this barrel. See `./opening-hours/openingHours`
// for details on why this is kept out of the main client-facing index.
export {
  buildOpeningHoursInfo,
  isAlwaysOpen,
  isOpenAt,
  parseOpeningHours,
} from "./opening-hours/openingHours";
export { applyHoursFilter } from "./places/categoryFilter";
export {
  assertPosixProcessGroupsSupported,
  monitorPosixProcessGroup,
  type PosixProcessGroupChild,
  type PosixProcessGroupExit,
  type PosixProcessGroupLifecycle,
} from "./posix-process-group";
// Repo path resolution (shared by CLI + apps/api runtime code)
export { findRepoRoot, type RepoPaths, repoPaths } from "./repo-paths";
export {
  RollingStreamBudget,
  type RollingStreamBudgetAdmission,
  type RollingStreamBudgetLease,
  type RollingStreamBudgetOptions,
  type RollingStreamBudgetRejection,
  type RollingStreamBudgetRejectionReason,
} from "./rolling-stream-budget";
// Service plugin system (manifest loader, compose renderer. All uses node:fs)
export * as services from "./services";
export type { DataManagerCoverageEvidencePage } from "./services/data-manager/contracts";
// Subprocess helper used by git-clone and the community-integration build step
export {
  redactProcessOutput,
  type SpawnWithBufferedLogsOptions,
  spawnWithBufferedLogs,
} from "./spawn";
export { categoryPlaceToPlace } from "./types/category";
// Shared food-delivery wire contract (also re-exported from the client barrel).
export type { DeliveryLinkKind, DeliveryProviderInfo } from "./types/delivery";
export type { HotelOffer, HotelOffersResponse, HotelProviderInfo } from "./types/hotel";
export type { Identified, Ids } from "./types/identified";
export { makeId, parseId, withId } from "./types/identified";
export type { Place, PlaceFact, PlaceIds, PlacePhoto, PlaceReviewLink } from "./types/place";
export {
  coordinateId,
  createPlace,
  idsFromPrimary,
  idsFromPrimaryOrCoords,
  isPersistablePlaceId,
  persistablePlaceId,
  SESSION_LOCAL_PLACE_ID_SCHEMES,
} from "./types/placeIds";
export {
  createFatalProcessHandler,
  type FatalProcessPorts,
} from "./utils/fatalProcessPolicy";
// Server-side geo helpers (great-circle distance, etc.).
export { haversineKm } from "./utils/geo-server";
export { sectionSlug } from "./utils/sectionSlug";
