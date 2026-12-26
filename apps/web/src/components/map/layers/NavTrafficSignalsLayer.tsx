"use client";

import {
  cumulativeDistances,
  type LngLat,
  positionAt,
  signalCoordKey,
  useNavigationStore,
} from "@openmapx/core";
import { useMemo } from "react";
import type { MapLayerGroup, SlottedLayer } from "@/integration-api/map/mapLayerGroup";
import { useNavigationSceneStore } from "@/integration-api/map/navigationScene";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { loadTrafficLightImage, TRAFFIC_LIGHT_IMAGE_ID } from "@/lib/trafficLightMarker";

const SOURCE = "nav-traffic-signals-source";
export const NAV_TRAFFIC_SIGNALS_LAYER_ID = "nav-traffic-signals";

const NO_SIGNALS: LngLat[] = [];

/** The traffic signals on the route of the live ground trip. */
function useRouteSignals(): LngLat[] {
  const live = useNavigationStore((s) => s.status === "navigating" || s.status === "rerouting");
  const route = useNavigationStore((s) => s.route);
  const along = useNavigationStore((s) => s.signalsAlong);
  return useMemo(() => {
    if (!live || !route || !along?.length) return NO_SIGNALS;
    const cumulative = cumulativeDistances(route.geometry);
    return along.map((meters) => positionAt(route.geometry, cumulative, meters).point);
  }, [live, route, along]);
}

export function NavTrafficSignalsLayer() {
  const signals = useRouteSignals();
  const drawn = useNavigationSceneStore((s) => s.drawnSignals);

  const data = useMemo(
    () => ({
      type: "FeatureCollection" as const,
      features: signals
        .filter((coord) => !drawn.has(signalCoordKey(coord)))
        .map((coord) => ({
          type: "Feature" as const,
          properties: {},
          geometry: { type: "Point" as const, coordinates: coord },
        })),
    }),
    [signals, drawn],
  );

  const group = useMemo<MapLayerGroup>(
    () => ({
      // Registering the icon is asynchronous, so it cannot be part of the
      // descriptor's data — a style change drops it along with everything else
      // and it lands a tick later, briefly rendering nothing.
      images: { [TRAFFIC_LIGHT_IMAGE_ID]: loadTrafficLightImage },
      sources: { [SOURCE]: { type: "geojson", data } },
      layers: [
        {
          id: NAV_TRAFFIC_SIGNALS_LAYER_ID,
          type: "symbol",
          source: SOURCE,
          layout: {
            "icon-image": TRAFFIC_LIGHT_IMAGE_ID,
            "icon-size": 0.8,
            "icon-allow-overlap": true,
            "icon-anchor": "center",
          },
          slot: "nav-top",
          order: 0,
        },
      ] satisfies SlottedLayer[],
    }),
    [data],
  );
  useMapLayerGroup(group);

  return null;
}
