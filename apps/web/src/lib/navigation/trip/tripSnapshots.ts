import {
  type NavProgress,
  type NavStatus,
  type Route,
  type RouteIncidents,
  type TransitProgress,
  type TransitReplanOptions,
  type TravelMode,
  type TripProgress,
  type TripSnapshot,
  useNavigationStore,
} from "@openmapx/core";
import {
  type ActiveRouteAlert,
  type GroundSnapshotWire,
  isRoadAlertType,
  type NativeSnapshotWire,
  type TransitLegCapture,
  type TransitSnapshotWire,
} from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";

/**
 * From what a trip session publishes to what the navigation screens show.
 *
 * The session speaks of itself, the screens of routes and rides; this is the
 * one place where the two are reconciled. The snapshot has passed the shared
 * wire schema, which checks that a route, a position and an itinerary are
 * objects; their bodies are the session's own types.
 */

type Placed =
  | { kind: "ground"; fingerprint: string; snapshot: GroundSnapshotWire }
  | { kind: "transit"; fingerprint: string; snapshot: TransitSnapshotWire };

/**
 * A ground snapshot names its route's fingerprint and a transit one its
 * itinerary's; that is what tells them apart, including a progress snapshot,
 * which does not repeat its kind. The empty snapshot that answers a request
 * when there is no trip places nowhere.
 */
export function placeSnapshot(snapshot: NativeSnapshotWire): Placed | null {
  if (!("type" in snapshot)) return null;
  // The schema guarantees one of the two fingerprints; their index signatures
  // keep TypeScript from narrowing on it, so the branch is asserted here.
  if (typeof snapshot.routeFingerprint === "string") {
    const ground = snapshot as GroundSnapshotWire;
    return { kind: "ground", fingerprint: ground.routeFingerprint, snapshot: ground };
  }
  if (typeof snapshot.itineraryFingerprint === "string") {
    const transit = snapshot as TransitSnapshotWire;
    return { kind: "transit", fingerprint: transit.itineraryFingerprint, snapshot: transit };
  }
  return null;
}

/** Leaves out what the snapshot did not say, so that it does not overwrite what is known. */
function known<T extends object>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as never;
}

function identityOf({ fingerprint, snapshot }: Placed) {
  return { sessionId: snapshot.sessionId, revision: snapshot.revision, fingerprint };
}

/** The session's own `unknown` is no reading at all, so it is not shown as one. */
function connectivityOf(value: string | undefined): TripProgress["connectivity"] {
  return value === "online" || value === "offline" ? value : undefined;
}

function statusOf(status: string | undefined): NavStatus {
  if (status === "arrived") return "arrived";
  if (status === "stopped" || status === "expired" || status === "error") return "idle";
  return "navigating";
}

/** There is no picture and no wording for an alert of a type that this build does not know. */
function alertOf(alert: GroundSnapshotWire["activeAlert"]): ActiveRouteAlert | null | undefined {
  return alert && !isRoadAlertType(alert.type) ? null : (alert as ActiveRouteAlert);
}

function groundPosition(ground: GroundSnapshotWire) {
  const { reroute } = ground;
  const status = statusOf(ground.status);
  const connectivity = connectivityOf(ground.connectivity);
  return {
    status:
      status === "navigating" && reroute?.status === "in-flight" ? ("rerouting" as const) : status,
    connectivity,
    progress: ground.progress as NavProgress | null | undefined,
    offRoute: ground.offRoute,
    weakGps: ground.weakGps,
    coasting: ground.coasting,
    currentSpeedLimit: ground.currentSpeedLimit,
    activeAlert: alertOf(ground.activeAlert),
    liveDataUnavailable: ground.liveDataUnavailable,
    // Online again, the session retries by itself.
    rerouteUnavailable: reroute && reroute.status === "unavailable" && connectivity === "offline",
    // Each failure sets a new time for the next attempt.
    rerouteFailedNonce: reroute?.lastFailureCode ? reroute.nextAttemptAtMs : undefined,
  };
}

