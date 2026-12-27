"use client";

import Box from "@mui/material/Box";
import { geoJsonBBox, type Route } from "@openmapx/core";
import {
  type SavedPlaceFieldContributors,
  savedPlaceContributors,
} from "@openmapx/core/saved-place-contributors";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useRef, useState } from "react";
import { routeGeometryFeatures } from "@/components/map/layers/routeGeometryFeatures";
import { MapCredits } from "@/components/map/MapCredits";
import { useStandaloneBasemapStyle, useStandaloneMap } from "@/components/map/useStandaloneMap";
import { createGeoJsonSourceDataBridge } from "@/integration-api/map/layerStyleUtils";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { renderedMapAttributionTracker } from "@/integration-api/overlay/renderedMapAttributionTracker";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { baseMapVectorCredits } from "@/lib/map";
import { ROUTE_COLORS, ROUTE_WIDTHS } from "@/lib/routeStyle";
import { useSharedMapSync } from "./useSharedMapSync";

const POINTS_SOURCE = "shared-points-source";
const POINTS_LAYER = "shared-points-layer";
const ROUTE_SOURCE = "shared-route-source";
const ROUTE_CASING = "shared-route-casing";
const ROUTE_LINE = "shared-route-line";
// Matches SavedPlacesLayer's saved-pin red.
const POINT_COLOR = "#C62828";

export interface SharedMapPoint {
  lat: number;
  lng: number;
  color?: string;
  fieldContributors?: SavedPlaceFieldContributors;
}

type SharedMapRoute = Pick<
  Route,
  "geometry" | "geometryContributors" | "contributors" | "fieldContributors"
>;

interface Props {
  points: SharedMapPoint[];
  route?: SharedMapRoute | null;
  /**
   * Where the traveller is going, who is the only point then. The map frames both
   * again only when the traveller leaves it, and not once the viewer has moved it.
   */
  destination?: Pick<SharedMapPoint, "lat" | "lng">;
}

function pointsData(points: SharedMapPoint[]): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: points.map((p) =>
      withFeatureContributors(
        {
          type: "Feature",
          properties: { color: p.color ?? POINT_COLOR },
          geometry: { type: "Point", coordinates: [p.lng, p.lat] },
        },
        savedPlaceContributors(p.fieldContributors, ["lat", "lng"]),
      ),
    ),
  };
}

function routeData(route: SharedMapRoute | null | undefined): GeoJSON.FeatureCollection {
  return { type: "FeatureCollection", features: route ? routeGeometryFeatures(route, {}) : [] };
}

function addLayers(map: maplibregl.Map): void {
  if (map.getSource(POINTS_SOURCE)) return;
  map.addSource(ROUTE_SOURCE, { type: "geojson", data: routeData(null) });
  map.addSource(POINTS_SOURCE, { type: "geojson", data: pointsData([]) });
  map.addLayer({
    id: ROUTE_CASING,
    type: "line",
    source: ROUTE_SOURCE,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ROUTE_COLORS.casing, "line-width": ROUTE_WIDTHS.planning.casing },
  });
  map.addLayer({
    id: ROUTE_LINE,
    type: "line",
    source: ROUTE_SOURCE,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: { "line-color": ROUTE_COLORS.active, "line-width": ROUTE_WIDTHS.planning.line },
  });
  map.addLayer({
    id: POINTS_LAYER,
    type: "circle",
    source: POINTS_SOURCE,
    paint: {
      "circle-radius": 7,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 2,
      "circle-stroke-color": "#ffffff",
    },
  });
}

function fitToContent(
  map: maplibregl.Map,
  points: SharedMapPoint[],
  geometry: [number, number][] | null,
): void {
  const bbox = geoJsonBBox({
    type: "MultiPoint",
    coordinates: [...points.map((p) => [p.lng, p.lat]), ...(geometry ?? [])],
  });
  if (!bbox) return;
  const [west, south, east, north] = bbox;
  map.fitBounds(
    [
      [west, south],
      [east, north],
    ],
    { padding: 60, duration: 0, maxZoom: 15 },
  );
}

/** Read-only mini map for the public share page: markers plus an optional polyline. */
export function SharedMapView({ points, route, destination }: Props) {
  const [renderedAttributions, setRenderedAttributions] = useState<Attribution[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [bridge] = useState(createGeoJsonSourceDataBridge);
  // Keep framing inputs current while asynchronous map construction runs.
  const pointsRef = useRef<SharedMapPoint[]>(points);
  pointsRef.current = points;
  const geometryRef = useRef(route?.geometry ?? null);
  geometryRef.current = route?.geometry ?? null;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const pinRef = useRef<maplibregl.Marker | null>(null);
  const movedByViewer = useRef(false);
  const env = useEnv();
  const loadStyle = useStandaloneBasemapStyle();

  /** Shows everything at first and after a change. The pin moves with the traveller, whose points it comes with. */
  const frame = useCallback(
    (map: maplibregl.Map, points: SharedMapPoint[], geometry: [number, number][] | null) => {
      const { current: end } = destinationRef;
      if (end && pinRef.current) {
        pinRef.current.setLngLat([end.lng, end.lat]);
        const [traveller] = points;
        const inView = traveller && map.getBounds().contains([traveller.lng, traveller.lat]);
        if (inView || movedByViewer.current) return;
      }
      fitToContent(map, end ? [...points, end] : points, geometry);
    },
    [],
  );

  const mapRef = useStandaloneMap(
    containerRef,
    () => ({
      loadStyle,
      options: {
        center: [0, 20],
        zoom: 2,
        // The map's worker does not take over the page's policy, and would name the link.
        transformRequest: (url) => ({ url, referrerPolicy: "strict-origin" }),
      },
      setup: (map, { Marker }) => {
        pinRef.current = null;
        frame(map, pointsRef.current, geometryRef.current);
        const { current: end } = destinationRef;
        pinRef.current = end
          ? new Marker({ color: POINT_COLOR }).setLngLat([end.lng, end.lat]).addTo(map)
          : null;
        movedByViewer.current = false;
        map.on("movestart", ({ originalEvent }) => {
          if (originalEvent) movedByViewer.current = true;
        });
        const unsubscribeStyle = subscribeStyleLoaded(map, () => {
          addLayers(map);
          bridge.apply(map);
        });
        const unsubscribeRendered = renderedMapAttributionTracker(map).subscribe(
          "shared-map-content",
          {
            kind: "geometry",
            layerIds: [POINTS_LAYER, ROUTE_CASING, ROUTE_LINE],
            publish: (entries) => {
              const captured = entries.flatMap((entry) => (entry.detail ? [entry.detail] : []));
              setRenderedAttributions((previous) =>
                JSON.stringify(previous) === JSON.stringify(captured) ? previous : captured,
              );
            },
          },
        );
        return () => {
          unsubscribeRendered();
          unsubscribeStyle();
        };
      },
    }),
    [bridge, frame, loadStyle],
  );

  const geometry = route?.geometry ?? null;
  useSharedMapSync({
    mapRef,
    bridge,
    points,
    route,
    geometry,
    routeSourceId: ROUTE_SOURCE,
    pointsSourceId: POINTS_SOURCE,
    buildRouteData: routeData,
    buildPointsData: pointsData,
    fitToContent: frame,
  });

  return (
    <Box sx={{ position: "relative", width: "100%", height: "100%" }}>
      <Box ref={containerRef} sx={{ position: "absolute", inset: 0 }} />
      <MapCredits
        attributions={snapshotContributors(baseMapVectorCredits(env), renderedAttributions)}
      />
    </Box>
  );
}
