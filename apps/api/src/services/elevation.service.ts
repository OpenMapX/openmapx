/**
 * Elevation service: calls Valhalla /height to get elevation data for arbitrary coordinates.
 * Used as a fallback for driving routes (OSRM doesn't provide elevation).
 */

import type { ElevationApiResponse } from "@openmapx/core";
import { encodePolyline } from "@openmapx/core";
import { itemAt } from "@openmapx/core/item-at";
import { dispatchEngineRequest } from "../utils/engine-request.js";
import { valhallaEndpoint } from "../utils/valhalla-endpoint.js";

interface HeightResponse {
  range_height: [number, number][]; // [cumulative_distance_m, elevation_m]
}

/** Simplify a coordinate array using Douglas-Peucker to reduce point count. */
function simplifyCoords(coords: [number, number][], maxPoints: number): [number, number][] {
  if (coords.length <= maxPoints) return coords;
  // Uniform sampling as a fast approximation — keeps endpoints + evenly spaced interior
  const step = (coords.length - 1) / (maxPoints - 1);
  const result: [number, number][] = [];
  // The step spreads maxPoints samples over the array's own indices.
  for (let i = 0; i < maxPoints; i++) {
    result.push(itemAt(coords, Math.round(i * step), "sampled route coordinate"));
  }
  return result;
}

/** Compute resample distance based on route length to keep point count manageable. */
function computeResampleDistance(routeLengthKm: number): number {
  if (routeLengthKm < 100) return 50;
  if (routeLengthKm < 500) return 100;
  return 200;
}

export type ElevationResult = ElevationApiResponse;

export const elevationService = {
  async getElevation(
    coordinates: [number, number][],
    routeDistanceMetres?: number,
    endpoint = valhallaEndpoint("/height"),
  ): Promise<ElevationResult | null> {
    const selected = valhallaEndpoint("/height");
    if (!endpoint || endpoint.url !== selected?.url || endpoint.managed !== selected.managed)
      return null;
    try {
      // Simplify input to max 500 points before sending to Valhalla
      const simplified = simplifyCoords(coordinates, 500);

      const routeLengthKm = (routeDistanceMetres ?? 0) / 1000;
      const resampleDistance = computeResampleDistance(routeLengthKm || 50);

      // Encode as polyline6 (Valhalla's preferred precision)
      const encodedPolyline = encodePolyline(simplified, 6);

      const body = {
        encoded_polyline: encodedPolyline,
        range: true,
        resample_distance: resampleDistance,
        height_precision: 1,
        shape_format: "polyline6",
      };

      const res = await dispatchEngineRequest(
        endpoint.url,
        {
          method: "POST",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
        },
        endpoint.managed,
      );

      if (!res.ok) return null;

      const data = (await res.json()) as HeightResponse;
      if (
        valhallaEndpoint("/height")?.url !== endpoint.url ||
        !Array.isArray(data.range_height) ||
        !data.range_height.length ||
        !data.range_height.every(
          (pair) => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite),
        )
      )
        return null;

      return {
        // The engine response cannot identify the original elevation dataset.
        contributors: [],
        contributorCoverage: "partial",
        points: data.range_height.map(([distance, elevation]) => ({
          distance,
          elevation,
        })),
        interval: resampleDistance,
      };
    } catch {
      return null;
    }
  },
};
