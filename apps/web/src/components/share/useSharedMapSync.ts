"use client";

import type * as maplibregl from "maplibre-gl";
import { type RefObject, useEffect } from "react";
import type { GeoJsonSourceDataBridge } from "@/integration-api/map/layerStyleUtils";

interface SharedMapSyncOptions<TPoint, TRoute> {
  mapRef: RefObject<maplibregl.Map | null>;
  bridge: GeoJsonSourceDataBridge;
  points: TPoint[];
  route: TRoute | null | undefined;
  geometry: [number, number][] | null;
  routeSourceId: string;
  pointsSourceId: string;
  buildRouteData: (route: TRoute | null | undefined) => GeoJSON.FeatureCollection;
  buildPointsData: (points: TPoint[]) => GeoJSON.FeatureCollection;
  fitToContent: (
    map: maplibregl.Map,
    points: TPoint[],
    geometry: [number, number][] | null,
  ) => void;
}

/**
 * Keeps the standalone shared map's GeoJSON sources and camera bounds synced
 * with incoming points and route geometry.
 */
export function useSharedMapSync<TPoint, TRoute>({
  mapRef,
  bridge,
  points,
  route,
  geometry,
  routeSourceId,
  pointsSourceId,
  buildRouteData,
  buildPointsData,
  fitToContent,
}: SharedMapSyncOptions<TPoint, TRoute>): void {
  // Re-publish captured data whenever its geometry or receipts change.
  useEffect(() => {
    const map = mapRef.current;
    bridge.publish([
      { sourceId: routeSourceId, data: buildRouteData(route) },
      { sourceId: pointsSourceId, data: buildPointsData(points) },
    ]);
    if (!map) return;
    bridge.apply(map);
  }, [
    bridge,
    buildPointsData,
    buildRouteData,
    mapRef,
    points,
    pointsSourceId,
    route,
    routeSourceId,
  ]);

  // Route receipt refreshes do not re-frame unchanged point/geometry inputs.
  useEffect(() => {
    const map = mapRef.current;
    if (map) fitToContent(map, points, geometry);
  }, [fitToContent, geometry, mapRef, points]);
}
