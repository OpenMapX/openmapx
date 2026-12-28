import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { replaceEqualDeep } from "@tanstack/react-query";
import { create } from "zustand";
import type { IncidentAlert } from "../navigation/incidentProjection";
import type { TransitLegCapture } from "../navigation/mobileProtocol";
import type { ActiveRouteAlert, MeasuredSpeed } from "../navigation/nativeSnapshot";
import type { RouteCountrySpan } from "../navigation/routeCountries";
import type { RouteTiming } from "../navigation/routeTiming";
import type { SharedLink } from "../navigation/sharedLink";
import type { TransitProgress } from "../navigation/transitProgress";
import type { CameraMode, NavProgress, NavStatus } from "../navigation/types";
import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import { expireRoadConditionRouteImpact } from "../road-conditions/roadConditionRouteImpact";
import type { BikeRoutingOptions } from "../routing/bicycleOptions";
import type { JourneyIntent } from "../routing/journeyIntent";
import type { RoadConditionRouteImpact, Route, TravelMode } from "../types/routing";

const VOICE_STORAGE_KEY = STORAGE_KEYS.voiceEnabled.key;
const KEEP_SCREEN_ON_STORAGE_KEY = STORAGE_KEYS.keepScreenOn.key;

/** Read a persisted boolean preference, falling back to `fallback` when unset. */
function readBoolPref(key: string, fallback: boolean): boolean {
  const value = getStorage().getString(key);
  if (value === null) return fallback;
  return value === "true";
}

/**
 * Navigation runs in one of two parallel modes. `"ground"` is full
 * turn-by-turn driving/walking/cycling navigation (route + progress + reroute).
 * `"transit"` is a follow-along mode for a planned public-transit itinerary —
 * no rerouting; it just reports the current leg, next stop, and overall ETA.
 */
export type NavKind = "ground" | "transit";

/** Whether the active ground route was chosen by the router or by the driver. */
export type RouteSelectionIntent = "automatic" | "userSelected";

export type NavigationConnectivity = "online" | "offline";

/** Route constraints that must survive every mid-trip directions request. */
export interface NavigationRouteOptions extends BikeRoutingOptions {
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  avoidClosures: boolean;
}

/**
 * Resolved MOTIS transit options captured when transit navigation starts, so an
 * on-trip replan reuses the user's original choices (preferred modes,
 * Deutschlandticket-filtered set, wheelchair, first/last-mile access) even after
 * the directions panel — and its store — has been reset (e.g. Escape, new
 * search). Mirrors the `opts` shape sent to MOTIS `/plan`.
 */
export interface TransitReplanOptions {
  modes?: string[];
  wheelchairRequired?: boolean;
  maxTransfers?: number;
  transferBuffer?: "standard" | "relaxed" | "extra";
  requireBikeTransport?: boolean;
  bikeHillPreference?: "default" | "avoid" | "strongly-avoid";
  rentalFormFactors?: string[];
  rentalSource?: string;
  rentalInstance?: string;
  capabilityEpoch?: string;
  preTransitModes?: string[];
  postTransitModes?: string[];
  directModes?: string[];
  deutschlandticketOnly?: boolean;
}

/** A faster route found during the trip, waiting for the driver's answer. */
export interface RouteOffer {
  offerId: string;
  route: Route;
  savedSeconds: number;
}

/** What moves with the traveller. */
interface TripPosition {
  status: NavStatus;
  progress: NavProgress | null;
  offRoute: boolean;
  /** True while GPS fixes are arriving too noisy to use (accuracy over the cap). */
  weakGps: boolean;
  /**
   * True while the shown position is being extrapolated along the route through
   * a GPS outage (tunnel, garage, urban canyon) rather than read from a fix.
   */
  coasting: boolean;
  currentSpeedLimit: number | null;
  /** The speed the receiver reported last. It says nothing about now once it is old. */
  measuredSpeed: MeasuredSpeed | null;
  /** The approach alert to show now. */
  activeAlert: ActiveRouteAlert | null;
  transitProgress: TransitProgress | null;
  connectivity: NavigationConnectivity;
  /** True after an offline/error reroute until one succeeds or navigation ends. */
  rerouteUnavailable: boolean;
  /** Differs for each failed reroute, so each one is shown; 0 while none has failed. */
  rerouteFailedNonce: number;
  /** True when live incidents/traffic/alerts are not known to be current. */
  liveDataUnavailable: boolean;
  /** Whether the itinerary itself is still refreshed, and not only the stops of its rides. */
  itineraryLive: boolean;
  /** The link under which others follow the trip, or null while it is not shared. */
  sharing: SharedLink | null;
}

