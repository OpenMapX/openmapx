"use client";

import {
  type TravelMode,
  useDebounce,
  useDirections,
  useDirectionsStore,
  useEvDirections,
  useScheduledDirections,
  useSettingsStore,
  useVehicles,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  buildEvDirectionsRequest,
  GARAGE_VEHICLE_PREFIX,
  isGarageVehicleId,
} from "@/lib/buildEvDirectionsRequest";
import { buildScheduleRequest } from "@/lib/directions/scheduleRequest";
import {
  buildGroundRequest,
  drivingWallClocks,
  placedCoordinates,
  tripComplete,
  tripWallClocks,
} from "./directionsRequests";

/** The panel, map and charge pins must all observe the same journey and query keys. */
export function useGroundRouteQueries(enabled = true) {
  const locale = useLocale();
  const directions = useDirectionsStore(
    useShallow((s) => ({
      waypoints: s.waypoints,
      mode: s.mode,
      isEvMode: s.isEvMode,
      evSocStartPct: s.evSocStartPct,
      evSocArrivalMinPct: s.evSocArrivalMinPct,
      evAmbientTempC: s.evAmbientTempC,
      evForceNonExclusive: s.evForceNonExclusive,
      avoidHighways: s.avoidHighways,
      avoidTolls: s.avoidTolls,
      avoidFerries: s.avoidFerries,
      bikeProfile: s.bikeProfile,
      bikeHillPreference: s.bikeHillPreference,
      bikePreferQuietRoads: s.bikePreferQuietRoads,
      bikePreferSmoothSurfaces: s.bikePreferSmoothSurfaces,
      bikeSpeedKmh: s.bikeSpeedKmh,
      timeMode: s.timeMode,
      tripTime: s.tripTime,
      routingProvider: s.routingProvider,
    })),
  );
  const settings = useSettingsStore(
    useShallow((s) => ({
      units: s.units,
      avoidIncidents: s.avoidIncidents,
      evVehicleId: s.evVehicleId,
      evSocTargetPct: s.evSocTargetPct,
      evPreferredNetworks: s.evPreferredNetworks,
      evAvoidedNetworks: s.evAvoidedNetworks,
      evExclusiveNetworks: s.evExclusiveNetworks,
      evPreferCheaper: s.evPreferCheaper,
      evHomePricePerKwh: s.evHomePricePerKwh,
      evHomeCurrency: s.evHomeCurrency,
    })),
  );
  const { data: garageVehicles } = useVehicles();
  const { waypoints, mode, isEvMode } = directions;
  // A ride sets off when the driver comes, so it has no picker for the time.
  const timeMode = mode === "ride" ? "now" : directions.timeMode;
  const { units, avoidIncidents } = settings;

  // Ride mode still needs the real road route: it draws on the map and gives
  // the panel its trip summary, so it plans like driving.
  const routeMode: TravelMode = mode === "ride" ? "driving" : mode;
  const plansGround = enabled && mode !== "transit" && mode !== "flying";
  const routeWaypoints = useMemo(() => placedCoordinates(waypoints), [waypoints]);
  const allWaypointsFilled = tripComplete(waypoints);
  const origin = waypoints[0]?.coords ?? null;
  const destination = waypoints.at(-1)?.coords ?? null;

  // Debounced so dragging the time picker or typing a temperature does not plan per change.
  const tripTime = useDebounce(directions.tripTime, 500);
  const evAmbientTempC = useDebounce(directions.evAmbientTempC, 500);
  const tripClocks = tripWallClocks(directions.timeMode, tripTime);
  const { departAt, arriveBy } = drivingWallClocks(mode, timeMode, tripTime);
  const options = useMemo(
    () => ({
      mode: routeMode,
      avoidHighways: directions.avoidHighways,
      avoidTolls: directions.avoidTolls,
      avoidFerries: directions.avoidFerries,
      bikeProfile: directions.bikeProfile,
      bikeHillPreference: directions.bikeHillPreference,
      bikePreferQuietRoads: directions.bikePreferQuietRoads,
      bikePreferSmoothSurfaces: directions.bikePreferSmoothSurfaces,
      bikeSpeedKmh: directions.bikeSpeedKmh,
      avoidClosures: avoidIncidents,
      units,
      lang: locale,
    }),
    [
      routeMode,
      directions.avoidHighways,
      directions.avoidTolls,
      directions.avoidFerries,
      directions.bikeProfile,
      directions.bikeHillPreference,
      directions.bikePreferQuietRoads,
      directions.bikePreferSmoothSurfaces,
      directions.bikeSpeedKmh,
      avoidIncidents,
      units,
      locale,
    ],
  );
  const scheduleRequest = useMemo(
    () =>
      plansGround && !isEvMode
        ? buildScheduleRequest({ ...options, waypoints, timeMode, tripTime })
        : null,
    [plansGround, isEvMode, options, waypoints, timeMode, tripTime],
  );
  const scheduledQuery = useScheduledDirections(scheduleRequest);
  const groundRequest = useMemo(
    () =>
      buildGroundRequest({
        ...options,
        departAt,
        arriveBy,
        provider: directions.routingProvider ?? undefined,
      }),
    [options, departAt, arriveBy, directions.routingProvider],
  );
  const directionsQuery = useDirections({
    ...groundRequest,
    waypoints:
      plansGround && !isEvMode && !scheduleRequest && allWaypointsFilled ? routeWaypoints : [],
  });

  const garageVehicle =
    settings.evVehicleId && isGarageVehicleId(settings.evVehicleId)
      ? (garageVehicles?.find(
          (v) => v.id === settings.evVehicleId?.slice(GARAGE_VEHICLE_PREFIX.length),
        )?.ev ?? null)
      : null;
  const evRequest = useMemo(
    () =>
      buildEvDirectionsRequest({
        isEvMode,
        waypoints: routeWaypoints,
        allWaypointsFilled,
        vehicleId: settings.evVehicleId,
        garageVehicle,
        socStartPct: directions.evSocStartPct,
        socArrivalMinPct: directions.evSocArrivalMinPct,
        socTargetPct: settings.evSocTargetPct,
        ambientTempC: evAmbientTempC,
        departAt,
        avoidHighways: directions.avoidHighways,
        avoidTolls: directions.avoidTolls,
        avoidFerries: directions.avoidFerries,
        avoidClosures: avoidIncidents,
        preferredNetworks: settings.evPreferredNetworks,
        avoidedNetworks: settings.evAvoidedNetworks,
        exclusiveNetworks: settings.evExclusiveNetworks,
        forceNonExclusive: directions.evForceNonExclusive,
        preferCheaper: settings.evPreferCheaper,
        homePricePerKwh: settings.evHomePricePerKwh,
        homeCurrency: settings.evHomeCurrency,
        units,
        lang: locale,
      }),
    [
      isEvMode,
      routeWaypoints,
      allWaypointsFilled,
      settings.evVehicleId,
      garageVehicle,
      directions.evSocStartPct,
      directions.evSocArrivalMinPct,
      evAmbientTempC,
      settings.evSocTargetPct,
      departAt,
      directions.avoidHighways,
      directions.avoidTolls,
      directions.avoidFerries,
      avoidIncidents,
      settings.evPreferredNetworks,
      settings.evAvoidedNetworks,
      settings.evExclusiveNetworks,
      directions.evForceNonExclusive,
      settings.evPreferCheaper,
      settings.evHomePricePerKwh,
      settings.evHomeCurrency,
      units,
      locale,
    ],
  );
  // No plan while a temperature is typed: the one at hand is for the temperature before.
  const isTyping = directions.evAmbientTempC !== evAmbientTempC;
  const evQuery = useEvDirections(enabled && !isTyping ? evRequest : null);

  return {
    isEvMode,
    waypoints,
    mode,
    routeMode,
    timeMode,
    tripClocks,
    origin,
    destination,
    routeWaypoints,
    allWaypointsFilled,
    settings,
    garageVehicles,
    options,
    groundRequest,
    scheduleRequest,
    evRequest,
    directionsQuery,
    scheduledQuery,
    evQuery,
  };
}
