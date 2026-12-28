"use client";

import Box from "@mui/material/Box";
import Typography from "@mui/material/Typography";
import { useDirectionsStore } from "@openmapx/core";
import { useTranslations } from "next-intl";
import { useShallow } from "zustand/react/shallow";
import { EvPlanActions } from "@/components/panels/directions/EvPlanActions";
import { EvPlanCard } from "@/components/panels/directions/EvPlanCard";
import { EvVehiclePanel } from "@/components/panels/directions/EvVehiclePanel";
import { FlightPanel } from "@/components/panels/directions/FlightPanel";
import { RidePanel } from "@/components/panels/directions/RidePanel";
import { RouteGapNote } from "@/components/panels/directions/RouteGapNote";
import { TransitChainView } from "@/components/panels/directions/TransitChainView";
import { waypointPlaceholder } from "@/components/panels/directions/WaypointList";
import { GroundRouteResults } from "./GroundRouteResults";
import {
  NoRoutesFound,
  planState,
  type RouteRecoveryActions,
  RouteResultStates,
} from "./RouteResultStates";
import { TransitItineraryResults } from "./TransitItineraryResults";
import type { DirectionsDetailsNavigation } from "./useDirectionsDetailsNavigation";
import type { GroundDirectionsPlan } from "./useGroundDirectionsPlan";
import type { TransitDirectionsPlan } from "./useTransitDirectionsPlan";

interface DirectionsResultsProps {
  ground: GroundDirectionsPlan;
  transit: TransitDirectionsPlan;
  recovery: RouteRecoveryActions;
  details: DirectionsDetailsNavigation;
  onNotify: (message: string) => void;
}

/** The answer area under the trip form, for the active mode. */
export function DirectionsResults({
  ground,
  transit,
  recovery,
  details,
  onNotify,
}: DirectionsResultsProps) {
  const t = useTranslations("directions");
  const { mode, isEvMode, waypoints } = useDirectionsStore(
    useShallow((s) => ({ mode: s.mode, isEvMode: s.isEvMode, waypoints: s.waypoints })),
  );

  if (mode === "flying") return <FlightPanel />;

  if (mode === "ride") {
    // Ride mode plans the road route like driving; only its results area differs.
    const route = ground.directionsQuery.isError ? undefined : ground.directions.data?.routes[0];
    return (
      <>
        {ground.allWaypointsFilled && (
          <RouteResultStates state={ground.directions} recovery={recovery} />
        )}
        <RidePanel
          route={
            route ? { distanceMeters: route.distance, durationSeconds: route.duration } : undefined
          }
        />
      </>
    );
  }

  if (!ground.allWaypointsFilled && !(mode === "transit" && transit.isImported)) {
    const missing = waypoints.findIndex((waypoint) => !waypoint.coords);
    return (
      <Box sx={{ px: 2, py: 3, textAlign: "center" }}>
        <Typography variant="body2" sx={{ color: "text.secondary" }}>
          {waypointPlaceholder(t, missing, waypoints.length)}
        </Typography>
      </Box>
    );
  }

  if (isEvMode) {
    return (
      <>
        <EvVehiclePanel />
        {ground.evRequest && (
          <RouteResultStates state={ground.ev} recovery={recovery}>
            <RouteGapNote route={ground.ev.data?.routes[0]} />
            {ground.ev.data && (
              <EvPlanCard
                result={ground.ev.data}
                actions={
                  ground.evTrip && (
                    <EvPlanActions
                      plan={ground.ev.data}
                      trip={ground.evTrip}
                      onDetails={() => details.openRoute(0)}
                    />
                  )
                }
                onRetryWithoutNetworkRestriction={() =>
                  useDirectionsStore.getState().setEvNetworkRetry(ground.evRequest)
                }
              />
            )}
          </RouteResultStates>
        )}
      </>
    );
  }

  if (transit.isChained) {
    const chain = planState(transit.chainQuery, () => false);
    return (
      <RouteResultStates state={chain} recovery={recovery}>
        {chain.data && (
          <>
            {chain.data.segments.length === 0 && <NoRoutesFound actions={recovery} />}
            <TransitChainView
              replanOptions={transit.replanOptions}
              plan={chain.data}
              onSegmentDetails={(index) => {
                const itinerary = chain.data?.segments[index]?.itinerary;
                if (itinerary) details.openTransit({ identity: transit.queryIdentity, itinerary });
              }}
              waypointLabels={waypoints.map((wp) => wp.label)}
            />
          </>
        )}
      </RouteResultStates>
    );
  }

  if (mode === "transit") {
    return (
      <TransitItineraryResults
        transit={transit}
        recovery={recovery}
        details={details}
        onNotify={onNotify}
      />
    );
  }

  return <GroundRouteResults ground={ground} recovery={recovery} details={details} />;
}
