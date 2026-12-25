"use client";

import Box from "@mui/material/Box";
import Divider from "@mui/material/Divider";
import {
  isTimedGroundMode,
  selectedRouteIndex,
  timeZoneAt,
  useDirectionsStore,
  useSettingsStore,
  type Waypoint,
} from "@openmapx/core";
import { routeToGpx } from "@openmapx/core/route-gpx";
import { EXPORT_CONTENT_TYPE } from "@openmapx/core/saved-place-export";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { useTranslations } from "next-intl";
import { useShallow } from "zustand/react/shallow";
import { DetailsView } from "@/components/panels/directions/DetailsView";
import { RouteCard } from "@/components/panels/directions/RouteCard";
import { RouteGapNote } from "@/components/panels/directions/RouteGapNote";
import { RouteStopSearch } from "@/components/panels/directions/RouteStopSearch";
import { TripScheduleCard } from "@/components/panels/directions/TripScheduleCard";
import { useMobileSheet } from "@/components/panels/sheet/sheetState";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { downloadFile } from "@/lib/downloadFile";
import { useMobileRuntime } from "@/lib/mobile/useMobileRuntime";
import { routeAttributions } from "@/lib/routeAttributions";
import { MultiStopRouteSummary } from "./MultiStopRouteSummary";
import { type RouteRecoveryActions, RouteResultStates } from "./RouteResultStates";
import type { DirectionsDetailsNavigation } from "./useDirectionsDetailsNavigation";
import type { GroundDirectionsPlan } from "./useGroundDirectionsPlan";
import { canStartGroundNavigation, useGroundRouteStart } from "./useGroundRouteStart";

interface GroundRouteResultsProps {
  ground: GroundDirectionsPlan;
  recovery: RouteRecoveryActions;
  details: DirectionsDetailsNavigation;
}

/** A road trip's answer: a scheduled trip, one multi-stop route, or alternative routes. */
export function GroundRouteResults({ ground, recovery, details }: GroundRouteResultsProps) {
  const { scheduleRequest } = ground;
  const scheduledData = ground.scheduled.data;
  const data = ground.directions.data;
  const t = useTranslations("directions");
  const tc = useTranslations("common");
  const { snapTo } = useMobileSheet();
  const units = useSettingsStore((s) => s.units);
  const { waypoints, mode, activeRouteIndex } = useDirectionsStore(
    useShallow((s) => ({
      waypoints: s.waypoints,
      mode: s.mode,
      activeRouteIndex: s.activeRouteIndex,
    })),
  );

  const routingCredits = (
    <AttributionStrip
      attributions={ground.routingAttributions}
      variant="panel-header"
      label={tc("dataSources")}
    />
  );
  const routeCardImpact = (i: number) => ({
    impact: ground.impacts.impacts[i],
    impactUnavailableReason: ground.impacts.unavailableReason,
    vehicles: ground.impacts.compatibleVehicles,
    onUpdateAssumptions: ground.impacts.updateAssumptions,
  });

  if (scheduleRequest) {
    const destination = waypoints.at(-1)?.coords ?? null;
    return (
      <RouteResultStates state={ground.scheduled} recovery={recovery}>
        {scheduledData && (
          <>
            <RouteGapNote route={scheduledData.routes[0]} />
            {scheduledData.routes.map((route, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: routes have no stable id
              <Box key={i}>
                <RouteCard
                  route={route}
                  index={i}
                  active
                  selectionKind="peek"
                  isFastest={i === ground.fastestRouteIndex}
                  onSelect={() => snapTo("peek")}
                  onDetails={() => details.openRoute(i)}
                  units={units}
                  arrivalContext={{
                    kind: "scheduled",
                    arrival: scheduledData.schedule.arrival,
                    destinationTimeZone: destination
                      ? timeZoneAt(destination[1], destination[0])
                      : null,
                  }}
                  provider={scheduledData.provider}
                  roadConditionImpact={scheduledData.roadConditionImpact}
                  {...routeCardImpact(i)}
                />
              </Box>
            ))}
            <Divider />
            <TripScheduleCard
              schedule={scheduledData.schedule}
              fidelity={scheduledData.fidelity}
              warnings={scheduledData.warnings}
              waypointLabels={waypoints.map((wp) => wp.label)}
            />
            {routingCredits}
          </>
        )}
      </RouteResultStates>
    );
  }

  const selectedIndex = data ? selectedRouteIndex(activeRouteIndex, data.routes.length) : 0;
  const stopSearchRoute =
    canStartGroundNavigation(mode) && data ? data.routes[selectedIndex] : undefined;
  // Under the route cards of a plain ground trip, with or without stops; the
  // EV, scheduled and ride branches never render it.
  const stopSearch =
    stopSearchRoute && data && (stopSearchRoute.geometry?.length ?? 0) >= 2 ? (
      <>
        <Divider />
        <RouteStopSearch
          route={stopSearchRoute}
          provider={data.provider}
          request={ground.groundRequest}
          units={units}
        />
      </>
    ) : null;

  return (
    <RouteResultStates state={ground.directions} recovery={recovery}>
      <RouteGapNote route={data?.routes[selectedIndex]} />
      {data?.routes[0] &&
        (ground.multiStop ? (
          <>
            <MultiStopRouteSummary
              route={data.routes[0]}
              waypoints={waypoints}
              units={units}
              arrivalContext={ground.arrivalContext}
              provider={data.provider}
              roadConditionImpact={data.roadConditionImpact}
              onDetails={() => details.openRoute(0)}
            />
            {stopSearch}
            {routingCredits}
          </>
        ) : (
          <>
            <Box role="radiogroup" aria-label={t("routes")}>
              {data.routes.map((route, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: routes have no stable id
                <Box key={i}>
                  <RouteCard
                    route={route}
                    index={i}
                    active={i === selectedIndex}
                    isFastest={i === ground.fastestRouteIndex}
                    onSelect={() => {
                      useDirectionsStore.getState().setActiveRouteIndex(i);
                      snapTo("peek");
                    }}
                    onDetails={() => details.openRoute(i)}
                    units={units}
                    arrivalContext={ground.arrivalContext}
                    alternatives={data.routes.filter((_, idx) => idx !== i)}
                    provider={data.provider}
                    roadConditionImpact={data.roadConditionImpact}
                    {...routeCardImpact(i)}
                  />
                  {i < data.routes.length - 1 && <Divider />}
                </Box>
              ))}
            </Box>
            {stopSearch}
            {routingCredits}
          </>
        ))}
    </RouteResultStates>
  );
}

