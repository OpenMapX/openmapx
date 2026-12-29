"use client";

import Box from "@mui/material/Box";
import { geoJsonBBox, type LngLat, type Route } from "@openmapx/core";
import {
  type SavedPlaceFieldContributors,
  savedPlaceContributors,
} from "@openmapx/core/saved-place-contributors";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  readCapturedContributors,
  serializeContributors,
  snapshotContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import type * as maplibregl from "maplibre-gl";
import { useCallback, useRef, useState } from "react";
import { routeGeometryFeatures } from "@/components/map/layers/routeGeometryFeatures";
import { MapCredits } from "@/components/map/MapCredits";
import { useStandaloneBasemapStyle, useStandaloneMap } from "@/components/map/useStandaloneMap";
import { labelPaint, useDarkMap } from "@/integration-api/map/labelPaint";
import { createGeoJsonSourceDataBridge } from "@/integration-api/map/layerStyleUtils";
import { getMapClickOwner } from "@/integration-api/map/mapClickOwnership";
import { subscribeStyleLoaded } from "@/integration-api/map/styleLoadedSync";
import { renderedMapAttributionTracker } from "@/integration-api/overlay/renderedMapAttributionTracker";
import { useEnv } from "@/integration-api/runtime/EnvProvider";
import { measureCameraViewport } from "@/lib/cameraPadding";
import { baseMapVectorCredits } from "@/lib/map";
import { placeListBounds } from "@/lib/placeListBounds";
import { lineOnMap, routeOnMap } from "@/lib/routeOnMap";
import { ROUTE_COLORS, ROUTE_WIDTHS } from "@/lib/routeStyle";
import { useSharedMapSync } from "./useSharedMapSync";

const POINTS_SOURCE = "shared-points-source";
const POINTS_LAYER = "shared-points-layer";
const POINT_NAMES_LAYER = "shared-point-names-layer";
const POINT_SPACE = "shared-point-space";
const ROUTE_SOURCE = "shared-route-source";
const ROUTE_CASING = "shared-route-casing";
const ROUTE_LINE = "shared-route-line";
// Matches SavedPlacesLayer's saved-pin red.
const POINT_COLOR = "#C62828";
/** How far from a point's centre a tap still means it: a finger is wider than the dot. */
const TAP_RADIUS = 18;

export interface SharedMapPoint {
  lat: number;
  lng: number;
  color?: string;
  /** Shown beside the point where there is room. */
  name?: string;
  fieldContributors?: SavedPlaceFieldContributors;
}

type SharedMapRoute = Pick<
  Route,
  "geometry" | "geometryContributors" | "contributors" | "fieldContributors"
>;

/** A chosen point. One chosen in the list moves the map; one tapped on the map leaves it alone. */
export interface SharedPointSelection {
  index: number;
  from: "map" | "list";
}

interface Props {
  points: readonly SharedMapPoint[];
  route?: SharedMapRoute | null;
  /**
   * Where the traveller is going, who is the only point then. The map frames both
   * again when either leaves the view, until the viewer moves the map.
   */
  destination?: Pick<SharedMapPoint, "lat" | "lng">;
  selection?: SharedPointSelection | null;
  /** Called with the index of a tapped point. */
  onSelectPoint?: (index: number) => void;
}

function pointsData(
  points: readonly SharedMapPoint[],
  selectedIndex?: number,
): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: points.map((p, index) =>
      withFeatureContributors(
        {
          type: "Feature",
          properties: {
            index,
            color: p.color ?? POINT_COLOR,
            name: p.name ?? "",
            selected: index === selectedIndex,
            _mapLabelAttributions: serializeContributors(
              savedPlaceContributors(p.fieldContributors, ["lat", "lng", "name"]),
            ),
          },
          geometry: { type: "Point", coordinates: [p.lng, p.lat] },
        },
        savedPlaceContributors(p.fieldContributors, ["lat", "lng"]),
      ),
    ),
  };
}

function routeData(route: SharedMapRoute | null | undefined): GeoJSON.FeatureCollection {
  return {
    type: "FeatureCollection",
    features: route ? routeGeometryFeatures(routeOnMap(route), {}) : [],
  };
}

