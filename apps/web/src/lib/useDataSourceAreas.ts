import type {
  BoundingBox,
  DataSourceGeoJsonGeometry,
  DataSourceMapContextSelection,
  DataSourceResult,
} from "@openmapx/core";
import { useDataSourceMapContext, useDataSourceStore } from "@openmapx/core";
import {
  readCapturedContributors,
  withFeatureContributors,
} from "@openmapx/mobility-core/contributors";
import { useMemo } from "react";

function buildMapContextSelection(results: DataSourceResult[]): DataSourceMapContextSelection {
  const systemIds = new Set<string>();
  const vehicleTypeIds = new Set<string>();
  const providerIds = new Set<string>();
  const providerGroupIds = new Set<string>();
  const formFactors = new Set<string>();

  for (const result of results) {
    for (const systemId of result.mapContext?.systemIds ?? []) {
      systemIds.add(systemId);
    }
    for (const vehicleTypeId of result.mapContext?.vehicleTypeIds ?? []) {
      vehicleTypeIds.add(vehicleTypeId);
    }
    for (const providerId of result.mapContext?.providerIds ?? []) providerIds.add(providerId);
    for (const groupId of result.mapContext?.providerGroupIds ?? []) {
      providerGroupIds.add(groupId);
    }
    for (const formFactor of result.mapContext?.formFactors ?? []) formFactors.add(formFactor);
  }

  return {
    systemIds: [...systemIds].sort(),
    vehicleTypeIds: [...vehicleTypeIds].sort(),
    providerIds: [...providerIds].sort(),
    providerGroupIds: [...providerGroupIds].sort(),
    formFactors: [...formFactors].sort(),
  };
}

/** The API clips rings to the requested box. An edge on that box closes the
 * polygon for transport, but is neither a rental boundary nor a click target.
 * Keep complete zones as polygons and draw only real outlines of cut zones.
 * A rule with no remaining edges belongs in the panel alone. */
function drawableGeometry(
  geometry: DataSourceGeoJsonGeometry,
  box: BoundingBox,
): GeoJSON.Geometry | null {
  const polygons = geometry.type === "Polygon" ? [geometry.coordinates] : geometry.coordinates;
  const lines: number[][][] = [];
  let clipped = false;
  // Server normalization of longitudes can introduce floating-point noise.
  const onEdge = (a: number | undefined, b: number | undefined, edge: number) =>
    a !== undefined && b !== undefined && Math.abs(a - edge) < 1e-9 && Math.abs(b - edge) < 1e-9;
  for (const polygon of polygons) {
    for (const ring of polygon) {
      let line: number[][] | undefined;
      let previous: number[] | undefined;
      for (const point of ring) {
        if (previous) {
          if (
            onEdge(previous[0], point[0], box.west) ||
            onEdge(previous[0], point[0], box.east) ||
            onEdge(previous[1], point[1], box.south) ||
            onEdge(previous[1], point[1], box.north)
          ) {
            clipped = true;
            line = undefined;
          } else {
            if (!line) {
              line = [previous];
              lines.push(line);
            }
            line.push(point);
          }
        }
        previous = point;
      }
    }
  }
  if (!clipped) return geometry;
  return lines.length ? { type: "MultiLineString", coordinates: lines } : null;
}

/** The map and results panel observe the same query for the filtered fleet. */
export function useDataSourceAreas(
  source: string | null,
  results: DataSourceResult[],
  serverFilters: Record<string, unknown>,
) {
  const box = useDataSourceStore((s) => s.viewportBbox);
  const selection = useMemo(() => buildMapContextSelection(results), [results]);
  // An empty selection means "all providers" upstream. Never broaden a
  // pending search, an empty filter or an operator with no matching system.
  const enabled =
    source !== null &&
    !!box &&
    Boolean(
      selection.systemIds?.length ||
        selection.providerIds?.length ||
        selection.providerGroupIds?.length,
    );
  const query = useDataSourceMapContext(
    enabled ? source : null,
    enabled ? box : null,
    serverFilters,
    selection,
  );
  const areas = useMemo(() => {
    if (!enabled || !box || !query.data) return [];
    // Only search results have a retained station detail. Panning fetches
    // new zones before the user requests new station results.
    const resultIds = new Set(results.map((result) => result.id));
    return query.data.geojson.features
      .filter(
        ({ properties }) =>
          properties?.contextKind !== "station_area" ||
          (typeof properties.stationId === "string" && resultIds.has(properties.stationId)),
      )
      .map((feature, index) => {
        const properties = feature.properties ?? {};
        const id = typeof properties.contextId === "string" ? properties.contextId : String(index);
        const contributors =
          feature.contributors ?? readCapturedContributors(properties._mapAttributions) ?? [];
        const geometry = drawableGeometry(feature.geometry, box);
        return {
          id,
          properties,
          contributors,
          geometry: feature.geometry,
          feature: geometry
            ? withFeatureContributors(
                { ...feature, properties: { ...properties, contextId: id }, geometry },
                contributors,
              )
            : null,
        };
      });
  }, [enabled, box, query.data, results]);
  return { areas, isFetching: query.isFetching, isError: query.isError, refetch: query.refetch };
}
export type RentalArea = ReturnType<typeof useDataSourceAreas>["areas"][number];
