import {
  type NavProgress,
  type NavStatus,
  type Route,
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

export type ShownSnapshot = GroundSnapshotWire | TransitSnapshotWire;

/** Leaves out what the snapshot did not say, so that it does not overwrite what is known. */
function known<T extends object>(values: T): { [K in keyof T]?: Exclude<T[K], undefined> } {
  return Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== undefined),
  ) as never;
}

function identityOf(snapshot: ShownSnapshot) {
  const { sessionId, revision } = snapshot;
  const planId = snapshot.kind === "ground" ? snapshot.routeId : snapshot.itineraryFingerprint;
  return { sessionId, revision, planId };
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
    sharing: ground.sharing ?? null,
    progress: ground.progress as NavProgress | null | undefined,
    offRoute: ground.offRoute,
    weakGps: ground.weakGps,
    coasting: ground.coasting,
    currentSpeedLimit: ground.currentSpeedLimit,
    measuredSpeed: ground.measuredSpeed,
    activeAlert: alertOf(ground.activeAlert),
    liveDataUnavailable: ground.liveDataUnavailable,
    // Online again, the session retries by itself.
    rerouteUnavailable: reroute && reroute.status === "unavailable" && connectivity === "offline",
    // Each failure sets a new time for the next attempt.
    rerouteFailedNonce: reroute?.lastFailureCode ? reroute.nextAttemptAtMs : undefined,
  };
}

function transitPosition(transit: TransitSnapshotWire) {
  const { refresh, itineraryLive } = transit.liveStatus ?? {};
  return {
    status: statusOf(transit.status),
    connectivity: connectivityOf(transit.connectivity),
    sharing: transit.sharing ?? null,
    // A replaced itinerary can publish before its first position. The last
    // known one stays rather than resetting the walking banner.
    transitProgress: (transit.transitProgress ?? undefined) as TransitProgress | undefined,
    liveDataUnavailable:
      refresh === undefined ? undefined : refresh === "broken" || refresh === "stale",
    itineraryLive,
  };
}

const TRAVEL_MODES: readonly string[] = ["driving", "walking", "cycling", "motorcycle"];

function groundTrip(ground: GroundSnapshotWire) {
  const route = ground.route as Route | undefined;
  const { mode, routeSelectionIntent: intent, hazards, offer, stopCount } = ground;
  return {
    journey: ground.journey,
    parkingLeg: ground.parkingLeg,
    followsTrack: ground.followsTrack,
    mode: mode !== undefined && TRAVEL_MODES.includes(mode) ? (mode as TravelMode) : undefined,
    route,
    stopCount,
    routes: route && [route, ...((ground.alternatives ?? []) as unknown as Route[])],
    routeProvider: ground.routeProvider,
    routeSelectionIntent: (intent === "automatic" || intent === "userSelected"
      ? intent
      : undefined) as TripSnapshot["routeSelectionIntent"],
    roadConditionImpact: ground.roadConditionImpact as TripSnapshot["roadConditionImpact"],
    signalsAlong: ground.signalsAlong,
    routeCountries: ground.routeCountries,
    approachWayIds: ground.approachWayIds,
    namesLandmarks: ground.namesLandmarks,
    routeTiming: ground.timing,
    routeIncidents: hazards?.incidents as unknown as TripSnapshot["routeIncidents"],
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
export function tripSnapshotOf(snapshot: ShownSnapshot): TripSnapshot {
  if (snapshot.kind === "ground") {
    const position = groundPosition(snapshot);
    return {
      ...known({ ...groundTrip(snapshot), ...position }),
      ...identityOf(snapshot),
      kind: "ground",
      status: position.status,
    };
  }
  const position = transitPosition(snapshot);
  return {
    ...known({ ...transitTrip(snapshot), ...position }),
    ...identityOf(snapshot),
    kind: "transit",
    status: position.status,
  };
}

/** Where the trip has got to, as the screens show it. */
export function tripProgressOf(snapshot: ShownSnapshot): TripProgress {
  const position =
    snapshot.kind === "ground" ? groundPosition(snapshot) : transitPosition(snapshot);
  return { ...known(position), ...identityOf(snapshot) };
}

/**
 * Shows what a trip session says about its trip. `behind` is called when the
 * page has missed something and has to ask for the whole trip: showing a
 * position on a route the page does not have would be a guess.
 */
export function showTrip(snapshot: NativeSnapshotWire, behind: () => void): void {
  const store = useNavigationStore.getState();
  if (!("kind" in snapshot)) {
    // There is no trip: the one shown ended while the page did not listen.
    if (store.tripSessionId !== null) store.clearTrip();
    return;
  }
  const shown = snapshot as ShownSnapshot;
  const outcome =
    shown.type === "full"
      ? store.applyTripSnapshot(tripSnapshotOf(shown))
      : store.applyTripProgress(tripProgressOf(shown));
  if (outcome === "needs-full-snapshot") behind();
}

/** Forgets the trip that ended, unless another one is shown by now. */
export function endTrip(sessionId: string): void {
  const store = useNavigationStore.getState();
  if (store.tripSessionId === sessionId) store.clearTrip();
}