function addLayers(map: maplibregl.Map, dark: boolean): void {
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
    layout: { "circle-sort-key": ["case", ["get", "selected"], 1, 0] },
    paint: {
      "circle-radius": ["case", ["get", "selected"], 10, 7],
      "circle-color": ["get", "color"],
      "circle-stroke-width": 2,
      "circle-stroke-color": "#ffffff",
    },
  });
  map.addLayer({
    id: POINT_NAMES_LAYER,
    type: "symbol",
    source: POINTS_SOURCE,
    layout: {
      "text-field": ["get", "name"],
      "text-font": ["Noto Sans Regular"],
      "text-size": 12,
      "text-max-width": 8,
      "text-variable-anchor": ["top", "bottom", "left", "right"],
      "text-radial-offset": 1.3,
      // Where names compete for room, the chosen point's wins.
      "symbol-sort-key": ["case", ["get", "selected"], 0, 1],
    },
    paint: labelPaint(dark, "result"),
  });
  // Names keep clear of symbols but not of circles, so an empty symbol of its size holds the
  // space of every point. Symbols are placed from the top layer down, hence the last layer.
  if (!map.hasImage(POINT_SPACE)) {
    map.addImage(POINT_SPACE, { width: 18, height: 18, data: new Uint8Array(18 * 18 * 4) });
  }
  map.addLayer({
    id: POINT_SPACE,
    type: "symbol",
    source: POINTS_SOURCE,
    layout: { "icon-image": POINT_SPACE, "icon-allow-overlap": true, "icon-padding": 0 },
  });
}

/** Longitude in the copy of the map nearest the reference point. */
function longitudeNear(lng: number, reference: number): number {
  return lng + 360 * Math.round((reference - lng) / 360);
}

function fitToContent(
  map: maplibregl.Map,
  points: readonly SharedMapPoint[],
  geometry: [number, number][] | null,
): void {
  const line = geometry && lineOnMap(geometry);
  const bbox = line?.length
    ? geoJsonBBox({
        type: "MultiPoint",
        coordinates: [
          ...lineOnMap(
            points.map<LngLat>(({ lng, lat }) => [lng, lat]),
            line[0],
          ),
          ...line,
        ],
      })
    : placeListBounds(points);
  if (!bbox) return;
  const [west, south, east, north] = bbox;
  const { width, height } = measureCameraViewport(map);
  map.fitBounds(
    [
      [west, south],
      [east, north],
    ],
    { padding: Math.min(60, width / 4, height / 4), duration: 0, maxZoom: 15 },
  );
}

function flyToPoint(map: maplibregl.Map, { lng, lat }: SharedMapPoint): void {
  map.flyTo({ center: [lng, lat], zoom: Math.max(map.getZoom(), 15) });
}

/** The index of the point whose dot or name is under a tap, or else of the nearest one in reach. */
function pointAt(
  map: maplibregl.Map,
  points: readonly SharedMapPoint[],
  { point: tap, lngLat }: maplibregl.MapMouseEvent,
): number | undefined {
  if (!map.getLayer(POINTS_LAYER)) return undefined;
  const layers = [POINTS_LAYER, POINT_NAMES_LAYER];
  const hit = map.queryRenderedFeatures(tap, { layers })[0]?.properties.index;
  if (typeof hit === "number") return hit;
  // project() needs the copy of the marker beside the tap.
  const reference = lngLat?.lng ?? map.getCenter().lng;
  let nearest: number | undefined;
  let reach = TAP_RADIUS;
  points.forEach(({ lng, lat }, index) => {
    const { x, y } = map.project([longitudeNear(lng, reference), lat]);
    const distance = Math.hypot(x - tap.x, y - tap.y);
    if (distance <= reach) {
      nearest = index;
      reach = distance;
    }
  });
  return nearest;
}

