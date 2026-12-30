import { haversineDistance, type LngLat, type Route } from "@openmapx/core";

/** A route or an individual leg. Geometry alone suffices for spatial checks. */
export type Path = Pick<Route, "geometry"> & Partial<Pick<Route, "duration" | "steps" | "legs">>;

type Section = { geometry: readonly LngLat[]; duration: number; steps?: Route["steps"] };
const same = (a: LngLat | undefined, b: LngLat | undefined) =>
  a !== undefined && b !== undefined && a[0] === b[0] && a[1] === b[1];

/**
 * Use the engine's own time boundaries only when they cover this geometry in
 * order. A turn can share a vertex with the preceding step, or a provider can
 * repeat that vertex. Never search ahead for a coordinate on a looping road.
 */
function assignSections(
  geometry: readonly LngLat[],
  sections: readonly Section[],
  elapsed: Float64Array,
): boolean {
  let index = 0;
  let seconds = 0;
  for (const section of sections) {
    const points = section.geometry;
    if (!points.length || !Number.isFinite(section.duration) || section.duration < 0) return false;
    if (index) {
      if (!same(geometry[index - 1], points[0])) return false;
      if (!same(geometry[index], points[0])) index--;
    }
    const start = index;
    for (const point of points) {
      if (!same(geometry[index++], point)) return false;
    }
    const offsets = elapsed.subarray(start, index);
    fillOffsets(
      points,
      section.duration,
      offsets,
      section.steps?.map((step) => ({ geometry: step.coordinates, duration: step.duration })),
    );
    for (let i = 0; i < offsets.length; i++) offsets[i] = seconds + (offsets[i] ?? 0);
    seconds += section.duration;
  }
  return index === geometry.length && seconds > 0;
}

/** Distribute only the time inside each maneuver by distance. If its shape
 * doesn't align, use the leg, then the route. Normalize rounding at each seam. */
function fillOffsets(
  geometry: readonly LngLat[],
  seconds: number,
  elapsed: Float64Array,
  sections?: readonly Section[],
) {
  if (!sections?.length || !assignSections(geometry, sections, elapsed)) {
    elapsed[0] = 0;
    for (let i = 1; i < geometry.length; i++) {
      const a = geometry[i - 1],
        b = geometry[i];
      if (a && b) elapsed[i] = (elapsed[i - 1] ?? 0) + haversineDistance(a, b);
    }
  }
  const total = elapsed.at(-1) ?? 0;
  if (total > 0)
    for (let i = 0; i < elapsed.length; i++) elapsed[i] = seconds * ((elapsed[i] ?? 0) / total);
}

export function passageTimes(path: Path, startMs: number): Float64Array {
  const elapsed = new Float64Array(path.geometry.length);
  fillOffsets(
    path.geometry,
    path.duration ?? 0,
    elapsed,
    path.legs?.length
      ? path.legs
      : path.steps?.map((step) => ({ geometry: step.coordinates, duration: step.duration })),
  );
  for (let i = 0; i < elapsed.length; i++) elapsed[i] = startMs + (elapsed[i] ?? 0) * 1000;
  return elapsed;
}
