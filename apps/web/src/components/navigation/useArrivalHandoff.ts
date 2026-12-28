"use client";

import {
  bboxAroundPoint,
  type CategoryPlace,
  encodeJourneyIntent,
  fetchDirections,
  haversineDistance,
  honoursRoadAvoidance,
  type LngLat,
  type Route,
  useCategorySearch,
  useDataSourceSearch,
  useDataSources,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type SaveParkingResult, useSaveParking } from "@/components/panels/parking/useSaveParking";
import { routeTarget } from "@/lib/directions/routeTarget";
import { useNavigationMutations } from "@/lib/navigation/trip/useNavigationMutations";
import { useStartNavigation } from "@/lib/navigation/trip/useStartNavigation";
import { MIN_WALKING_HANDOFF_METERS, PARKING_MODES } from "@/lib/navigation/trip/walkOffer";
import {
  byDistance,
  MEASURED_PARKING,
  measureParkingLegs,
  type ParkingLegs,
  rankParking,
} from "./arrivalParkingLegs";
import {
  fromParkingSourceResult,
  fromPlaceSearch,
  type NearbyParkingPlace,
  PARKING_SOURCE_ID,
} from "./nearbyParking";
import { getParkingCoords } from "./parkingCoords";
import { useWalkingOptions, useWalkToDestination } from "./useWalkToDestination";

const SEARCH_RADIUS_METERS = 500;
/** Only sites taking vehicles now: the parking source judges their hours. */
const OPEN_NOW: Record<string, unknown> = { open_now: true };
const PARKING_LEG_TIMEOUT_MS = 15_000;

/** A point to about ten metres, so position noise does not restart a measurement. */
function roundedPoint([lng, lat]: LngLat): string {
  return `${lng.toFixed(4)},${lat.toFixed(4)}`;
}

export interface UseArrivalHandoffOptions {
  onClose: () => void;
  destinationName?: string | null;
}

export interface UseArrivalHandoffResult {
  destinationName: string | null;
  destinationCoords: LngLat | null;
  canSaveParking: boolean;
  showParkingOptions: boolean;
  isSavingParking: boolean;
  isParkingSaved: boolean;
  handleSaveParking: () => Promise<SaveParkingResult>;
  walkingRoute: Route | null;
  isWalkingLoading: boolean;
  handleStartWalking: () => Promise<boolean>;
  nearbyParking: NearbyParkingPlace[];
  isParkingLoading: boolean;
  selectedParking: CategoryPlace | null;
  handleSelectParking: (place: CategoryPlace | null) => void;
  handleDriveToParking: (place: CategoryPlace) => Promise<boolean>;
  isStartingHandoff: boolean;
  handleDone: () => void;
}

