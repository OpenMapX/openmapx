import type {
  BoundingBox,
  DataSourceMapContext,
  DataSourceMapContextSelection,
} from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { parseContributors, withFeatureContributors } from "@openmapx/mobility-core/contributors";
import {
  applicableMobilityRules,
  classifyMobilityRules,
  normalizeAndClipMobilityGeometry,
} from "@openmapx/mobility-core/mobility-context-geometry";
import type {
  MotisRentalSnapshot,
  SharedMobilityRestriction,
  VehicleFormFactor,
} from "@openmapx/mobility-core/shared-mobility";
import type { SharedMobilityRuntime } from "@openmapx/mobility-core/shared-mobility-runtime";

function captureFeature(
  feature: DataSourceMapContext["geojson"]["features"][number],
  contributors: readonly Attribution[] | undefined,
) {
  return contributors === undefined ? feature : withFeatureContributors(feature, contributors);
}

function selected(value: string, values: ReadonlySet<string>): boolean {
  return values.size === 0 || values.has(value);
}

function ruleProperties(rules: SharedMobilityRestriction[]) {
  return {
    rideStartAllowed: rules.every((rule) => rule.rideStartAllowed),
    rideEndAllowed: rules.every((rule) => rule.rideEndAllowed),
    rideThroughAllowed: rules.every((rule) => rule.rideThroughAllowed),
    stationParking: rules.some((rule) => rule.stationParking === true),
  };
}

function buildMotisFeatures(
  snapshot: MotisRentalSnapshot,
  bbox: BoundingBox,
  options: DataSourceMapContextSelection,
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[],
): DataSourceMapContext["geojson"]["features"] {
  const selectedProviders = new Set(options.providerIds ?? []);
  const selectedSystems = new Set(options.systemIds ?? []);
  const selectedGroups = new Set(options.providerGroupIds ?? []);
  const selectedTypes = new Set(options.vehicleTypeIds ?? []);
  const selectedForms = new Set(options.formFactors ?? []);
  const providerById = new Map(snapshot.providers.map((provider) => [provider.id, provider]));
  const groupById = new Map(snapshot.providerGroups.map((group) => [group.id, group]));
  const features: DataSourceMapContext["geojson"]["features"] = [];

  for (const zone of snapshot.zones) {
    const provider = providerById.get(zone.providerId);
    if (!provider) continue;
    if (!selected(zone.providerId, selectedProviders)) continue;
    if (!selectedProviders.size && !selected(provider.nativeId, selectedSystems)) continue;
    if (!selected(zone.providerGroupId, selectedGroups)) continue;
    // Provider rules can span fleets. A matching type must belong both
    // to this category and to the selection, unless the rule is universal.
    const formFactors = provider.formFactors.filter((form) => selected(form, selectedForms));
    if (!formFactors.length) continue;
    const typeForms = new Map(provider.vehicleTypes.map((type) => [type.id, type.formFactor]));
    const rules = applicableMobilityRules(
      zone.rules.map((rule) => {
        if (!rule.vehicleTypeIds.length) return rule;
        const vehicleTypeIds = rule.vehicleTypeIds.filter((id) => {
          const form = typeForms.get(id);
          return !form || formFactors.includes(form);
        });
        return vehicleTypeIds.length ? { ...rule, vehicleTypeIds } : null;
      }),
      selectedTypes,
    );
    const classification = classifyMobilityRules(rules);
    if (!classification) continue;
    const geometry = normalizeAndClipMobilityGeometry(zone.area, bbox);
    if (!geometry) continue;
    features.push(
      captureFeature(
        {
          type: "Feature",
          geometry,
          properties: {
            contextKind: "restriction_zone",
            contextId: zone.id,
            providerId: zone.providerId,
            providerName: provider.name,
            providerGroupId: zone.providerGroupId,
            providerGroupName: groupById.get(zone.providerGroupId)?.name ?? null,
            zoneName: zone.name ?? null,
            zoneClass: classification.zoneClass,
            z: zone.z,
            formFactors,
            vehicleTypeIds: [...new Set(rules.flatMap((rule) => rule.vehicleTypeIds))].sort(),
            ...ruleProperties(rules),
          },
        },
        zone.contributors ??
          resolveContributors?.([
            zone.sourceId,
            provider.sourceId,
            ...(zone.servingOrigin === "transitous" ? ["transitous"] : []),
          ]),
      ),
    );
  }

  for (const station of snapshot.stations) {
    if (!station.stationArea) continue;
    const provider = station.providerId ? providerById.get(station.providerId) : undefined;
    if (!selected(station.providerId ?? "", selectedProviders)) continue;
    if (
      !selectedProviders.size &&
      !selected(station.systemId ?? provider?.nativeId ?? "", selectedSystems)
    )
      continue;
    if (!selected(station.providerGroupId ?? "", selectedGroups)) continue;
    if (
      selectedForms.size > 0 &&
      !station.vehicleTypes.some((formFactor) => selectedForms.has(formFactor))
    ) {
      continue;
    }
    if (
      selectedTypes.size > 0 &&
      station.vehicleTypeIds?.length &&
      !station.vehicleTypeIds.some((typeId) => selectedTypes.has(typeId))
    ) {
      continue;
    }
    const geometry = normalizeAndClipMobilityGeometry(station.stationArea, bbox);
    if (!geometry) continue;
    features.push(
      captureFeature(
        {
          type: "Feature",
          geometry,
          properties: {
            contextKind: "station_area",
            contextId: `station-area:${station.id}`,
            stationId: `s:${station.id}`,
            stationName: station.name,
            providerId: station.providerId ?? null,
            providerName: station.providerName ?? provider?.name ?? null,
            providerGroupId: station.providerGroupId ?? null,
            providerGroupName: station.providerGroupName ?? null,
            zoneClass: "station_area",
            z: 0,
            formFactors: station.vehicleTypes,
            vehicleTypeIds: station.vehicleTypeIds ?? [],
            rideStartAllowed: station.isRenting ?? null,
            rideEndAllowed: station.isReturning ?? null,
            rideThroughAllowed: true,
            stationParking: true,
          },
        },
        station.contributors ??
          resolveContributors?.([...station.sources, ...(provider ? [provider.sourceId] : [])]),
      ),
    );
  }

  return features.sort((left, right) => {
    const leftZ = typeof left.properties?.z === "number" ? left.properties.z : 0;
    const rightZ = typeof right.properties?.z === "number" ? right.properties.z : 0;
    if (leftZ !== rightZ) return leftZ - rightZ;
    return String(left.properties?.contextId).localeCompare(String(right.properties?.contextId));
  });
}

