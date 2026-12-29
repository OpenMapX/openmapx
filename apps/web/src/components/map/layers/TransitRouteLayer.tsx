"use client";

import {
  type LngLat,
  routeColor,
  usePlaceStore,
  useRouteStops,
  useTransitRoute,
} from "@openmapx/core";
import {
  contributorsForField,
  contributorsForRecords,
  serializeContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { useEffect, useMemo, useRef } from "react";
import { useMap } from "@/integration-api/map/MapContext";
import type { MapLayerGroup } from "@/integration-api/map/mapLayerGroup";
import { useMapLayerGroup } from "@/integration-api/map/useMapLayerGroup";
import { useRenderedMapAttributions } from "@/integration-api/overlay/useRenderedMapAttributions";
import { PRIMARY_BLUE_HEX } from "@/integration-api/runtime/theme";
import { positionBounds } from "@/lib/positionBounds";
import { lineOnMap } from "@/lib/routeOnMap";

const SOURCE_ID = "transit-route-detail-source";
const LINE_LAYER_ID = "transit-route-detail-line";
const STOPS_SOURCE_ID = "transit-route-detail-stops-source";
const STOPS_LAYER_ID = "transit-route-detail-stops";
const CURRENT_STOP_LAYER_ID = "transit-route-detail-current-stop";

type TransitRoute = ReturnType<typeof useTransitRoute>["data"];
type RouteStop = NonNullable<ReturnType<typeof useRouteStops>["data"]>[number];
/** A route stop the source could place; only these are drawn. */
type PlacedRouteStop = RouteStop & { lat: number; lng: number };

function isPlaced(stop: RouteStop): stop is PlacedRouteStop {
  return stop.lat !== undefined && stop.lng !== undefined;
}

// Use route geometry from the API (road-snapped) when available,
// otherwise fall back to connecting stop coordinates with straight lines.
function routeLineGeometry(
  route: TransitRoute,
  stops: readonly PlacedRouteStop[],
): GeoJSON.LineString | GeoJSON.MultiLineString {
  const geometry = route?.geometry;
  if (!geometry) {
    return { type: "LineString", coordinates: lineOnMap(stops.map((s) => [s.lng, s.lat])) };
  }
  if (geometry.type === "LineString") {
    return { type: "LineString", coordinates: lineOnMap(geometry.coordinates as LngLat[]) };
  }
  // Separate parts can meet at the date line. Fit them in the same world copy.
  let previous: LngLat | undefined;
  const coordinates = (geometry.coordinates as LngLat[][]).map((part) => {
    const local = lineOnMap(part, previous);
    previous = local.at(-1) ?? previous;
    return local;
  });
  return { type: "MultiLineString", coordinates };
}

function transitRouteGroup(
  route: TransitRoute,
  stops: readonly PlacedRouteStop[],
  selectedPlaceId: string | undefined,
  geometry: GeoJSON.LineString | GeoJSON.MultiLineString,
): MapLayerGroup {
  const lineColor = routeColor(route, PRIMARY_BLUE_HEX);
  return {
    sources: {
      [SOURCE_ID]: {
        type: "geojson",
        data: {
          type: "Feature",
          properties: {
            _mapAttributions: serializeContributors(
              route?.geometry
                ? snapshotContributors(
                    contributorsForField(route, "geometry"),
                    contributorsForField(route, route.color ? "color" : "mode"),
                  )
                : snapshotContributors(
                    route ? contributorsForField(route, route.color ? "color" : "mode") : [],
                    contributorsForRecords(stops),
                  ),
            ),
          },
          geometry,
        },
      },
      [STOPS_SOURCE_ID]: {
        type: "geojson",
        data: {
          type: "FeatureCollection",
          features: stops.map((s) => ({
            type: "Feature" as const,
            properties: {
              _mapAttributions: serializeContributors(s.contributors ?? []),
              id: s.id,
              name: s.name,
              isCurrent: s.id === selectedPlaceId,
            },
            geometry: { type: "Point" as const, coordinates: [s.lng, s.lat] },
          })),
        },
      },
    },
    layers: [
      {
        id: LINE_LAYER_ID,
        type: "line",
        source: SOURCE_ID,
        slot: "overlay-lines",
        order: 16,
        paint: {
          "line-color": lineColor,
          "line-width": 4,
          "line-opacity": 0.8,
        },
        layout: { "line-cap": "round", "line-join": "round" },
      },
      {
        id: STOPS_LAYER_ID,
        type: "circle",
        source: STOPS_SOURCE_ID,
        slot: "overlay-points",
        order: 18,
        filter: ["!=", ["get", "isCurrent"], true],
        paint: {
          "circle-radius": 5,
          "circle-color": "#fff",
          "circle-stroke-width": 2.5,
          "circle-stroke-color": lineColor,
        },
      },
      {
        id: CURRENT_STOP_LAYER_ID,
        type: "circle",
        source: STOPS_SOURCE_ID,
        slot: "overlay-points",
        order: 19,
        filter: ["==", ["get", "isCurrent"], true],
        paint: {
          "circle-radius": 8,
          "circle-color": lineColor,
          "circle-stroke-width": 3,
          "circle-stroke-color": "#fff",
        },
      },
    ],
  };
}

export function TransitRouteLayer() {
  const { mapReady, fitBounds } = useMap();
  const selectedPlaceId = usePlaceStore((s) => s.selectedPlace?.id);
  const activeRouteId = usePlaceStore((s) => s.activeRouteId);
  const activeRouteHintStopId = usePlaceStore((s) => s.activeRouteHintStopId);
  const { data: route } = useTransitRoute(activeRouteId);
  const { data: stops } = useRouteStops(activeRouteId, activeRouteHintStopId);
  const shownStops = useMemo(() => {
    const placed = activeRouteId ? (stops?.filter(isPlaced) ?? []) : [];
    return placed.length ? placed : null;
  }, [activeRouteId, stops]);

  const geometry = useMemo(
    () => (shownStops ? routeLineGeometry(route, shownStops) : null),
    [route, shownStops],
  );

  useRenderedMapAttributions(
    "transit-route-detail",
    [LINE_LAYER_ID, STOPS_LAYER_ID, CURRENT_STOP_LAYER_ID],
    Boolean(activeRouteId),
  );
  useMapLayerGroup(
    useMemo(
      () =>
        shownStops && geometry
          ? transitRouteGroup(route, shownStops, selectedPlaceId, geometry)
          : null,
      [route, shownStops, selectedPlaceId, geometry],
    ),
  );

  const hasShape = Boolean(route?.geometry);
  const lastFit = useRef<{
    routeId: string;
    placeId: string | undefined;
    hasShape: boolean;
  } | null>(null);
  useEffect(() => {
    if (!mapReady || !activeRouteId) {
      lastFit.current = null;
      return;
    }
    if (!geometry) return;
    // Refetches may pick a different departure's stops. Keep the user's view
    // unless the first route shape has arrived to replace the stop sequence.
    const previous = lastFit.current;
    if (
      previous?.routeId === activeRouteId &&
      previous.placeId === selectedPlaceId &&
      (previous.hasShape || !hasShape)
    )
      return;
    const lineCoords =
      geometry.type === "MultiLineString" ? geometry.coordinates.flat() : geometry.coordinates;
    if (lineCoords.length < 2) return;
    const bounds = positionBounds(lineCoords);
    if (!bounds) return;
    lastFit.current = { routeId: activeRouteId, placeId: selectedPlaceId, hasShape };
    fitBounds(
      [
        [bounds.west, bounds.south],
        [bounds.east, bounds.north],
      ],
      60,
    );
  }, [mapReady, activeRouteId, geometry, selectedPlaceId, hasShape, fitBounds]);

  return null;
}
