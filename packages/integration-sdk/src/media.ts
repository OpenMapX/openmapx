import type { IntegrationContext } from "@openmapx/integration-framework/context";
import type { PhotoProvider } from "@openmapx/integration-framework/contracts/photo-provider";
import type { StreetLevelProvider } from "@openmapx/integration-framework/contracts/street-level-imagery-provider";
import {
  capturePhotoProviderContributors as captureHostPhotoProvider,
  captureStreetLevelProviderContributors as captureHostStreetLevelProvider,
} from "@openmapx/integration-framework/media-attribution";

export { isDisplayablePhoto } from "@openmapx/core/attribution/commons-metadata";
export { withPhotoContributors } from "@openmapx/core/attribution/photo-contributors";
export { matchesMediaHost, parseMediaHostEntry } from "@openmapx/extension-contracts/media-hosts";
export type {
  LandmarkAsset,
  LandmarkCatalogueSnapshot,
  LandmarkModelProvider,
} from "@openmapx/integration-framework/contracts/landmark-model-provider";
export type {
  StreetLevelCapabilities,
  StreetLevelImage,
  StreetLevelLink,
  StreetLevelProvider,
  StreetLevelSearchQuery,
} from "@openmapx/integration-framework/contracts/street-level-imagery-provider";
export {
  filterImagesByHeading,
  parseStreetLevelSearchQuery,
} from "@openmapx/integration-framework/street-level-search";
export type {
  BboxPhotoProviderConfig,
  PhotoBbox,
  PhotoProvider,
  PhotoQuery,
} from "@openmapx/provider-kit/photos";
export { createBboxPhotoProvider } from "@openmapx/provider-kit/photos";

/** Reads `ctx.manifest` at each acquisition, so data sources set later are credited. */
function manifestOf(
  ctx: Pick<IntegrationContext, "manifest">,
): Pick<IntegrationContext, "manifest"> {
  return {
    get manifest() {
      return ctx.manifest;
    },
  };
}

/**
 * Wraps `provider` so each photo carries the credits of the manifest data
 * source it names, captured before each acquisition.
 */
export function capturePhotoProviderContributors(
  ctx: Pick<IntegrationContext, "manifest">,
  provider: PhotoProvider,
): PhotoProvider {
  return captureHostPhotoProvider(manifestOf(ctx), provider);
}

/**
 * Wraps `provider` so each image carries the credits of the manifest data
 * source `sourceId`, captured before each acquisition.
 */
export function captureStreetLevelProviderContributors(
  ctx: Pick<IntegrationContext, "manifest">,
  provider: StreetLevelProvider,
  sourceId: string,
): StreetLevelProvider {
  return captureHostStreetLevelProvider(manifestOf(ctx), provider, sourceId);
}
