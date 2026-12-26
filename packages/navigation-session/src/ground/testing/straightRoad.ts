import type {
  GroundMobileSession,
  GroundNavigationSettings,
  GuidedRoute,
  LngLat,
  NavProgress,
} from "@openmapx/core/navigation";
import { groundSessionFixture, groundSettingsFixture } from "../../testing/groundFixture";

const LATITUDE = 50.11;
const METERS_PER_DEGREE = 6_371_000 * (Math.PI / 180) * Math.cos((LATITUDE * Math.PI) / 180);

/** A point on the road, or beside it. */
export function pointAt(alongMeters: number, northMeters = 0): LngLat {
  return [8 + alongMeters / METERS_PER_DEGREE, LATITUDE + northMeters / 111_195];
}

/** The road's shape from one point to another, with a vertex every 500 m. */
export function roadGeometry(fromMeters: number, toMeters: number): LngLat[] {
  const count = Math.max(1, Math.ceil((toMeters - fromMeters) / 500));
  return Array.from({ length: count + 1 }, (_, i) =>
    pointAt(fromMeters + ((toMeters - fromMeters) * i) / count),
  );
}

/** A route in one step along the road. */
export function routeAlong(geometry: LngLat[], distance: number, duration: number) {
  return {
    distance,
    duration,
    geometry,
    mode: "driving",
    legs: [],
    steps: [
      {
        instruction: "Head east",
        distance,
        duration,
        coordinates: geometry,
        maneuver: { type: "depart" },
      },
    ],
  };
}

export interface DriveOptions {
  /** The length of the route; 100 km unless given. */
  lengthMeters?: number;
  speedMps?: number;
  settings?: Partial<GroundNavigationSettings>;
  /** What is known about the route, or replaced on it. */
  guided?: Partial<GuidedRoute>;
  payload?: Partial<GroundMobileSession["payload"]>;
}

/** A trip under way on a straight road to the east. */
export function drivingAt(
  alongMeters: number,
  { lengthMeters = 100_000, speedMps = 20, settings, guided, payload }: DriveOptions = {},
): GroundMobileSession {
  const base = groundSessionFixture({ status: "active", connectivity: "online" });
  const duration = lengthMeters / 20;
  const progress: Partial<NavProgress> = {
    snapped: pointAt(alongMeters),
    bearing: 90,
    alongMeters,
    visitedMeters: alongMeters,
    distanceRemaining: lengthMeters - alongMeters,
    durationRemaining: (lengthMeters - alongMeters) / 20,
    etaEpochMs: base.startedAtMs + duration * 1_000,
    speedMps,
  };
  return {
    ...base,
    lastAcceptedFix: {
      coords: pointAt(alongMeters),
      accuracy: 5,
      timestampMs: base.startedAtMs,
      speed: speedMps,
    },
    payload: {
      ...base.payload,
      progress: progress as Record<string, unknown>,
      ...payload,
      startPackage: {
        ...base.payload.startPackage,
        route: routeAlong(roadGeometry(0, lengthMeters), lengthMeters, duration) as never,
        destinationWaypoints: [pointAt(0), pointAt(lengthMeters)],
        settings: groundSettingsFixture(settings),
        ...guided,
      },
    },
  };
}

/** The id of every request about the route a trip follows. */
export function routeIdOf(session: GroundMobileSession): string {
  return session.payload.startPackage.routeId;
}
