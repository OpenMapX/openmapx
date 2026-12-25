import { snapshotContributors } from "@openmapx/mobility-core/contributors";
/**
 * Maps shared mobility stations and vehicles to DataSource types.
 *
 * Labels in the emitted results/details are `I18nToken` values resolved
 * client-side against the active integration's strings catalog (bike-sharing,
 * car-sharing, or scooter-sharing). Each consumer integration ships an
 * identical key namespace under `section.*`, `row.*`, `value.*`, `summary.*`
 * and `format.*` so the same shared mapper produces locale-correct text in
 * each context.
 */

import type {
  DataSourceBranding,
  DataSourceDetail,
  DataSourceDetailSection,
  DataSourceResult,
  I18nToken,
  OsmIdentity,
  PricingPlanEntry,
  Translatable,
} from "@openmapx/core";
import { itemAt } from "@openmapx/core/item-at";
import type {
  SharedMobilityStation,
  SharedMobilityVehicle,
  VehicleTypeDetail,
} from "@openmapx/mobility-core/shared-mobility";
import { STATION_ID_PREFIX, VEHICLE_ID_PREFIX } from "./ids";

export { stripMobilityKindPrefix } from "./ids";

function t(key: string, values?: I18nToken["values"]): I18nToken {
  return values ? { $t: key, values } : { $t: key };
}

const T = {
  section: {
    availability: { $t: "shared.section.availability" } as I18nToken,
    pricing: { $t: "shared.section.pricing" } as I18nToken,
    transit: t("section.transit"),
    vehicleDetails: t("section.vehicleDetails"),
    vehicleClasses: t("section.vehicleClasses"),
    vehicleInfo: t("section.vehicleInfo"),
    book: t("section.book"),
    apps: t("section.apps"),
    directions: t("section.directions"),
    notes: t("section.notes"),
  },
  row: {
    type: { $t: "shared.row.type" } as I18nToken,
    status: { $t: "shared.row.status" } as I18nToken,
    capacity: { $t: "shared.row.capacity" } as I18nToken,
    availableVehicles: t("row.availableVehicles"),
    emptySlots: t("row.emptySlots"),
    totalCapacity: t("row.totalCapacity"),
    pricing: t("row.pricing"),
    busLines: t("row.busLines"),
    nearestStops: t("row.nearestStops"),
    propulsion: t("row.propulsion"),
    battery: t("row.battery"),
    range: t("row.range"),
    web: t("row.web"),
    android: t("row.android"),
    ios: t("row.ios"),
    iosApp: t("row.iosApp"),
    androidApp: t("row.androidApp"),
    renting: t("row.renting"),
    returning: t("row.returning"),
    returnConstraint: t("row.returnConstraint"),
    provider: t("row.provider"),
    providerGroup: t("row.providerGroup"),
    crossStreet: t("row.crossStreet"),
    systemWebsite: t("row.systemWebsite"),
    membership: t("row.membership"),
  },
  value: {
    fixedStation: t("value.fixedStation"),
    freefloatingZone: t("value.freefloatingZone"),
    zeroEmissions: t("value.zeroEmissions"),
    reserved: t("value.reserved"),
    disabled: t("value.disabled"),
    available: t("value.available"),
    availabilityNotPublished: t("value.availabilityNotPublished"),
    vehicleFallback: t("value.vehicleFallback"),
    yes: t("value.yes"),
    no: t("value.no"),
  },
} as const;

function stationIdentity(station: SharedMobilityStation): OsmIdentity | undefined {
  const identity: OsmIdentity = {};
  if (station.nativeId) identity.ref = station.nativeId;
  if (station.operator) identity.operator = station.operator;
  if (station.branding?.name && station.branding.name !== station.operator) {
    identity.brand = station.branding.name;
  }
  return Object.keys(identity).length > 0 ? identity : undefined;
}

function vehicleIdentity(vehicle: SharedMobilityVehicle): OsmIdentity | undefined {
  const identity: OsmIdentity = {};
  if (vehicle.nativeId) identity.ref = vehicle.nativeId;
  if (vehicle.operator) identity.operator = vehicle.operator;
  if (vehicle.branding?.name && vehicle.branding.name !== vehicle.operator) {
    identity.brand = vehicle.branding.name;
  }
  return Object.keys(identity).length > 0 ? identity : undefined;
}