/** What a trip follows, and what is known about it. */
interface TripDescription {
  kind: NavKind;
  /** Frozen user inputs. The last stop is the destination even on another leg. */
  journey: JourneyIntent | null;
  parkingLeg: boolean;
  /** The route is a track from the user's own file, which stays as it is. */
  followsTrack: boolean;
  mode: TravelMode;
  route: Route | null;
  /** How many stops the route still visits, the destination included. */
  stopCount: number;
  /** The followed route first, then the alternatives the user can switch to. */
  routes: Route[];
  /** Whether the active route is still the driver's explicit choice. */
  routeSelectionIntent: RouteSelectionIntent;
  /** Integration id of the routing provider that produced the active route, for map attribution. */
  routeProvider: string | null;
  /** Lease-bound assessment attached to the currently held route. */
  roadConditionImpact: RoadConditionRouteImpact | null;
  /** Along-route distances of the traffic signals, or null while they are not known. */
  signalsAlong: number[] | null;
  /**
   * The countries the route passes through, as spans along it; the sign palette
   * follows them across borders. Null while they are not known.
   */
  routeCountries: RouteCountrySpan[] | null;
  /**
   * The OSM way the car arrives on at each maneuver (step index → way id); the
   * lane highlight matches it to the street detail tiles.
   */
  approachWayIds: Record<string, number> | null;
  /** Whether prompts name landmarks, whose source is then credited. */
  namesLandmarks: boolean;
  /** How long the route takes in the current traffic, once that is known. */
  routeTiming: RouteTiming | null;
  /** What lies on the route ahead, or null when the driver wants to know nothing of it. */
  routeIncidents: IncidentAlert[] | null;
  routeOffer: RouteOffer | null;
  itinerary: TripItinerary | null;
  transitCaptures: TransitLegCapture[];
  /** User's resolved transit options, snapshotted for on-trip replans. */
  transitReplanOptions: TransitReplanOptions | null;
}

interface TripIdentity {
  sessionId: string;
  revision: number;
  /** Names the route or itinerary followed; a position counts only for that one. */
  planId: string;
}

/** A whole trip, in the shape the navigation UI reads. What it leaves out is unknown. */
export type TripSnapshot = TripIdentity &
  Pick<TripDescription & TripPosition, "kind" | "status"> &
  Partial<TripDescription & TripPosition>;

/**
 * Where the trip has got to. Every value is absolute, so the newest one says
 * all that those lost on the way would have said.
 */
export type TripProgress = TripIdentity & Partial<TripPosition>;

/**
 * What the store did with news of the trip.
 *
 * `needs-full-snapshot` is the only one the caller must act on: it means that
 * this trip or its route is not the one shown, and rendering anything before
 * the full snapshot arrives would be an invention.
 */
export type TripApplyOutcome = "applied" | "stale" | "needs-full-snapshot";

/**
 * The trip under way as the navigation screens show it.
 *
 * A read model: the trip session guides, wherever it runs (in this page, or in
 * the installed app around it), and this store holds what its snapshots say. It
 * advances nothing itself, because two answers to "where am I" is the failure
 * this exists to prevent.
 */
interface NavigationState extends TripDescription, TripPosition {
  /** The trip shown, or null. */
  tripSessionId: string | null;
  /** The last revision of the trip that is shown, or null. */
  tripRevision: number | null;
  /** Names the route or itinerary followed, so that another one is told from it. */
  tripPlanId: string | null;
  cameraMode: CameraMode;
  voiceEnabled: boolean;
  keepScreenOn: boolean;

  /**
   * Adopt a complete trip state, unless a newer one of the same trip is shown:
   * a delayed answer must not undo what was published since.
   */
  applyTripSnapshot: (snapshot: TripSnapshot) => TripApplyOutcome;
  /**
   * Advance the trip shown. Refused unless it names the same trip and route:
   * a position on another route is a puck on the wrong road.
   */
  applyTripProgress: (progress: TripProgress) => TripApplyOutcome;
  /** Forget the trip. */
  clearTrip: () => void;
  /** Connectivity as the page sees it, while no trip reports its own. */
  setConnectivity: (value: NavigationConnectivity) => void;
  setCameraMode: (m: CameraMode) => void;
  toggleVoice: () => void;
  toggleKeepScreenOn: () => void;
  /**
   * Re-read the persisted voice / keep-screen-on preferences from storage. The
   * store is created at module-eval time, which can run before the platform
   * storage adapter is configured; calling this once on the client (after
   * configuration) applies the saved choices instead of the defaults.
   */
  hydrate: () => void;
}

type TripState = TripDescription &
  TripPosition &
  Pick<NavigationState, "tripSessionId" | "tripRevision" | "tripPlanId" | "cameraMode">;

