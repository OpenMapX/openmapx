import type { LngLat } from "../types/geometry";
import { normalizeLongitude } from "../utils/solar";

/** Interpolate along the shorter longitude span, keeping the route's exact endpoints. */
export function interpolateSegment(from: LngLat, to: LngLat, t: number): LngLat {
  if (t === 0) return [...from];
  if (t === 1) return [...to];
  const delta = to[0] - from[0];
  const lng =
    Math.abs(delta) > 180
      ? normalizeLongitude(from[0] + normalizeLongitude(delta) * t)
      : from[0] + delta * t;
  return [lng, from[1] + (to[1] - from[1]) * t];
}