/** Detects raw slugs like "berlin-scooter-system-pricing-plan" (no spaces, all lowercase). */
const SLUG_RE = /^[a-z0-9][a-z0-9_-]*$/;

function cleanPlanName(name: string, description?: string): string {
  if (SLUG_RE.test(name.trim())) return description?.trim() ?? "";
  return name.trim();
}

function stationVariant(station: SharedMobilityStation): string {
  if (station.isActive === false) return "inactive";
  if (station.availableVehicles === undefined) return "unknown";
  if (station.availableVehicles === 0) return "empty";
  if (station.emptySlots === 0) return "full";
  return "available";
}

function stationSummary(station: SharedMobilityStation): I18nToken | undefined {
  if (station.availableVehicles !== undefined) {
    return t("summary.available", { count: station.availableVehicles });
  }
  if (station.capacity !== undefined) return t("summary.capacity", { count: station.capacity });
  return undefined;
}

function formFactorToken(formFactor: string): I18nToken {
  return t(`value.formFactor.${formFactor}`);
}

function propulsionToken(propulsion: string): I18nToken {
  return t(`value.propulsionKind.${propulsion}`);
}

function returnConstraintToken(constraint: string): I18nToken {
  return t(`value.returnConstraint.${constraint}`);
}

function brandingFromStation(station: SharedMobilityStation): DataSourceBranding | undefined {
  if (!station.branding) return undefined;
  return {
    name: station.branding.name ?? station.operator,
    legalName: station.branding.legalName,
    logoUrl: station.branding.logoUrl,
    logoUrlDark: station.branding.logoUrlDark,
    color: station.branding.color,
  };
}

function brandingFromVehicle(vehicle: SharedMobilityVehicle): DataSourceBranding | undefined {
  const base = vehicle.branding;
  if (!base && !vehicle.vehicleImageUrl && !vehicle.vehicleIconUrl) return undefined;
  return {
    name: base?.name ?? vehicle.operator,
    legalName: base?.legalName,
    logoUrl: base?.logoUrl,
    logoUrlDark: base?.logoUrlDark,
    color: base?.color,
    imageUrl: vehicle.vehicleIconUrl ?? vehicle.vehicleImageUrl,
    imageUrlDark: vehicle.vehicleIconUrlDark ?? vehicle.vehicleIconUrl ?? vehicle.vehicleImageUrl,
  };
}

function mapContextSelection(
  systemId?: string,
  vehicleTypeIds?: string[],
  providerId?: string,
  providerGroupId?: string,
  formFactors?: string[],
): DataSourceResult["mapContext"] | undefined {
  if (
    !systemId &&
    !providerId &&
    !providerGroupId &&
    (!vehicleTypeIds || vehicleTypeIds.length === 0) &&
    (!formFactors || formFactors.length === 0)
  ) {
    return undefined;
  }
  return {
    ...(systemId ? { systemIds: [systemId] } : {}),
    ...(vehicleTypeIds && vehicleTypeIds.length > 0 ? { vehicleTypeIds } : {}),
    ...(providerId ? { providerIds: [providerId] } : {}),
    ...(providerGroupId ? { providerGroupIds: [providerGroupId] } : {}),
    ...(formFactors && formFactors.length > 0 ? { formFactors } : {}),
  };
}

/**
 * ID prefix that flows from the result through the click handler back to the
 * place resolver, so it can branch on station vs free-floating vehicle
 * without an extra lookup. See `createDataSourceResolver`.
 */
export function mapStationToResult(station: SharedMobilityStation): DataSourceResult {
  const variant = stationVariant(station);
  return {
    id: `${STATION_ID_PREFIX}${station.id}`,
    kind: "station",
    name: station.name,
    coordinates: station.coordinates,
    // The provider drops records without a source before mapping.
    source: itemAt(station.sources, 0, "shared-mobility source"),
    sources: [...station.sources],
    ...(station.contributors === undefined
      ? {}
      : { contributors: snapshotContributors(station.contributors) }),
    variant,
    status: variant,
    summary: stationSummary(station),
    operator: station.operator,
    branding: brandingFromStation(station),
    mapContext: mapContextSelection(
      station.systemId,
      station.vehicleTypeIds,
      station.providerId,
      station.providerGroupId,
      station.vehicleTypes,
    ),
    sortValues: {
      ...(station.availableVehicles === undefined ? {} : { available: station.availableVehicles }),
      slots: station.emptySlots ?? 0,
    },
  };
}

