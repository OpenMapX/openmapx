import {
  type EvDirectionsRequest,
  type EvVehicleSpec,
  evDirectionsQueryKey,
  type LngLat,
} from "@openmapx/core";
import { hashKey } from "@tanstack/react-query";

/** Prefix marking a `vehicleId` that names a garage vehicle rather than a dataset preset. */
export const GARAGE_VEHICLE_PREFIX = "garage:";

export function garageVehicleId(id: string): string {
  return `${GARAGE_VEHICLE_PREFIX}${id}`;
}

export function isGarageVehicleId(vehicleId: string): boolean {
  return vehicleId.startsWith(GARAGE_VEHICLE_PREFIX);
}

/**
 * Single source of truth for building the `POST /directions/ev` request body.
 * `DirectionsPanelContent` (the plan card) and `RouteLayer` (the map line +
 * charge-stop pins) each run their own independent `useEvDirections(req)`
 * call — same pattern `useDirections` already uses for the non-EV route — so
 * both must build byte-identical requests for the query cache to hit. Do NOT
 * inline this construction in either caller; extend this function instead.
 */
export interface EvDirectionsRequestInput {
  isEvMode: boolean;
  waypoints: LngLat[];
  allWaypointsFilled: boolean;
  vehicleId: string | null;
  /**
   * Spec of the selected garage vehicle, resolved by the caller. Both callers
   * must resolve it identically: they run independent `useEvDirections` queries
   * and only share a cache entry when their request bodies match byte for byte.
   */
  garageVehicle: EvVehicleSpec | null;
  socStartPct: number;
  socArrivalMinPct: number;
  socTargetPct: number;
  /** Outside temperature in °C; null leaves the planner's default. */
  ambientTempC: number | null;
  departAt?: string;
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  avoidClosures: boolean;
  preferredNetworks: string[];
  avoidedNetworks: string[];
  /** Persisted hard-whitelist preference. */
  exclusiveNetworks: boolean;
  /** The exception applies only to the same vehicle, trip and planning options. */
  networkRetry: EvDirectionsRequest | null;
  preferCheaper: boolean;
  homePricePerKwh: number | null;
  homeCurrency: string;
  units: "metric" | "imperial";
  lang: string;
}

// Prices and presentation affect the response, but never which networks a trip may use.
function networkRetryKey({
  homePricePerKwh,
  homeCurrency,
  units,
  lang,
  ...route
}: EvDirectionsRequest) {
  return hashKey(evDirectionsQueryKey(route));
}

export function buildEvDirectionsRequest(
  input: EvDirectionsRequestInput,
): EvDirectionsRequest | null {
  if (!input.isEvMode || !input.allWaypointsFilled || !input.vehicleId) return null;
  const isGarage = isGarageVehicleId(input.vehicleId);
  // A garage selection that resolves to nothing — the vehicle was deleted, or
  // its spec is incomplete — must not silently plan with another car.
  if (isGarage && !input.garageVehicle) return null;
  const request: EvDirectionsRequest = {
    waypoints: input.waypoints,
    ...(isGarage && input.garageVehicle
      ? { vehicle: input.garageVehicle }
      : { vehicleId: input.vehicleId }),
    socStartPct: input.socStartPct,
    socArrivalMinPct: input.socArrivalMinPct,
    socTargetPct: input.socTargetPct,
    ambientTempC: input.ambientTempC ?? undefined,
    departAt: input.departAt,
    avoidClosures: input.avoidClosures,
    avoidTolls: input.avoidTolls,
    avoidHighways: input.avoidHighways,
    avoidFerries: input.avoidFerries,
    preferredNetworks: input.preferredNetworks,
    avoidedNetworks: input.avoidedNetworks,
    exclusiveNetworks: input.exclusiveNetworks,
    preferCheaper: input.preferCheaper,
    homePricePerKwh: input.homePricePerKwh ?? undefined,
    homeCurrency: input.homeCurrency,
    units: input.units,
    lang: input.lang,
  };
  // A garage vehicle's spec can change without changing its id.
  if (input.networkRetry && networkRetryKey(input.networkRetry) === networkRetryKey(request)) {
    return { ...request, exclusiveNetworks: false };
  }
  return request;
}
