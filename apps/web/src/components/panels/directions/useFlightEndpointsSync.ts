"use client";

import { type FlightEndpoint, useFlightStore } from "@openmapx/core";
import { useEffect } from "react";

/** Publishes resolved flight endpoints to the map arc layer and clears them on unmount. */
export function useFlightEndpointsSync(
  fromAirport: FlightEndpoint | null,
  toAirport: FlightEndpoint | null,
) {
  const setFlightEndpoints = useFlightStore((s) => s.setEndpoints);
  const clearFlightEndpoints = useFlightStore((s) => s.clear);

  useEffect(() => {
    setFlightEndpoints(fromAirport, toAirport);
  }, [fromAirport, toAirport, setFlightEndpoints]);

  useEffect(() => () => clearFlightEndpoints(), [clearFlightEndpoints]);
}
