import { createHash } from "node:crypto";
import type { LngLat, RoadConditionRouteImpact, RoutingOptions, TravelMode } from "@openmapx/core";
import { timeZoneAt, zonedWallClockToInstant } from "@openmapx/core";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { activeClosuresForBbox } from "./closures.js";
import { nearbyLines, planLocalAccess } from "./local-access.js";

/**
 * Resolve the travel instant for closure-time evaluation: the chosen
 * departAt/arriveBy, a wall-clock "YYYY-MM-DDTHH:mm" local to the place it
 * names (the origin for departAt, the destination for arriveBy, as the engine
 * reads them), turned into an absolute instant via that place's timezone.
 * Returns undefined for "leave now" (closures are then evaluated at the current
 * instant). Falls back to a naive parse if the zone can't be resolved.
 */
export function resolveTravelInstant(
  waypoints: [number, number][],
  departAt: string | undefined,
  arriveBy: string | undefined,
): Date | undefined {
  const wall = departAt ?? arriveBy;
  if (!wall) return undefined;
  const place = departAt ? waypoints[0] : waypoints.at(-1);
  const tz = place ? timeZoneAt(place[1], place[0]) : null;
  return (tz ? zonedWallClockToInstant(tz, wall) : null) ?? new Date(wall);
}

/** Round a number to a fixed number of decimal places. */
export function round(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/** Build a short hash key from a prefix + arbitrary data. */
export function hashKey(prefix: string, data: unknown): string {
  const hash = createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 16);
  return `${prefix}:${hash}`;
}

/** Margin (degrees) added around the waypoint bounding box when querying closures. */
const CLOSURE_BBOX_MARGIN_DEG = 0.05;

export interface ClosureExclusionResult {
  exclusions: { points: [number, number][]; polygons: [number, number][][] };
  hasExclusions: boolean;
  exclusionsHash: string | null;
  roadConditionImpact: RoadConditionRouteImpact | null;
  /**
   * The route's ends near a road closed to all but local access, and the
   * lines of those roads; absent when no end is near one.
   */
  localAccess?: { plan: NonNullable<RoutingOptions["localAccess"]>; lines: LngLat[][] };
}

/**
 * Fetch active road closures for the bounding box around the given waypoints
 * and return the exclusion geometry plus a cache-key hash. When
 * `wantClosureAvoidance` is false the function returns empty exclusions
 * immediately without hitting any provider.
 */
export async function applyClosureExclusions(
  ctx: HostIntegrationContext,
  waypoints: [number, number][],
  wantClosureAvoidance: boolean,
  at?: Date,
  mode: TravelMode = "driving",
): Promise<ClosureExclusionResult> {
  const empty = { points: [] as [number, number][], polygons: [] as [number, number][][] };
  if (!wantClosureAvoidance) {
    return {
      exclusions: empty,
      hasExclusions: false,
      exclusionsHash: null,
      roadConditionImpact: null,
    };
  }

  const lons = waypoints.map((wp) => wp[0]);
  const lats = waypoints.map((wp) => wp[1]);
  const bbox: [number, number, number, number] = [
    Math.min(...lons) - CLOSURE_BBOX_MARGIN_DEG,
    Math.min(...lats) - CLOSURE_BBOX_MARGIN_DEG,
    Math.max(...lons) + CLOSURE_BBOX_MARGIN_DEG,
    Math.max(...lats) + CLOSURE_BBOX_MARGIN_DEG,
  ];

  let exclusions = empty;
  let localAccess: ClosureExclusionResult["localAccess"];
  let roadConditionImpact: RoadConditionRouteImpact = {
    availability: "unavailable",
    evaluatedAt: new Date().toISOString(),
    validUntil: null,
    reasons: ["road_condition_provider_unavailable"],
  };
  try {
    const collected = await activeClosuresForBbox(ctx, bbox, at, mode);
    exclusions = { points: [...collected.points], polygons: [...collected.polygons] };
    const plan = planLocalAccess(waypoints, collected.localAccessLines, collected.hardLines);
    if (plan) {
      localAccess = { plan, lines: nearbyLines(waypoints, collected.localAccessLines) };
    }
    roadConditionImpact = collected.roadConditionImpact;
  } catch (err) {
    ctx.log.warn("[routing] failed to fetch closures; routing without exclusions", err as Error);
  }

  const hasExclusions = exclusions.points.length > 0 || exclusions.polygons.length > 0;
  const exclusionsHash =
    hasExclusions || localAccess
      ? hashKey("excl", {
          points: exclusions.points,
          polygons: exclusions.polygons,
          ...(localAccess ? { localAccess: localAccess.plan } : {}),
        })
      : null;

  return {
    exclusions,
    hasExclusions,
    exclusionsHash,
    roadConditionImpact,
    ...(localAccess ? { localAccess } : {}),
  };
}