export function useArrivalHandoff({
  onClose,
  destinationName = null,
}: UseArrivalHandoffOptions): UseArrivalHandoffResult {
  const locale = useLocale();
  const units = useSettingsStore((state) => state.units);
  const kind = useNavigationStore((state) => state.kind);
  const mode = useNavigationStore((state) => state.mode);
  const route = useNavigationStore((state) => state.route);
  const progress = useNavigationStore((state) => state.progress);
  const routeProvider = useNavigationStore((state) => state.routeProvider);
  const journey = useNavigationStore((s) => s.journey);
  const parkingLeg = useNavigationStore((s) => s.parkingLeg);
  const walkingOptions = useWalkingOptions(journey);
  const routeOptions = useMemo(
    () => ({
      ...walkingOptions,
      avoidHighways: honoursRoadAvoidance(mode) && !!journey?.avoidHighways,
      avoidTolls: honoursRoadAvoidance(mode) && !!journey?.avoidTolls,
    }),
    [walkingOptions, mode, journey],
  );
  const { completeArrival } = useNavigationMutations();
  const { startGround } = useStartNavigation();
  const { saveHere, isSaving: isSavingParking } = useSaveParking();

  const [isParkingSaved, setIsParkingSaved] = useState(false);
  const [selectedParking, setSelectedParking] = useState<CategoryPlace | null>(null);

  const isDrivingArrival = kind === "ground" && PARKING_MODES.has(mode);
  const canSaveParking = isDrivingArrival;
  const showParkingOptions = isDrivingArrival && !parkingLeg;
  const destination = journey?.waypoints.at(-1);
  const destinationCoords = useMemo<LngLat | null>(
    () =>
      destination
        ? routeTarget({ coords: [destination.lng, destination.lat], place: destination.place })
        : (route?.geometry.at(-1) ?? null),
    [destination, route],
  );
  const resolvedDestinationName = destination?.label || destinationName;
  // Car and replay starts can have a route without a planner draft. Capture its
  // endpoints before replacing the active leg, while the destination is known.
  const handoffJourney = useMemo(() => {
    if (journey) return journey;
    const origin = route?.geometry[0];
    if (!origin || !destinationCoords || !isDrivingArrival) return undefined;
    return (
      encodeJourneyIntent({
        mode,
        waypoints: [
          { coords: origin, label: "" },
          { coords: destinationCoords, label: resolvedDestinationName ?? "" },
        ],
        avoidHighways: routeOptions.avoidHighways,
        avoidTolls: routeOptions.avoidTolls,
        avoidFerries: routeOptions.avoidFerries,
      }) ?? undefined
    );
  }, [
    journey,
    route,
    destinationCoords,
    resolvedDestinationName,
    mode,
    routeOptions,
    isDrivingArrival,
  ]);
  const currentCoords = progress?.snapped ?? route?.geometry.at(-1) ?? destinationCoords;

  const parkingBbox = useMemo(
    () =>
      showParkingOptions && destinationCoords
        ? bboxAroundPoint(destinationCoords, SEARCH_RADIUS_METERS)
        : null,
    [destinationCoords, showParkingOptions],
  );
  // The parking source knows which sites are closed, kept for others or full;
  // the place search stands in while it is not offered or does not answer.
  const { data: dataSources, isLoading: isSourceListLoading } = useDataSources({
    enabled: showParkingOptions,
  });
  const hasParkingSource =
    dataSources?.sources.some((source) => source.id === PARKING_SOURCE_ID) ?? false;
  const parkingSourceSearch = useDataSourceSearch(
    showParkingOptions && hasParkingSource ? PARKING_SOURCE_ID : null,
    parkingBbox,
    OPEN_NOW,
  );
  const parkingSourceFailed =
    parkingSourceSearch.isError ||
    (parkingSourceSearch.partial === "unavailable" && !parkingSourceSearch.data?.length);
  const fromParkingSource = hasParkingSource && !parkingSourceFailed;
  const { data: poiData, isLoading: isPoiLoading } = useCategorySearch(
    showParkingOptions && !isSourceListLoading && !fromParkingSource ? "parking" : null,
    parkingBbox,
    locale,
  );
  const isParkingLoading =
    showParkingOptions &&
    (isSourceListLoading || (fromParkingSource ? parkingSourceSearch.isLoading : isPoiLoading));

  const closestParking = useMemo(() => {
    if (!destinationCoords) return [];
    const candidates = fromParkingSource
      ? (parkingSourceSearch.data ?? []).map(fromParkingSourceResult)
      : (poiData?.results ?? []).map((place) => fromPlaceSearch(place));
    return byDistance(
      candidates.filter((place): place is NearbyParkingPlace => place !== null),
      destinationCoords,
    );
  }, [destinationCoords, fromParkingSource, parkingSourceSearch.data, poiData]);

  // The closest few are measured by the drive to them and the walk on to the
  // destination, once per arrival and shortlist rather than per position fix.
  const measuredParking = useMemo(
    () => closestParking.slice(0, MEASURED_PARKING),
    [closestParking],
  );
  const measureKey =
    showParkingOptions && currentCoords && destinationCoords && measuredParking.length > 0
      ? JSON.stringify([
          roundedPoint(currentCoords),
          roundedPoint(destinationCoords),
          mode,
          routeOptions,
          measuredParking.map((place) => [place.id, place.coordinates]),
        ])
      : null;
  const measureInputs = useRef({
    currentCoords,
    destinationCoords,
    measuredParking,
    walkingOptions,
    mode,
    routeOptions,
    units,
    locale,
  });
  measureInputs.current = {
    currentCoords,
    destinationCoords,
    measuredParking,
    walkingOptions,
    mode,
    routeOptions,
    units,
    locale,
  };
  const [measuredLegs, setMeasuredLegs] = useState<{ key: string; legs: ParkingLegs[] } | null>(
    null,
  );
  useEffect(() => {
    const inputs = measureInputs.current;
    if (!measureKey || !inputs.currentCoords || !inputs.destinationCoords) return;
    const controller = new AbortController();
    const plan = (params: Parameters<typeof fetchDirections>[0], signal: AbortSignal) =>
      fetchDirections(params, undefined, { signal, timeoutMs: PARKING_LEG_TIMEOUT_MS });
    void measureParkingLegs({
      from: inputs.currentCoords,
      destination: inputs.destinationCoords,
      candidates: inputs.measuredParking,
      signal: controller.signal,
      drive: (legWaypoints, signal) =>
        plan(
          {
            waypoints: legWaypoints,
            mode: inputs.mode,
            units: inputs.units,
            lang: inputs.locale,
            ...inputs.routeOptions,
          },
          signal,
        ),
      walk: (legWaypoints, signal) =>
        plan(
          {
            waypoints: legWaypoints,
            mode: "walking",
            ...inputs.walkingOptions,
            units: inputs.units,
            lang: inputs.locale,
          },
          signal,
        ),
    })
      .then((legs) => {
        if (!controller.signal.aborted) setMeasuredLegs({ key: measureKey, legs });
      })
      .catch(() => {
        // Cancelled for a newer shortlist; the distance order stands meanwhile.
      });
    return () => controller.abort();
  }, [measureKey]);

  const nearbyParking = useMemo(
    () =>
      rankParking(
        closestParking,
        measuredLegs && measuredLegs.key === measureKey ? measuredLegs.legs : null,
      ),
    [closestParking, measuredLegs, measureKey],
  );

  useEffect(() => {
    if (selectedParking && !nearbyParking.some((place) => place.id === selectedParking.id)) {
      setSelectedParking(null);
    }
  }, [nearbyParking, selectedParking]);

  const walkOrigin = currentCoords;
  const walkDistance =
    walkOrigin && destinationCoords ? haversineDistance(walkOrigin, destinationCoords) : 0;
  const shouldOfferWalking =
    isDrivingArrival &&
    walkOrigin !== null &&
    destinationCoords !== null &&
    walkDistance >= MIN_WALKING_HANDOFF_METERS;
  const { walkingRoute, isWalkingLoading, startWalking, handOff, isStarting } =
    useWalkToDestination({
      // Ordinary arrival coordinates are already at the destination, so
      // requesting a zero-length route is noise.
      from: shouldOfferWalking ? walkOrigin : null,
      to: destinationCoords,
      journey: handoffJourney,
      completeArrival,
    });

  const handleSaveParking = useCallback(async (): Promise<SaveParkingResult> => {
    try {
      const result = await saveHere({ source: "arrival", mode });
      if (result === "saved") setIsParkingSaved(true);
      return result;
    } catch {
      return "failed";
    }
  }, [saveHere, mode]);

  const handleSelectParking = useCallback((place: CategoryPlace | null) => {
    setSelectedParking((current) => (current?.id === place?.id ? current : place));
  }, []);

  const navigationLocale = locale.startsWith("de") ? "de" : "en";
  const handleDriveToParking = useCallback(
    async (place: CategoryPlace): Promise<boolean> => {
      const parkingCoords = getParkingCoords(place);
      if (!currentCoords || !parkingCoords || !destinationCoords) return false;
      return handOff(async () => {
        const { tripSessionId } = useNavigationStore.getState();
        const result = await fetchDirections({
          waypoints: [currentCoords, parkingCoords],
          mode,
          units,
          lang: locale,
          ...routeOptions,
        });
        const [parkingRoute, ...alternatives] = result.routes;
        // Another trip may have begun while this one's next leg was planned.
        if (!parkingRoute || useNavigationStore.getState().tripSessionId !== tripSessionId)
          return false;
        const completed = await completeArrival();
        if (!completed) return false;
        const started = await startGround({
          journey: handoffJourney,
          continuesTrip: true,
          parkingLeg: true,
          route: parkingRoute,
          alternatives,
          mode,
          destinationWaypoints: [currentCoords, parkingCoords],
          routeProvider: result.provider ?? routeProvider ?? undefined,
          routeSelectionIntent: "userSelected",
          routeOptions,
          locale: navigationLocale,
          units,
        });
        return started.ok;
      });
    },
    [
      completeArrival,
      currentCoords,
      destinationCoords,
      handOff,
      locale,
      mode,
      navigationLocale,
      handoffJourney,
      routeOptions,
      routeProvider,
      startGround,
      units,
    ],
  );

  return {
    destinationName: resolvedDestinationName,
    destinationCoords,
    canSaveParking,
    showParkingOptions,
    isSavingParking,
    isParkingSaved,
    handleSaveParking,
    walkingRoute,
    isWalkingLoading,
    handleStartWalking: startWalking,
    nearbyParking,
    isParkingLoading,
    selectedParking,
    handleSelectParking,
    handleDriveToParking,
    isStartingHandoff: isStarting,
    handleDone: onClose,
  };
}
