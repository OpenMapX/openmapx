import { isSourceId } from "../source-id";
import type { EffisProperties, NifcProperties, WildfireFeatureCollection } from "../types";
import {
  isCanonicalIsoUtcTimestamp,
  isOptionalCanonicalIsoUtcTimestamp,
  isPolygonGeometry,
  isRecord,
  type UnknownRecord,
} from "./wildfire-geometry";

export type ViewportWildfireSourceId = "nifc" | "effis";

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === "string";
}

function isOptionalNonNegativeNumber(value: unknown): boolean {
  return value === undefined || (typeof value === "number" && Number.isFinite(value) && value >= 0);
}

function hasStableId(
  feature: UnknownRecord,
  properties: UnknownRecord,
  sourceId: ViewportWildfireSourceId,
): boolean {
  return (
    typeof feature.id === "string" &&
    feature.id.startsWith(`${sourceId}:`) &&
    feature.id.length > sourceId.length + 1 &&
    properties.id === feature.id
  );
}

function isNifcProperties(value: UnknownRecord): value is UnknownRecord & NifcProperties {
  return (
    value.kind === "reported-perimeter" &&
    isSourceId(value.provider) &&
    typeof value.name === "string" &&
    isOptionalNonNegativeNumber(value.areaAcres) &&
    isOptionalCanonicalIsoUtcTimestamp(value.observedAt) &&
    isOptionalCanonicalIsoUtcTimestamp(value.updatedAt) &&
    isOptionalCanonicalIsoUtcTimestamp(value.discoveredAt) &&
    (value.containmentPercent === undefined ||
      (typeof value.containmentPercent === "number" &&
        Number.isFinite(value.containmentPercent) &&
        value.containmentPercent >= 0 &&
        value.containmentPercent <= 100)) &&
    isOptionalString(value.region) &&
    isOptionalString(value.cause)
  );
}

function isEffisProperties(value: UnknownRecord): value is UnknownRecord & EffisProperties {
  return (
    value.kind === "satellite-burned-area" &&
    isSourceId(value.provider) &&
    isOptionalCanonicalIsoUtcTimestamp(value.detectedAt) &&
    isOptionalCanonicalIsoUtcTimestamp(value.updatedAt) &&
    isOptionalString(value.countryCode) &&
    isOptionalString(value.region) &&
    isOptionalString(value.locality) &&
    isOptionalNonNegativeNumber(value.areaHectares) &&
    isOptionalString(value.sourceClass)
  );
}

function isProviderFeature(value: unknown, sourceId: ViewportWildfireSourceId): boolean {
  if (!isRecord(value) || value.type !== "Feature" || !isRecord(value.properties)) return false;
  if (!hasStableId(value, value.properties, sourceId) || !isPolygonGeometry(value.geometry)) {
    return false;
  }
  return sourceId === "nifc"
    ? isNifcProperties(value.properties)
    : isEffisProperties(value.properties);
}

/** Validates the complete client/server contract before GeoJSON reaches MapLibre. */
export function isViewportWildfireFeatureCollection(
  value: unknown,
  sourceId: ViewportWildfireSourceId,
): value is WildfireFeatureCollection {
  if (!isRecord(value)) return false;
  return (
    value.type === "FeatureCollection" &&
    Array.isArray(value.features) &&
    value.features.every((feature) => isProviderFeature(feature, sourceId)) &&
    value.source === sourceId &&
    isCanonicalIsoUtcTimestamp(value.fetchedAt) &&
    typeof value.stale === "boolean" &&
    typeof value.truncated === "boolean" &&
    Array.isArray(value.sources) &&
    value.sources.every(isSourceId)
  );
}