/** The facts known about a kind of vehicle as one list, "" when there are none. */
function vehicleTypeFacts(type: VehicleTypeDetail): Translatable {
  const facts: Translatable[] = [];
  if (type.propulsion) facts.push(propulsionToken(type.propulsion));
  if (type.riderCapacity !== undefined && type.riderCapacity > 1) {
    facts.push(t("format.seats", { count: type.riderCapacity }));
  }
  for (const accessory of [...(type.accessories ?? [])].sort()) {
    facts.push(
      Object.hasOwn(ACCESSORY_FALLBACK, accessory)
        ? t(`value.accessory.${accessory}`)
        : accessoryFallbackString(accessory),
    );
  }
  if (type.co2PerKm !== undefined) {
    facts.push(
      type.co2PerKm === 0 ? T.value.zeroEmissions : t("format.co2PerKm", { value: type.co2PerKm }),
    );
  }
  // Each fact is joined to the list of those after it.
  const [last = "", ...others] = facts.reverse();
  return others.reduce((tail, head) => t("format.join", { head, tail }), last);
}

/**
 * A row for each kind of vehicle at a station: its name, how many there are
 * and what is known about it. Sources can give one kind several IDs.
 */
function vehicleTypeRows(
  types: readonly VehicleTypeDetail[],
): [Translatable, Translatable, Translatable][] {
  const kinds = new Map<string, { label: Translatable; facts: Translatable; count?: number }>();
  for (const type of types) {
    const label =
      type.name || (type.formFactor ? formFactorToken(type.formFactor) : T.value.vehicleFallback);
    const facts = vehicleTypeFacts(type);
    const key = JSON.stringify([label, facts]);
    const count = kinds.get(key)?.count;
    kinds.set(key, {
      label,
      facts,
      count: type.available === undefined ? count : (count ?? 0) + type.available,
    });
  }
  const rows = [...kinds.values()];
  // One kind without a name of its own or facts repeats the availability.
  if (rows.length === 1 && types.every((type) => !type.name) && rows[0]?.facts === "") {
    return [];
  }
  return rows
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .map(({ label, facts, count }) => [
      label,
      count === undefined ? "" : t("summary.available", { count }),
      facts,
    ]);
}

