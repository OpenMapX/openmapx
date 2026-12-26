"use client";

import Box from "@mui/material/Box";
import { type EvDirectionsResult, useSettingsStore } from "@openmapx/core";
import type { EvPlanTrip } from "./evPlanTrip";
import { RouteCardActions, RouteStartError } from "./routeCardChrome";
import { useGroundRouteStart } from "./useGroundRouteStart";

/** Details and Start for an electric plan, which is followed through its charging stops. */
export function EvPlanActions({
  plan,
  trip,
  onDetails,
}: {
  plan: EvDirectionsResult;
  trip: EvPlanTrip;
  onDetails: () => void;
}) {
  const units = useSettingsStore((s) => s.units);
  const { canStart, start, starting, startError } = useGroundRouteStart({
    ...trip,
    provider: plan.provider,
    roadConditionImpact: plan.roadConditionImpact,
    units,
  });
  return (
    <Box sx={{ px: 2, pb: 1.5 }}>
      <RouteCardActions
        onDetails={onDetails}
        onStart={canStart ? () => void start() : undefined}
        startDisabled={starting}
      />
      <RouteStartError error={startError} />
    </Box>
  );
}
