import { type NavProgress, PREFERENCE_KEYS, type Route, takeLocalGarage } from "@openmapx/core";
import type { GroundMobileSession, TransitMobileSession } from "@openmapx/core/navigation";
import type { TripItinerary, TripLeg } from "@openmapx/mobility-core/transit";
import { fileSaveSignal } from "@/stores/fileSaveStore";
import { downloadFile } from "./downloadFile";
import { readSavedTrip, type SavedTrip } from "./navigation/trip/tripCheckpoint";
import { settledOwner } from "./navigation/trip/tripOwner";
import { createOfflinePackageStorage, type OfflinePackageEntry } from "./offlineAreas";

/** Browser-only data that is not held by OpenMapX. Keep this allowlist small:
 * never serialize cookies, tokens, query caches, raw offline archives or
 * arbitrary localStorage keys. */
export const PRIVACY_DEVICE_EXPORT_VERSION = 1 as const;
export const PRIVACY_DEVICE_EXPORT_MAX_BYTES = 512 * 1024;
const MAX_ACTIVE_NAVIGATION_BYTES = 128 * 1024;
const MAX_STRING_BYTES = 1_024;

function containsUnsafeControlCharacters(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127) return true;
  }
  return false;
}

function safeString(value: unknown, max = 512): string | null {
  if (typeof value !== "string" || value.length > max || containsUnsafeControlCharacters(value))
    return null;
  return value;
}

function finiteNumber(value: unknown, minimum = Number.NEGATIVE_INFINITY): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= minimum ? value : null;
}