export function mapStationToDetail(station: SharedMobilityStation): DataSourceDetail {
  const sections: DataSourceDetailSection[] = [];

  // Availability table
  const rows: [I18nToken, Translatable][] = [
    [T.row.availableVehicles, station.availableVehicles ?? T.value.availabilityNotPublished],
  ];
  if (station.emptySlots !== undefined) {
    rows.push([T.row.emptySlots, station.emptySlots]);
  }
  if (station.capacity !== undefined) {
    rows.push([T.row.totalCapacity, station.capacity]);
  }
  if (station.stationType) {
    rows.push([
      T.row.type,
      station.stationType === "fixed" ? T.value.fixedStation : T.value.freefloatingZone,
    ]);
  }
  if (station.pricingSummary) {
    rows.push([T.row.pricing, station.pricingSummary]);
  }
  if (station.isRenting !== undefined) {
    rows.push([T.row.renting, station.isRenting ? T.value.yes : T.value.no]);
  }
  if (station.isReturning !== undefined) {
    rows.push([T.row.returning, station.isReturning ? T.value.yes : T.value.no]);
  }
  if (station.returnConstraint) {
    rows.push([T.row.returnConstraint, returnConstraintToken(station.returnConstraint)]);
  }

  sections.push({
    title: T.section.availability,
    type: "table",
    rows,
    sectionIcon: "info",
  });

  // Transit info
  if (station.transitInfo?.lines || station.transitInfo?.stops) {
    const transitRows: [I18nToken, Translatable][] = [];
    if (station.transitInfo.lines) {
      transitRows.push([T.row.busLines, station.transitInfo.lines]);
    }
    if (station.transitInfo.stops) {
      transitRows.push([T.row.nearestStops, station.transitInfo.stops]);
    }
    sections.push({
      title: T.section.transit,
      type: "table",
      rows: transitRows,
      sectionIcon: "directions_bus",
    });
  }

  const typeRows = vehicleTypeRows(station.vehicleTypeDetails ?? []);
  if (typeRows.length > 0) {
    sections.push({
      title: T.section.vehicleDetails,
      type: "table",
      rowLayout: "pricing",
      rows: typeRows,
      sectionIcon: station.vehicleTypes.includes("car") ? "directions_car" : "info",
    });
  } else if (station.vehicleClassNames && station.vehicleClassNames.length > 0) {
    // Fallback: simple vehicle class names (from non-GBFS sources)
    sections.push({
      title: T.section.vehicleClasses,
      type: "list",
      items: station.vehicleClassNames,
      sectionIcon: "info",
    });
  }

  // Pricing
  if (station.pricingDetails && station.pricingDetails.length > 0) {
    const pricingPlans: PricingPlanEntry[] = station.pricingDetails.map((p) => ({
      name: cleanPlanName(p.name, p.description),
      description: p.description,
      currency: p.currency,
      unlockFee: p.flatRate,
      perKm: p.perKmRate,
      perHour: p.perHourRate,
      free: !p.flatRate && p.perKmRate === undefined && p.perHourRate === undefined,
    }));
    sections.push({
      title: T.section.pricing,
      type: "pricing",
      pricingPlans,
      sectionIcon: "payments",
      collapsed: true,
    });
  }

  // Rental links
  if (station.rentalUris) {
    const linkRows: [I18nToken, Translatable][] = [];
    if (station.rentalUris.web) linkRows.push([T.row.web, station.rentalUris.web]);
    if (station.rentalUris.android) linkRows.push([T.row.android, station.rentalUris.android]);
    if (station.rentalUris.ios) linkRows.push([T.row.ios, station.rentalUris.ios]);
    if (linkRows.length > 0) {
      sections.push({
        title: T.section.book,
        type: "table",
        rows: linkRows,
        sectionIcon: "open_in_new",
        collapsed: true,
      });
    }
  }

  const providerRows: [I18nToken, Translatable][] = [];
  if (station.providerName) providerRows.push([T.row.provider, station.providerName]);
  if (station.providerGroupName) {
    providerRows.push([T.row.providerGroup, station.providerGroupName]);
  }
  if (station.crossStreet) providerRows.push([T.row.crossStreet, station.crossStreet]);
  if (station.providerUrl) providerRows.push([T.row.systemWebsite, station.providerUrl]);
  if (station.purchaseUrl) providerRows.push([T.row.membership, station.purchaseUrl]);
  if (providerRows.length > 0) {
    sections.push({
      title: t("section.provider"),
      type: "table",
      rows: providerRows,
      sectionIcon: "info",
      collapsed: true,
    });
  }

  if (station.rentalApps) {
    const appRows: [I18nToken, Translatable][] = [];
    if (station.rentalApps.ios?.storeUri)
      appRows.push([T.row.iosApp, station.rentalApps.ios.storeUri]);
    if (station.rentalApps.android?.storeUri) {
      appRows.push([T.row.androidApp, station.rentalApps.android.storeUri]);
    }
    if (appRows.length > 0) {
      sections.push({
        title: T.section.apps,
        type: "table",
        rows: appRows,
        sectionIcon: "open_in_new",
        collapsed: true,
      });
    }
  }

  // Location hint
  if (station.locationHint) {
    sections.push({
      title: T.section.directions,
      type: "text",
      content: station.locationHint,
      sectionIcon: "info",
    });
  }

  // Operator notes
  if (station.operatorNotes) {
    sections.push({
      title: T.section.notes,
      type: "text",
      content: station.operatorNotes,
      sectionIcon: "info",
    });
  }

  // Address
  const address = station.address
    ? {
        line1: station.address.street,
        town: station.address.city,
        postcode: station.address.postcode,
        country: station.address.country,
      }
    : undefined;

  // Access method → usageInfo. Emit the `format.accessMethod` ICU token so the
  // panel renderer resolves it against the integration's catalog (the raw
  // accessMethod is interpolated as the `method` value).
  const usageInfo = station.accessMethod
    ? { type: t("format.accessMethod", { method: station.accessMethod }) }
    : undefined;
  const branding = brandingFromStation(station);

  return {
    id: `${STATION_ID_PREFIX}${station.id}`,
    sources: [...station.sources],
    ...(station.contributors === undefined
      ? {}
      : { contributors: snapshotContributors(station.contributors) }),
    name: station.name,
    coordinates: station.coordinates,
    identity: stationIdentity(station),
    address,
    branding,
    operator:
      station.operator || station.branding?.legalName
        ? {
            name: station.operator ?? station.branding?.name ?? station.name,
            url: station.website,
            legalName: station.branding?.legalName,
          }
        : undefined,
    usageInfo,
    actions: {
      ...(station.rentalUris?.web || station.rentalUris?.ios || station.rentalUris?.android
        ? {
            primaryRental: {
              label: t("action.openRentalApp"),
              ...station.rentalUris,
            },
          }
        : {}),
      ...(station.stationArea
        ? {
            mapContext: {
              label: t("action.showServiceArea"),
              contextId: `station-area:${station.id}`,
            },
          }
        : {}),
    },
    sections,
  };
}

