import {
  cumulativeDistances,
  type ElevationStats,
  haversineDistance,
  type LngLat,
  type Route,
} from "@openmapx/core";
import type { ImportedTrack } from "@/lib/importedTracks";

/** The ways to follow a track. On the road its missing turn instructions would matter. */
export type TrackMode = "walking" | "cycling";

/** Metres per hour ahead, up and down. On foot they are those of hiking signposts, DIN 33466. */
const PACE: Record<TrackMode, { ahead: number; up: number; down: number }> = {
  walking: { ahead: 4_000, up: 300, down: 500 },
  cycling: { ahead: 16_000, up: 500, down: Number.POSITIVE_INFINITY },
};

/** Shorter tracks (m) would end where they start. */
const MIN_METERS = 50;
/** What lies between lines farther apart (m) than a pause in a recording is no part of the track. */
const MAX_GAP_METERS = 500;

/** The one way through every line of a track. Null for a track that cannot be followed. */
export function trackWay({
  lines,
}: Pick<ImportedTrack, "lines">): { geometry: LngLat[]; distance: number } | null {
  const geometry: LngLat[] = [];
  let gaps = 0;
  for (const line of lines) {
    for (const [i, [lng, lat]] of line.entries()) {
      const last = geometry.at(-1);
      if (lng === undefined || lat === undefined || (last?.[0] === lng && last[1] === lat))
        continue;
      const gap = i === 0 && last ? haversineDistance(last, [lng, lat]) : 0;
      if (gap > MAX_GAP_METERS) return null;
      gaps += gap;
      geometry.push([lng, lat]);
    }
  }
  const distance = cumulativeDistances(geometry).at(-1) ?? 0;
  return distance - gaps < MIN_METERS ? null : { geometry, distance };
}

/**
 * The seconds a track takes, by the rule of the same standard: the longer of the
 * times for the distance and for the heights, and half of the other one.
 */
export function trackDuration(
  mode: TrackMode,
  distance: number,
  heights: Pick<ElevationStats, "totalAscent" | "totalDescent"> | undefined,
): number {
  const { ahead, up, down } = PACE[mode];
  const { totalAscent = 0, totalDescent = 0 } = heights ?? {};
  const times = [distance / ahead, totalAscent / up + totalDescent / down];
  return (Math.max(...times) + Math.min(...times) / 2) * 3_600;
}

/** The way of a track as a route to guide along. It has no turns to announce, only its end. */
export function trackRoute(
  { geometry, distance }: NonNullable<ReturnType<typeof trackWay>>,
  { mode, duration, endLabel }: { mode: TrackMode; duration: number; endLabel: string },
): Route {
  return {
    mode,
    distance,
    duration,
    geometry,
    legs: [],
    steps: [
      {
        instruction: "",
        distance,
        duration,
        coordinates: geometry,
        maneuver: { type: "depart" },
      },
      {
        instruction: endLabel,
        distance: 0,
        duration: 0,
        coordinates: geometry.slice(-1),
        maneuver: { type: "arrive" },
      },
    ],
  };
}