function isoFromMillis(value: unknown): string | null {
  const number = finiteNumber(value, 0);
  if (number === null) return null;
  const date = new Date(number);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function coordinate(value: unknown): [number, number] | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const lng = finiteNumber(value[0]);
  const lat = finiteNumber(value[1]);
  if (lng === null || lat === null || lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
  return [lng, lat];
}

function safeText(value: unknown): string | null {
  return safeString(value, MAX_STRING_BYTES);
}

function localGarageSnapshot() {
  const garage = takeLocalGarage();
  const vehicles = garage.vehicles.slice(0, 256).map((vehicle) => ({
    id: safeText(vehicle.id),
    name: safeText(vehicle.name),
    kind: safeText(vehicle.kind),
    powertrain: safeText(vehicle.powertrain),
    isDefault: vehicle.isDefault === true,
    presetId: safeText(vehicle.presetId),
    ev: vehicle.ev
      ? {
          batteryKwh: finiteNumber(vehicle.ev.batteryKwh, 0),
          baseWhPerKm: finiteNumber(vehicle.ev.baseWhPerKm, 0),
          massTonnes: finiteNumber(vehicle.ev.massTonnes, 0),
          maxDcKw: finiteNumber(vehicle.ev.maxDcKw, 0),
          maxAcKw: finiteNumber(vehicle.ev.maxAcKw, 0),
          vehicleTaperSocPct: finiteNumber(vehicle.ev.vehicleTaperSocPct, 0),
          connectors: vehicle.ev.connectors
            .slice(0, 16)
            .map((entry) => safeText(entry))
            .filter((entry): entry is string => entry !== null),
        }
      : null,
    fuelConsumptionLPer100Km: finiteNumber(vehicle.fuelConsumptionLPer100Km, 0),
    createdAt: safeText(vehicle.createdAt),
    updatedAt: safeText(vehicle.updatedAt),
  }));
  const parked = garage.parked.slice(0, 256).map((location) => ({
    id: safeText(location.id),
    vehicleId: safeText(location.vehicleId),
    coordinates: coordinate([location.lng, location.lat]),
    address: safeText(location.address),
    note: safeText(location.note),
    expiresAt: safeText(location.expiresAt),
    source: safeText(location.source),
    accuracyMeters: finiteNumber(location.accuracyMeters, 0),
    savedAt: safeText(location.savedAt),
    updatedAt: safeText(location.updatedAt),
  }));
  return { vehicles, parked };
}

function sampleCoordinates(values: unknown): Array<[number, number]> {
  if (!Array.isArray(values)) return [];
  const all = values.map(coordinate).filter((entry): entry is [number, number] => entry !== null);
  if (all.length <= 256) return all;
  const step = (all.length - 1) / 255;
  return Array.from({ length: 256 }, (_, index) => all[Math.round(index * step)]).filter(
    (entry): entry is [number, number] => entry !== undefined,
  );
}

function navigationPlace(place: TripLeg["from"]) {
  return { name: safeText(place.name), coordinates: coordinate([place.lng, place.lat]) };
}

function groundTrip({ payload }: GroundMobileSession) {
  const { mode, route, alternatives, ...plan } = payload.startPackage;
  const progress = payload.progress as NavProgress | null;
  const geometry = (route as unknown as Route).geometry;
  return {
    mode,
    routeProvider: safeText(plan.routeProvider),
    route: {
      distance: finiteNumber(route.distance, 0),
      duration: finiteNumber(route.duration, 0),
      pointCount: geometry.length,
      geometry: sampleCoordinates(geometry),
    },
    alternatives: ((alternatives ?? []) as unknown as Route[]).slice(0, 8).map((alternative) => ({
      distance: finiteNumber(alternative.distance, 0),
      duration: finiteNumber(alternative.duration, 0),
      pointCount: alternative.geometry.length,
    })),
    routeSelectionIntent: plan.routeSelectionIntent,
    routeOptions: {
      avoidHighways: plan.routeOptions?.avoidHighways === true,
      avoidTolls: plan.routeOptions?.avoidTolls === true,
      avoidFerries: plan.routeOptions?.avoidFerries === true,
      avoidClosures: plan.routeOptions?.avoidClosures === true,
    },
    destinationWaypoints: sampleCoordinates(plan.destinationWaypoints).slice(0, 32),
    progress: progress && {
      currentStepIndex: progress.currentStepIndex,
      distanceToNextManeuver: finiteNumber(progress.distanceToNextManeuver, 0),
      distanceRemaining: finiteNumber(progress.distanceRemaining, 0),
      durationRemaining: finiteNumber(progress.durationRemaining, 0),
      snapped: coordinate(progress.snapped),
      strayed: progress.strayed
        ? {
            coordinates: coordinate(progress.strayed.coords),
            heading: finiteNumber(progress.strayed.heading),
          }
        : null,
      alongMeters: finiteNumber(progress.alongMeters, 0),
      deviationMeters: finiteNumber(progress.deviationMeters, 0),
      segmentIndex: progress.segmentIndex,
      eta: isoFromMillis(progress.etaEpochMs),
      bearing: finiteNumber(progress.bearing),
      speedMps: finiteNumber(progress.speedMps, 0),
    },
  };
}

function transitTrip({ payload }: TransitMobileSession) {
  const itinerary = payload.startPackage.itinerary as unknown as TripItinerary;
  return {
    departure: safeText(itinerary.startTime),
    arrival: safeText(itinerary.endTime),
    legs: itinerary.legs.slice(0, 32).map((leg) => ({
      mode: safeText(leg.mode),
      line: safeText(leg.route?.shortName),
      from: navigationPlace(leg.from),
      to: navigationPlace(leg.to),
      departure: safeText(leg.startTime),
      arrival: safeText(leg.endTime),
    })),
  };
}

/** The trip kept in this browser, without the token that refreshes a planned journey. */
function activeNavigationSnapshot({ session }: SavedTrip) {
  const { startPackage } = session.payload;
  const summary = {
    schemaVersion: session.schemaVersion,
    kind: session.kind,
    status: session.status,
    startedAt: isoFromMillis(session.startedAtMs),
    updatedAt: isoFromMillis(session.updatedAtMs),
    stops: (startPackage.journey?.waypoints ?? []).map(({ label, lng, lat }) => ({
      name: safeText(label),
      coordinates: coordinate([lng, lat]),
    })),
    trip: session.kind === "ground" ? groundTrip(session) : transitTrip(session),
    lastKnownPosition: session.lastAcceptedFix
      ? {
          coordinates: coordinate(session.lastAcceptedFix.coords),
          timestamp: isoFromMillis(session.lastAcceptedFix.timestampMs),
        }
      : null,
  };
  const encoded = JSON.stringify(summary);
  return Buffer.byteLength(encoded, "utf8") <= MAX_ACTIVE_NAVIGATION_BYTES ? summary : null;
}

function devicePackage(record: OfflinePackageEntry) {
  if (record.status === "unsupported")
    return { id: record.id, name: record.name.slice(0, 256), status: record.status };
  const coverage = record.manifest.coverage;
  return {
    id: record.id,
    name: record.name.slice(0, 256),
    status: record.status,
    bytesReceived: record.bytesReceived,
    bytesTotal: record.bytesTotal,
    verifiedPrefixBytes: record.verifiedPrefixBytes,
    createdAt: new Date(record.createdAt).toISOString(),
    updatedAt: new Date(record.updatedAt).toISOString(),
    ...(record.downloadedAt ? { downloadedAt: new Date(record.downloadedAt).toISOString() } : {}),
    coverage: {
      bbox: coverage.bbox,
      minZoom: coverage.minZoom,
      maxZoom: coverage.maxZoom,
    },
  };
}

export interface PrivacyDeviceExport {
  version: typeof PRIVACY_DEVICE_EXPORT_VERSION;
  generatedAt: string;
  source: "browser-device";
  note: string;
  preferences: Record<string, string>;
  localGarage: ReturnType<typeof localGarageSnapshot>;
  activeNavigation: ReturnType<typeof activeNavigationSnapshot>;
  offlinePackages: ReturnType<typeof devicePackage>[];
}

export async function collectPrivacyDeviceData(now = new Date()): Promise<PrivacyDeviceExport> {
  const preferences: Record<string, string> = {};
  if (typeof window !== "undefined") {
    for (const key of PREFERENCE_KEYS) {
      const value = safeString(window.localStorage.getItem(key));
      if (value !== null) preferences[key] = value;
    }
  }
  let offlinePackages: ReturnType<typeof devicePackage>[] = [];
  try {
    const records = await createOfflinePackageStorage().list();
    offlinePackages = records.slice(0, 256).map(devicePackage);
  } catch {
    offlinePackages = [];
  }
  let localGarage: ReturnType<typeof localGarageSnapshot> = { vehicles: [], parked: [] };
  try {
    localGarage = localGarageSnapshot();
  } catch {
    /* corrupt local values are omitted */
  }
  let activeNavigation: ReturnType<typeof activeNavigationSnapshot> = null;
  try {
    const saved = await readSavedTrip();
    // On a shared computer it may be the trip of someone else.
    if (saved && saved.ownerId === settledOwner()) {
      activeNavigation = activeNavigationSnapshot(saved);
    }
  } catch {
    activeNavigation = null;
  }
  const result: PrivacyDeviceExport = {
    version: PRIVACY_DEVICE_EXPORT_VERSION,
    generatedAt: now.toISOString(),
    source: "browser-device",
    note: "This supplement contains only an allowlisted snapshot from this browser/device: preferences, local garage and parked state, a bounded active navigation session, and offline-map metadata. It is not uploaded to OpenMapX; caches, downloaded map bytes, credentials, session state, query history and unknown storage are intentionally excluded.",
    preferences,
    localGarage,
    activeNavigation,
    offlinePackages,
  };
  // The final object is built exclusively from the allowlists above. Keep a
  // hard output bound so a future local record cannot turn the download into
  // an unbounded browser-memory operation.
  if (Buffer.byteLength(JSON.stringify(result), "utf8") > PRIVACY_DEVICE_EXPORT_MAX_BYTES) {
    result.activeNavigation = null;
    result.offlinePackages = result.offlinePackages.slice(0, 32);
  }
  return result;
}

export async function downloadPrivacyDeviceData(): Promise<void> {
  const signal = fileSaveSignal();
  const data = await collectPrivacyDeviceData();
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: "application/json" });
  const day = new Date().toISOString().slice(0, 10);
  await downloadFile(blob, `openmapx-device-data-${day}.json`, signal);
}