type DisplayedRoutes = NonNullable<GroundDirectionsPlan["displayed"]>;

interface GroundRouteDetailsProps {
  displayed: DisplayedRoutes;
  routeIndex: number;
  allowAlternatives?: boolean;
  /** The stops of the route; an electric plan adds its charging stops to the entered ones. */
  waypoints: readonly Waypoint[];
  /** The sources of stops that were planned rather than entered. */
  stopAttributions?: readonly Attribution[];
  onBack: () => void;
}

/** The turn-by-turn view of one planned road route. */
export function GroundRouteDetails({
  displayed,
  routeIndex,
  allowAlternatives = false,
  waypoints,
  stopAttributions,
  onBack,
}: GroundRouteDetailsProps) {
  const registry = useIntegrationRegistry();
  const units = useSettingsStore((s) => s.units);
  const mode = useDirectionsStore((s) => s.mode);
  const route = displayed.routes[routeIndex];
  if (!route) return null;

  return (
    <GroundRouteDetailsBody
      route={route}
      routeIndex={routeIndex}
      alternatives={
        allowAlternatives ? displayed.routes.filter((_, idx) => idx !== routeIndex) : []
      }
      provider={displayed.provider}
      roadConditionImpact={displayed.roadConditionImpact}
      waypoints={waypoints}
      mode={mode}
      units={units}
      attributions={routeAttributions(registry, displayed.provider, route)}
      stopAttributions={stopAttributions}
      onBack={onBack}
    />
  );
}

function GroundRouteDetailsBody({
  route,
  routeIndex,
  alternatives,
  provider,
  roadConditionImpact,
  waypoints,
  mode,
  units,
  attributions,
  stopAttributions,
  onBack,
}: {
  route: DisplayedRoutes["routes"][number];
  routeIndex: number;
  alternatives: DisplayedRoutes["routes"];
  provider: DisplayedRoutes["provider"] | undefined;
  roadConditionImpact: DisplayedRoutes["roadConditionImpact"] | undefined;
  waypoints: readonly Waypoint[];
  mode: ReturnType<typeof useDirectionsStore.getState>["mode"];
  units: "metric" | "imperial";
  attributions: ReturnType<typeof routeAttributions>;
  stopAttributions?: readonly Attribution[];
  onBack: () => void;
}) {
  const t = useTranslations("directions");
  const { isInstalledShell } = useMobileRuntime();
  const { canStart, start, starting, startError } = useGroundRouteStart({
    route,
    waypoints,
    index: routeIndex,
    alternatives,
    provider,
    roadConditionImpact,
    units,
  });

  const exportGpx = () => {
    const origin = waypoints[0]?.label || t("origin");
    const destination = waypoints.at(-1)?.label || t("destination");
    const name = `${origin} – ${destination}`;
    const gpx = routeToGpx(
      { ...route, contributors: route.contributors ?? attributions },
      {
        name,
        stops: waypoints.flatMap(({ label, coords }) =>
          coords ? [{ name: label, position: coords }] : [],
        ),
      },
    );
    downloadFile(new Blob([gpx], { type: EXPORT_CONTENT_TYPE.gpx }), `${name}.gpx`);
  };

  return (
    <DetailsView
      route={route}
      attributions={attributions}
      stopAttributions={stopAttributions}
      originLabel={waypoints[0]?.label ?? ""}
      destinationLabel={waypoints.at(-1)?.label ?? ""}
      waypointLabels={waypoints.map((wp) => wp.label)}
      units={units}
      onBack={onBack}
      // Ride mode plans a driving route; gate on the store mode as well as route.mode.
      onStart={canStart && canStartGroundNavigation(mode) ? () => void start() : undefined}
      startDisabled={starting}
      startError={startError}
      // The phone app's web view has no downloads.
      onExportGpx={isInstalledShell ? undefined : exportGpx}
    />
  );
}