function vehicleVariant(vehicle: SharedMobilityVehicle): string {
  if (vehicle.isDisabled) return "disabled";
  if (vehicle.isReserved) return "reserved";
  if (vehicle.batteryLevel !== undefined) {
    if (vehicle.batteryLevel < 20) return "low_battery";
    if (vehicle.batteryLevel >= 80) return "high_battery";
    return "medium_battery";
  }
  return "available";
}

function vehicleSummary(vehicle: SharedMobilityVehicle): I18nToken | undefined {
  // The summary glues battery + range + (optional) text. Compound combos go
  // through the consuming integration's `summary.batteryRange` template so the
  // separator/unit are locale-correct; single-piece summaries use the per-unit
  // `format.*` tokens.
  if (vehicle.batteryLevel !== undefined && vehicle.rangeMeters !== undefined) {
    return t("summary.batteryRange", {
      battery: vehicle.batteryLevel,
      km: vehicle.rangeMeters / 1000,
    });
  }
  if (vehicle.batteryLevel !== undefined) {
    return t("format.batteryPercent", { value: vehicle.batteryLevel });
  }
  if (vehicle.rangeMeters !== undefined) {
    return t("format.distanceKm", { value: vehicle.rangeMeters / 1000 });
  }
  return undefined;
}

/** A car is known by its model, any other vehicle by its operator and form factor. */
function vehicleTitle({
  formFactor,
  operator,
  typeName,
}: SharedMobilityVehicle): Pick<DataSourceResult, "name" | "fallbackName"> {
  if (formFactor === "car" && typeName) return { name: typeName };
  const vehicle = formFactorToken(formFactor);
  return {
    name: "",
    fallbackName: operator ? t("vehicleName", { operator, vehicle }) : vehicle,
  };
}

export function mapVehicleToResult(vehicle: SharedMobilityVehicle): DataSourceResult {
  const variant = vehicleVariant(vehicle);
  return {
    id: `${VEHICLE_ID_PREFIX}${vehicle.id}`,
    kind: "vehicle",
    ...vehicleTitle(vehicle),
    coordinates: vehicle.coordinates,
    // The provider drops records without a source before mapping.
    source: itemAt(vehicle.sources, 0, "shared-mobility source"),
    sources: [...vehicle.sources],
    ...(vehicle.contributors === undefined
      ? {}
      : { contributors: snapshotContributors(vehicle.contributors) }),
    variant,
    status: variant,
    summary: vehicleSummary(vehicle),
    operator: vehicle.operator,
    branding: brandingFromVehicle(vehicle),
    mapContext: mapContextSelection(
      vehicle.systemId,
      vehicle.vehicleTypeId ? [vehicle.vehicleTypeId] : undefined,
      vehicle.providerId,
      vehicle.providerGroupId,
      [vehicle.formFactor],
    ),
    sortValues: {
      ...(vehicle.batteryLevel !== undefined ? { battery: vehicle.batteryLevel } : {}),
      ...(vehicle.rangeMeters !== undefined ? { range: vehicle.rangeMeters } : {}),
    },
  };
}

