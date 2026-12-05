import type { IntegrationContext } from "@openmapx/integration-framework/context";
import { resolveIntegrationContributors as resolveHostContributors } from "@openmapx/integration-framework/contributors";
import type { Attribution } from "@openmapx/mobility-core/attribution";

export { buildAttributionPresentation } from "@openmapx/core/attribution";
export { dataSourceToAttribution } from "@openmapx/extension-contracts/contributors";
export { asModifiedContributors } from "@openmapx/integration-framework/contributors";
export type { ManifestAttributionStore } from "@openmapx/integration-framework/manifest";
export { createManifestAttribution } from "@openmapx/integration-framework/manifest";
export { siteAttributions } from "@openmapx/integration-framework/site-orchestrator";
export type { Attribution } from "@openmapx/mobility-core/attribution";
export { OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
export type { ContributingRecord, FieldContributors } from "@openmapx/mobility-core/contributors";
export {
  captureResultContributors,
  contributorsForField,
  contributorsForFields,
  contributorsForRecords,
  parseContributors,
  readCapturedContributors,
  readCapturedFieldContributors,
  serializeContributors,
  snapshotContributors,
  withContributors,
} from "@openmapx/mobility-core/contributors";
export type { Freshness } from "@openmapx/mobility-core/freshness";
export { freshnessNow, oldestDataAsOf, upstreamDataAsOf } from "@openmapx/mobility-core/freshness";
export type { LicenseDescriptor, Licensing } from "@openmapx/mobility-core/licensing";
export {
  canonicalLicenseExpression,
  formatLicensing,
  isSafeAttributionUrl,
  licensingFromDeclaration,
  licensingLinks,
  parseLicensing,
} from "@openmapx/mobility-core/licensing";
export type { MobilityEnvelope, MobilityResult } from "@openmapx/mobility-core/result";
export { withAttribution } from "@openmapx/mobility-core/result";

/**
 * The credits of the integration's own manifest data sources named by
 * `sourceIds`, captured before an acquisition. An ID the manifest does not
 * declare (also through `ctx.setDataSources`) yields no credit.
 */
export function resolveIntegrationContributors(
  ctx: Pick<IntegrationContext, "manifest">,
  sourceIds: Iterable<string>,
): Attribution[] {
  return resolveHostContributors({ manifest: ctx.manifest }, sourceIds);
}