export async function buildSharedMobilityMapContext(
  bbox: BoundingBox,
  categoryFormFactors: ReadonlySet<VehicleFormFactor>,
  runtime: SharedMobilityRuntime,
  options: DataSourceMapContextSelection = {},
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[],
): Promise<DataSourceMapContext | null> {
  const formFactors = (
    options.formFactors?.length ? options.formFactors : [...categoryFormFactors]
  ).filter((factor) => categoryFormFactors.has(factor as VehicleFormFactor)) as VehicleFormFactor[];
  if (formFactors.length === 0) return null;
  const snapshot = await runtime.fetchMotisRentals(
    [bbox.west, bbox.south, bbox.east, bbox.north],
    formFactors,
    resolveContributors,
  );
  const effectiveOptions = { ...options, formFactors };
  const motisFeatures = buildMotisFeatures(snapshot, bbox, effectiveOptions, resolveContributors);
  const nativeSystemIdByProviderId = new Map(
    snapshot.providers.map((provider) => [provider.id, provider.nativeId]),
  );
  const motisRestrictionSystemIds = new Set(
    motisFeatures
      .filter((feature) => feature.properties?.contextKind === "restriction_zone")
      .map((feature) => nativeSystemIdByProviderId.get(String(feature.properties?.providerId)))
      .filter((systemId): systemId is string => !!systemId),
  );
  // A station area alone does not mean MOTIS has the provider's restriction
  // context. Keep Entur's explicit slow-zone enrichment for selected systems
  // until MOTIS exposes maximum-speed rules itself.
  const uncoveredSystemIds = (options.systemIds ?? []).filter(
    (id) => !motisRestrictionSystemIds.has(id),
  );
  // An empty ID list triggers discovery across the entire Entur catalogue.
  // Never do that for a scoped request, even on a partial MOTIS response.
  const needsEntur = options.systemIds?.length
    ? uncoveredSystemIds.length > 0
    : !options.providerIds?.length &&
      !options.providerGroupIds?.length &&
      (!snapshot.completeness.zones || motisFeatures.length === 0);
  const entur = needsEntur
    ? await runtime.buildEnturGeofencingMapContext(bbox, {
        systemIds: options.systemIds?.length ? uncoveredSystemIds : undefined,
        vehicleTypeIds: options.vehicleTypeIds,
        resolveContributors,
      })
    : null;
  const byIdentity = new Map<string, DataSourceMapContext["geojson"]["features"][number]>();
  // The Entur request owns this geometry; do not infer it from a MOTIS receipt.
  const enturFeatures = (entur?.geojson.features ?? []).map((feature) =>
    captureFeature(feature, parseContributors(feature.properties?._mapAttributions)),
  );
  for (const feature of [...motisFeatures, ...enturFeatures]) {
    const properties = feature.properties ?? {};
    const identity = String(
      properties.contextId ??
        `${properties.contextKind}:${properties.providerId ?? properties.systemId}:${properties.zoneName}:${properties.zoneClass}`,
    );
    if (!byIdentity.has(identity)) byIdentity.set(identity, feature);
  }
  const features = [...byIdentity.values()];
  return features.length > 0 ? { geojson: { type: "FeatureCollection", features } } : null;
}