/** Read-only map for the public share page: named points plus an optional polyline. */
export function SharedMapView({ points, route, destination, selection, onSelectPoint }: Props) {
  const [renderedAttributions, setRenderedAttributions] = useState<Attribution[]>([]);
  const containerRef = useRef<HTMLDivElement>(null);
  const [bridge] = useState(createGeoJsonSourceDataBridge);
  // Keep framing inputs current while asynchronous map construction runs.
  const pointsRef = useRef(points);
  pointsRef.current = points;
  const geometryRef = useRef(route?.geometry ?? null);
  geometryRef.current = route?.geometry ?? null;
  const destinationRef = useRef(destination);
  destinationRef.current = destination;
  const pinRef = useRef<maplibregl.Marker | null>(null);
  const movedByViewer = useRef(false);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const onSelectPointRef = useRef(onSelectPoint);
  onSelectPointRef.current = onSelectPoint;
  const env = useEnv();
  const dark = useDarkMap();
  const loadStyle = useStandaloneBasemapStyle();

  /** Shows everything at first and after a change. The pin moves with the traveller, whose points it comes with. */
  const frame = useCallback(
    (
      map: maplibregl.Map,
      points: readonly SharedMapPoint[],
      geometry: [number, number][] | null,
    ) => {
      const { current: end } = destinationRef;
      if (!end) return fitToContent(map, points, geometry);
      const [traveller] = points;
      if (pinRef.current) {
        pinRef.current.setLngLat([end.lng, end.lat]);
        if (movedByViewer.current) return;
        const bounds = map.getBounds();
        const center = map.getCenter().lng;
        const visible = ({ lng, lat }: SharedMapPoint) =>
          bounds.contains([longitudeNear(lng, center), lat]);
        if (traveller && visible(traveller) && visible(end)) return;
      }
      // The destination may be just across the date line from the traveller.
      const target = traveller ? { ...end, lng: longitudeNear(end.lng, traveller.lng) } : end;
      fitToContent(map, [...points, target], geometry);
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
        // Chosen in the list while the map was still loading.
        const chosen = selectionRef.current;
        const chosenPoint = chosen?.from === "list" ? pointsRef.current[chosen.index] : undefined;
        if (chosenPoint) flyToPoint(map, chosenPoint);
        const unsubscribeStyle = subscribeStyleLoaded(map, () => {
          addLayers(map, dark);
          bridge.apply(map);
        });
        const tappedPoint = (event: maplibregl.MapMouseEvent) =>
          onSelectPointRef.current && pointAt(map, pointsRef.current, event);
        const handleClick = (event: maplibregl.MapMouseEvent) => {
          if (getMapClickOwner(event)) return;
          const index = tappedPoint(event);
          if (index !== undefined) onSelectPointRef.current?.(index);
        };
        const handleMove = (event: maplibregl.MapMouseEvent) => {
          map.getCanvas().style.cursor = tappedPoint(event) === undefined ? "" : "pointer";
        };
        map.on("click", handleClick);
        map.on("mousemove", handleMove);
        const unsubscribeRendered = renderedMapAttributionTracker(map).subscribe(
          "shared-map-content",
          {
            kind: "geometry",
            layerIds: [POINTS_LAYER, POINT_NAMES_LAYER, ROUTE_CASING, ROUTE_LINE],
            // A name on the map credits its own source as well.
            resolveFeatureContributors: (feature) =>
              feature.layer.id === POINT_NAMES_LAYER
                ? readCapturedContributors(feature.properties?._mapLabelAttributions)
                : undefined,
            publish: (entries) => {
              const captured = entries.flatMap((entry) => (entry.detail ? [entry.detail] : []));
              setRenderedAttributions((previous) =>
                JSON.stringify(previous) === JSON.stringify(captured) ? previous : captured,
              );
            },
          },
        );
        return () => {
          map.off("click", handleClick);
          map.off("mousemove", handleMove);
          unsubscribeRendered();
          unsubscribeStyle();
        };
      },
    }),
    [bridge, dark, frame, loadStyle],
  );

  const geometry = route?.geometry ?? null;
  const selectedIndex = selection?.index;
  const buildPointsData = useCallback(
    (current: readonly SharedMapPoint[]) => pointsData(current, selectedIndex),
    [selectedIndex],
  );
  useSharedMapSync({
    mapRef,
    bridge,
    points,
    route,
    geometry,
    routeSourceId: ROUTE_SOURCE,
    pointsSourceId: POINTS_SOURCE,
    buildRouteData: routeData,
    buildPointsData,
    fitToContent: frame,
    selection,
    flyToPoint,
  });

  return (
    <Box sx={{ position: "relative", width: "100%", height: "100%" }}>
      <Box ref={containerRef} sx={{ position: "absolute", inset: 0 }} />
      <MapCredits
        shareWithContent
        attributions={snapshotContributors(baseMapVectorCredits(env), renderedAttributions)}
      />
    </Box>
  );
}