const NO_TRIP: TripState = {
  tripSessionId: null,
  tripRevision: null,
  tripPlanId: null,
  kind: "ground",
  journey: null,
  parkingLeg: false,
  followsTrack: false,
  mode: "driving",
  route: null,
  stopCount: 1,
  routes: [],
  routeSelectionIntent: "automatic",
  routeProvider: null,
  roadConditionImpact: null,
  signalsAlong: null,
  routeCountries: null,
  approachWayIds: null,
  namesLandmarks: false,
  routeTiming: null,
  routeIncidents: null,
  routeOffer: null,
  itinerary: null,
  transitCaptures: [],
  transitReplanOptions: null,
  status: "idle",
  progress: null,
  offRoute: false,
  weakGps: false,
  coasting: false,
  currentSpeedLimit: null,
  measuredSpeed: null,
  activeAlert: null,
  transitProgress: null,
  connectivity: "online",
  rerouteUnavailable: false,
  rerouteFailedNonce: 0,
  liveDataUnavailable: false,
  itineraryLive: false,
  sharing: null,
  cameraMode: "follow",
};

/**
 * The routes of a snapshot, as the objects already shown where they say the
 * same. What a route is drawn and prepared from hangs on that identity, and a
 * snapshot that crossed the bridge brings copies.
 */
function sharedRoutes(shown: readonly Route[], next: Route[]) {
  const routes = replaceEqualDeep(shown, next) as Route[];
  return { route: routes[0], routes };
}

export const useNavigationStore = create<NavigationState>((set, get) => ({
  ...NO_TRIP,
  voiceEnabled: readBoolPref(VOICE_STORAGE_KEY, true),
  keepScreenOn: readBoolPref(KEEP_SCREEN_ON_STORAGE_KEY, true),

  applyTripSnapshot: ({ sessionId, revision, planId, ...trip }) => {
    const current = get();
    const sameTrip = current.tripSessionId === sessionId;
    if (sameTrip && revision < (current.tripRevision ?? 0)) return "stale";
    const sameRoute = sameTrip && current.tripPlanId === planId;
    const roadConditionImpact =
      expireRoadConditionRouteImpact(trip.roadConditionImpact ?? undefined, Date.now()) ?? null;
    // What the driver did on the page during this trip stays: the trip does not know of it.
    set({
      ...NO_TRIP,
      connectivity: current.connectivity,
      ...(sameTrip && { cameraMode: current.cameraMode }),
      ...trip,
      ...(sameRoute && trip.route && sharedRoutes(current.routes, trip.routes ?? [trip.route])),
      roadConditionImpact,
      liveDataUnavailable:
        trip.liveDataUnavailable === true || roadConditionImpact?.availability === "expired",
      tripSessionId: sessionId,
      tripRevision: revision,
      tripPlanId: planId,
    });
    armRoadConditionLeaseTimer(roadConditionImpact);
    return "applied";
  },

  applyTripProgress: ({ sessionId, revision, planId, ...moved }) => {
    const current = get();
    const sameTrip = current.tripSessionId === sessionId;
    if (sameTrip && revision <= (current.tripRevision ?? 0)) return "stale";
    if (!sameTrip || current.tripPlanId !== planId) return "needs-full-snapshot";
    const expired = current.roadConditionImpact?.availability === "expired";
    set({ ...moved, ...(expired && { liveDataUnavailable: true }), tripRevision: revision });
    return "applied";
  },

  clearTrip: () => {
    armRoadConditionLeaseTimer(null);
    set((current) => ({ ...NO_TRIP, connectivity: current.connectivity }));
  },

  setConnectivity: (connectivity) => set({ connectivity }),
  setCameraMode: (cameraMode) => set({ cameraMode }),
  toggleVoice: () =>
    set((s) => {
      const voiceEnabled = !s.voiceEnabled;
      getStorage().setString(VOICE_STORAGE_KEY, String(voiceEnabled));
      return { voiceEnabled };
    }),
  toggleKeepScreenOn: () =>
    set((s) => {
      const keepScreenOn = !s.keepScreenOn;
      getStorage().setString(KEEP_SCREEN_ON_STORAGE_KEY, String(keepScreenOn));
      return { keepScreenOn };
    }),
  hydrate: () =>
    set({
      voiceEnabled: readBoolPref(VOICE_STORAGE_KEY, true),
      keepScreenOn: readBoolPref(KEEP_SCREEN_ON_STORAGE_KEY, true),
    }),
}));

let roadConditionLeaseTimer: ReturnType<typeof setTimeout> | null = null;

/** Ends the claim that the held assessment is current when its lease runs out. */
function armRoadConditionLeaseTimer(impact: RoadConditionRouteImpact | null): void {
  if (roadConditionLeaseTimer !== null) clearTimeout(roadConditionLeaseTimer);
  roadConditionLeaseTimer = null;
  if (impact?.availability !== "current") return;
  const deadline = impact.validUntil ? Date.parse(impact.validUntil) : NaN;
  const delay = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
  roadConditionLeaseTimer = setTimeout(() => {
    roadConditionLeaseTimer = null;
    useNavigationStore.setState({
      roadConditionImpact: expireRoadConditionRouteImpact(impact, Date.now()) ?? null,
      liveDataUnavailable: true,
    });
  }, delay);
}