function transitPosition(transit: TransitSnapshotWire) {
  const refresh = transit.liveStatus?.refresh;
  return {
    status: statusOf(transit.status),
    connectivity: connectivityOf(transit.connectivity),
    // A replaced itinerary can publish before its first position. The last
    // known one stays rather than resetting the walking banner.
    transitProgress: (transit.transitProgress ?? undefined) as TransitProgress | undefined,
    liveDataUnavailable:
      refresh === undefined ? undefined : refresh === "broken" || refresh === "stale",
  };
}

const TRAVEL_MODES: readonly string[] = ["driving", "walking", "cycling", "motorcycle"];

/** Only `fresh` lets a map say that a road is clear, so a word this build does not know is not. */
function incidentStatusOf(status: string): RouteIncidents["status"] {
  return status === "fresh" || status === "loading" ? status : "stale";
}

function groundTrip(ground: GroundSnapshotWire) {
  const route = ground.route as Route | undefined;
  const { mode, routeSelectionIntent: intent, hazards, offer } = ground;
  return {
    journey: ground.journey,
    parkingLeg: ground.parkingLeg,
    mode: mode !== undefined && TRAVEL_MODES.includes(mode) ? (mode as TravelMode) : undefined,
    route,
    routes: route && [route, ...((ground.alternatives ?? []) as unknown as Route[])],
    routeProvider: ground.routeProvider,
    routeSelectionIntent: intent === "automatic" || intent === "userSelected" ? intent : undefined,
    roadConditionImpact: ground.roadConditionImpact as TripSnapshot["roadConditionImpact"],
    signalsAlong: ground.signalsAlong,
    routeCountries: ground.routeCountries,
    approachWayIds: ground.approachWayIds,
    namesLandmarks: ground.namesLandmarks,
    routeTiming: ground.timing,
    routeIncidents: hazards && {
      incidents: hazards.incidents as unknown as RouteIncidents["incidents"],
      status: incidentStatusOf(hazards.incidentStatus),
      revision: hazards.incidentRevision,
    },
    routeOffer: offer && { ...offer, route: offer.route as unknown as Route },
  };
}

function transitTrip(transit: TransitSnapshotWire) {
  return {
    journey: transit.journey,
    itinerary: transit.itinerary as TripItinerary | undefined,
    transitCaptures: transit.captures as TransitLegCapture[] | undefined,
    transitReplanOptions: transit.transitReplanOptions as TransitReplanOptions | null | undefined,
  };
}

/** A whole trip as the screens show it. */
export function tripSnapshotOf(placed: Placed): TripSnapshot {
  if (placed.kind === "ground") {
    const position = groundPosition(placed.snapshot);
    return {
      ...known({ ...groundTrip(placed.snapshot), ...position }),
      ...identityOf(placed),
      kind: "ground",
      status: position.status,
    };
  }
  const position = transitPosition(placed.snapshot);
  return {
    ...known({ ...transitTrip(placed.snapshot), ...position }),
    ...identityOf(placed),
    kind: "transit",
    status: position.status,
  };
}

/** Where the trip has got to, as the screens show it. */
export function tripProgressOf(placed: Placed): TripProgress {
  const position =
    placed.kind === "ground" ? groundPosition(placed.snapshot) : transitPosition(placed.snapshot);
  return { ...known(position), ...identityOf(placed) };
}

/**
 * Shows what a trip session says about its trip. `behind` is called when the
 * page has missed something and has to ask for the whole trip: showing a
 * position on a route the page does not have would be a guess.
 */
export function showTrip(snapshot: NativeSnapshotWire, behind: () => void): void {
  const placed = placeSnapshot(snapshot);
  const store = useNavigationStore.getState();
  if (!placed) {
    // There is no trip: the one shown ended while the page did not listen.
    if (store.tripSessionId !== null) store.clearTrip();
    return;
  }
  const outcome =
    placed.snapshot.type === "full"
      ? store.applyTripSnapshot(tripSnapshotOf(placed))
      : store.applyTripProgress(tripProgressOf(placed));
  if (outcome === "needs-full-snapshot") behind();
}

/** Forgets the trip that ended, unless another one is shown by now. */
export function endTrip(sessionId: string): void {
  const store = useNavigationStore.getState();
  if (store.tripSessionId === sessionId) store.clearTrip();
}