export function mapVehicleToDetail(vehicle: SharedMobilityVehicle): DataSourceDetail {
  const sections: DataSourceDetailSection[] = [];

  const rows: [I18nToken, Translatable][] = [];
  rows.push([T.row.type, formFactorToken(vehicle.formFactor)]);
  if (vehicle.propulsion) {
    rows.push([T.row.propulsion, propulsionToken(vehicle.propulsion)]);
  }
  if (vehicle.batteryLevel !== undefined) {
    rows.push([T.row.battery, t("format.batteryPercent", { value: vehicle.batteryLevel })]);
  }
  if (vehicle.rangeMeters !== undefined) {
    rows.push([T.row.range, t("format.distanceKm", { value: vehicle.rangeMeters / 1000 })]);
  }
  if (vehicle.returnConstraint) {
    rows.push([T.row.returnConstraint, returnConstraintToken(vehicle.returnConstraint)]);
  }
  rows.push([
    T.row.status,
    vehicle.isReserved
      ? T.value.reserved
      : vehicle.isDisabled
        ? T.value.disabled
        : T.value.available,
  ]);

  sections.push({
    title: T.section.vehicleInfo,
    type: "table",
    rows,
    sectionIcon: "info",
  });

  if (vehicle.rentalUris || vehicle.rentalApps) {
    const linkRows: [I18nToken, Translatable][] = [];
    if (vehicle.rentalUris?.web) linkRows.push([T.row.web, vehicle.rentalUris.web]);
    if (vehicle.rentalUris?.ios) linkRows.push([T.row.ios, vehicle.rentalUris.ios]);
    if (vehicle.rentalUris?.android) linkRows.push([T.row.android, vehicle.rentalUris.android]);
    if (vehicle.rentalApps?.ios?.storeUri)
      linkRows.push([T.row.iosApp, vehicle.rentalApps.ios.storeUri]);
    if (vehicle.rentalApps?.android?.storeUri) {
      linkRows.push([T.row.androidApp, vehicle.rentalApps.android.storeUri]);
    }
    if (linkRows.length > 0) {
      sections.push({
        title: T.section.book,
        type: "table",
        rows: linkRows,
        sectionIcon: "open_in_new",
        collapsed: true,
      });
    }
  }

  const providerRows: [I18nToken, Translatable][] = [];
  if (vehicle.providerName) providerRows.push([T.row.provider, vehicle.providerName]);
  if (vehicle.providerGroupName) {
    providerRows.push([T.row.providerGroup, vehicle.providerGroupName]);
  }
  if (vehicle.providerUrl) providerRows.push([T.row.systemWebsite, vehicle.providerUrl]);
  if (vehicle.purchaseUrl) providerRows.push([T.row.membership, vehicle.purchaseUrl]);
  if (providerRows.length > 0) {
    sections.push({
      title: t("section.provider"),
      type: "table",
      rows: providerRows,
      sectionIcon: "info",
      collapsed: true,
    });
  }

  const branding = brandingFromVehicle(vehicle);
  return {
    id: `${VEHICLE_ID_PREFIX}${vehicle.id}`,
    sources: [...vehicle.sources],
    ...(vehicle.contributors === undefined
      ? {}
      : { contributors: snapshotContributors(vehicle.contributors) }),
    identity: vehicleIdentity(vehicle),
    ...vehicleTitle(vehicle),
    coordinates: vehicle.coordinates,
    branding,
    operator:
      vehicle.operator || vehicle.branding?.legalName
        ? {
            name: vehicle.operator ?? vehicle.branding?.name ?? "Operator",
            url: vehicle.rentalUris?.web,
            legalName: vehicle.branding?.legalName,
          }
        : undefined,
    actions:
      vehicle.rentalUris?.web || vehicle.rentalUris?.ios || vehicle.rentalUris?.android
        ? {
            primaryRental: {
              label: t("action.openRentalApp"),
              ...vehicle.rentalUris,
            },
          }
        : undefined,
    sections,
  };
}

const ACCESSORY_FALLBACK: Record<string, string> = {
  air_conditioning: "AC",
  cruise_control: "Cruise Control",
  automatic: "Automatic",
  manual: "Manual",
  navigation: "Navigation",
  doors_3: "3 doors",
  doors_4: "4 doors",
  doors_5: "5 doors",
};

function accessoryFallbackString(accessory: string): string {
  return ACCESSORY_FALLBACK[accessory] ?? accessory.replace(/_/g, " ");
}
