import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { create } from "zustand";
import { coreLog } from "../diagnostics/coreLog";
import type { TransitLegCapture } from "../navigation/mobileProtocol";
import {
  createNavigationSessionSnapshot,
  type NavigationSessionSnapshot,
} from "../navigation/offlineSession";
import {
  freshTransitTickState,
  processTransitFix,
  type TransitRiderAction,
  type TransitTickState,
  transitProgressFromTick,
} from "../navigation/processTransitFix";
import type { LandmarkReference } from "../navigation/references";
import type { RouteCountrySpan } from "../navigation/routeCountries";
import { type RouteTiming, withRouteTiming } from "../navigation/routeTiming";
import { transitItineraryFingerprint } from "../navigation/transitPackage";
import type { TransitProgress } from "../navigation/transitProgress";
import { prepareTransitProgress } from "../navigation/transitProgress";
import { mergeTransitRefresh } from "../navigation/transitRefresh";
import { repairTransitWalk } from "../navigation/transitWalkRepair";
import type { CameraMode, NavProgress, NavStatus } from "../navigation/types";
import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import { expireRoadConditionRouteImpact } from "../road-conditions/roadConditionRouteImpact";
import type { BikeRoutingOptions } from "../routing/bicycleOptions";
import type { JourneyIntent } from "../routing/journeyIntent";
import type { LngLat } from "../types/geometry";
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

/**
 * Who is actually running navigation.
 *
 * In an ordinary browser or the PWA this is always `"browser"` and every action
 * below behaves exactly as it always has. Inside the installed shell it becomes
 * `"native"`, and from that point the store is a read model: it reports what the
 * native session says and never advances anything itself. Two engines producing
 * two answers to "where am I" is the failure this exists to prevent.
 */
export type NavigationAuthority = "browser" | "native";

/** How much the native session trusts its own current position. */
export type NativeConfidence = "live" | "coasting" | "stale";

/** How much location the OS is currently granting the shell. */
export type NativePermissionMode = "denied" | "foreground" | "background";

/** Whether the get-off backup alert could actually be scheduled. */
export type AlertAvailability = "scheduled" | "unavailable" | "disabled" | "unknown";

/**
 * One reduced native snapshot, in the shape the existing navigation UI reads.
 *
 * Deliberately only the fields the UI renders. Browser-only machinery — the
 * route matcher, replay/simulation state, the faster-route poller — is absent by
 * construction, so a native snapshot cannot hydrate any of it.
 */
export interface NativeNavigationProjection {
  journey?: JourneyIntent;
  parkingLeg?: boolean;
  sessionId: string;
  revision: number;
  /** The revision this delta was computed against; absent on a full snapshot. */
  baseRevision?: number;
  /** Identifies the route/itinerary the revisions are counted against. */
  fingerprint: string;
  kind: NavKind;
  status: NavStatus;
  mode?: TravelMode;
  route?: Route | null;
  routes?: Route[];
  routeProvider?: string | null;
  roadConditionImpact?: RoadConditionRouteImpact | null;
  routeSelectionIntent?: RouteSelectionIntent;
  progress?: NavProgress | null;
  offRoute?: boolean;
  weakGps?: boolean;
  coasting?: boolean;
  currentSpeedLimit?: number | null;
  itinerary?: TripItinerary | null;
  transitProgress?: TransitProgress | null;
  transitCaptures?: TransitLegCapture[];
  transitReplanOptions?: TransitReplanOptions | null;
  connectivity?: NavigationConnectivity;
  permissionMode?: NativePermissionMode;
  confidence?: NativeConfidence;
  alertAvailability?: AlertAvailability;
  rerouteUnavailable?: boolean;
  /** Differs for each failed reroute; absent while none has failed. */
  rerouteFailedNonce?: number;
  liveDataUnavailable?: boolean;
  transitRerouteNeeded?: boolean;
}

/**
 * What the store did with a native update.
 *
 * `needs-full-snapshot` is the only one the caller must act on: it means the
 * page is behind by more than one revision, or the route changed underneath it,
 * and rendering anything before the full snapshot arrives would be an invention.
 */
export type NativeApplyOutcome = "applied" | "duplicate" | "stale" | "needs-full-snapshot";

/** Route constraints that must survive every mid-trip directions request. */
export interface NavigationRouteOptions extends BikeRoutingOptions {
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  avoidClosures: boolean;
}

/** Optional context captured when a ground navigation session starts. */
export interface NavigationStartOptions {
  ownerId?: string | null;
  journey?: JourneyIntent;
  parkingLeg?: boolean;
  routeIntent?: RouteSelectionIntent;
  routeOptions?: Partial<NavigationRouteOptions>;
  roadConditionImpact?: RoadConditionRouteImpact;
}

const DEFAULT_ROUTE_OPTIONS: NavigationRouteOptions = {
  avoidHighways: false,
  avoidTolls: false,
  avoidFerries: false,
  avoidClosures: false,
};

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

/**
 * A faster route found mid-trip and awaiting the driver's answer. Alternatives
 * come from the same re-plan so accepting can replace the stale origin plan.
 */
export interface FasterRouteProposal {
  route: Route;
  alternatives: Route[];
  /** Exact requested itinerary for this replacement, including its captured origin. */
  destinationWaypoints?: LngLat[];
  /** The routing source that planned it. */
  provider?: string;
  savedSeconds: number;
  proposedAtMs: number;
}

export type NavigationConnectivity = "online" | "offline";
/** A ground navigation source of live data: road incidents, or the route's map-matched attributes. */
export type GroundLiveDataSource = "incidents" | "routeAttributes";
export type RerouteAvailability = "available" | "unavailable";

/**
 * The continuous state derived from one accepted navigation fix. These fields
 * describe a single instant, so they are published together — a subscriber must
 * never see the new progress next to the previous off-route or speed-limit
 * verdict.
 */
export interface GroundFixStoreUpdate {
  progress: NavProgress;
  weakGps: boolean;
  offRoute: boolean;
  currentSpeedLimit: number | null;
  /** Omit for a synthetic/coasted fix; `false` for a real fix that re-anchors. */
  coasting?: false;
}

interface NavigationState {
  /** Frozen user inputs. The last stop is the destination even on another leg. */
  journey: JourneyIntent | null;
  parkingLeg: boolean;
  status: NavStatus;
  kind: NavKind;
  mode: TravelMode;
  route: Route | null;
  /** Active route plus its alternatives, so the user can switch mid-trip. */
  routes: Route[];
  /** Whether the active route is still the driver's explicit choice. */
  routeSelectionIntent: RouteSelectionIntent;
  /** Original route constraints reused by live reroutes and faster-route checks. */
  routeOptions: NavigationRouteOptions;
  /** Integration id of the routing provider that produced the active route, for map attribution. */
  routeProvider: string | null;
  /** Lease-bound assessment attached to the currently held route. */
  roadConditionImpact: RoadConditionRouteImpact | null;
  activeRouteIndex: number;
  destinationWaypoints: LngLat[];
  progress: NavProgress | null;
  offRoute: boolean;
  /** True while GPS fixes are arriving too noisy to use (accuracy over the cap). */
  weakGps: boolean;
  /**
   * True while the shown position is being extrapolated along the route through
   * a GPS outage (tunnel, garage, urban canyon) rather than read from a fix.
   */
  coasting: boolean;
  /**
   * Monotonic counter bumped each time a reroute attempt fails, so the UI can
   * show a transient toast. A counter (rather than a boolean) lets repeated
   * failures re-trigger the toast.
   */
  rerouteFailedNonce: number;
  /** Pending faster-route offer, or null when there is nothing to answer. */
  fasterRoute: FasterRouteProposal | null;
  /** User declined faster-route suggestions for the remainder of this trip. */
  fasterRouteSuppressed: boolean;
  cameraMode: CameraMode;
  currentSpeedLimit: number | null;
  /**
   * Posted speed limit (km/h) per `route.geometry` index, accumulated up front
   * from the route's windowed map-match for engines that don't carry per-segment
   * limits on the route (Valhalla). Indexed by `progress.segmentIndex`; null
   * entries / null array mean unknown. Reset on every route change because the
   * indices belong to the old geometry.
   */
  liveSpeedLimits: (number | null)[] | null;
  /**
   * The OSM way the car arrives on at each maneuver (step index → way id), from
   * the same windowed map-match; the lane highlight matches it to the street
   * detail tiles. Reset with the route like `liveSpeedLimits`.
   */
  approachWayIds: Record<number, number> | null;
  /**
   * Landmarks voice prompts may name, per manoeuvre step, for the route they
   * were looked up on. Reset with the route.
   */
  landmarkReferences: { route: Route; byStep: Record<number, LandmarkReference> } | null;
  /**
   * Along-route distances of the traffic signals the windowed map-match found,
   * sorted, and the spans whose windows were matched successfully. Voice
   * prompts count traffic lights only across matched spans. Null until the
   * first window lands; reset with the route.
   */
  signalsAlong: number[] | null;
  signalSpans: { from: number; to: number }[];
  /**
   * The countries the route passes through, as spans along it, from the same
   * windowed map-match; the sign palette follows them across borders. The spans
   * reach as far as the windows that have been answered. Null until the first
   * window lands, and reset with the route.
   */
  routeCountries: RouteCountrySpan[] | null;
  /**
   * The latest answer for the roads being followed, which the remaining time and
   * the arrival come from while driving. Null until one arrives, and reset with
   * the route.
   */
  routeTiming: RouteTiming | null;
  voiceEnabled: boolean;
  keepScreenOn: boolean;
  // Transit follow-along state (only populated when kind === "transit").
  itinerary: TripItinerary | null;
  /** Identity of the current browser transit trip/replan; live refresh preserves it. */
  transitRequestId: string | null;
  transitProgress: TransitProgress | null;
  transitTickState: TransitTickState | null;
  transitCaptures: TransitLegCapture[];
  transitStopAreas: import("../navigation/transitStopAreas").TransitStopAreaIndex | undefined;
  /** Set when a missed connection is detected and an on-trip replan is wanted. */
  transitRerouteNeeded: boolean;
  /** User's resolved transit options, snapshotted for on-trip replans. */
  transitReplanOptions: TransitReplanOptions | null;
  /** Browser connectivity signal; route state is intentionally independent of it. */
  connectivity: NavigationConnectivity;
  /** True after an offline/error reroute until one succeeds or navigation ends. */
  rerouteUnavailable: boolean;
  /** True when live incidents/traffic/alerts are not known to be current. */
  liveDataUnavailable: boolean;
  /** The ground live sources whose latest lookup failed; any of them keeps live data unavailable. */
  failedLiveDataSources: readonly GroundLiveDataSource[];
  /** Browser itinerary refresh is single-use; recovery of vehicle data cannot repair its chain. */
  transitRefreshUnavailable: boolean;
  /** Monotonic UI intent consumed by the web navigation engine for one retry. */
  rerouteRetryNonce: number;
  /** Start time for the bounded local route-session snapshot. */
  navigationStartedAtMs: number | null;
  /** Fixed for this run, even across sign-in changes. Unknown owners cannot persist a route. */
  navigationOwnerId: string | null | undefined;

  /** Who is running navigation; `"browser"` everywhere but the installed shell. */
  navigationAuthority: NavigationAuthority;
  /** The native session this read model describes, or null. */
  nativeSessionId: string | null;
  /** The last native revision this store has rendered, or null. */
  nativeRevision: number | null;
  /** The route/itinerary those revisions are counted against. */
  nativeRouteFingerprint: string | null;
  /** How much the native session trusts its own position. */
  nativeConfidence: NativeConfidence;
  /** What the OS is currently granting the shell. */
  permissionMode: NativePermissionMode | null;
  /** Whether the native get-off backup alert is in place. */
  alertAvailability: AlertAvailability;

  startGroundNavigation: (
    route: Route,
    mode: TravelMode,
    waypoints: LngLat[],
    alternatives?: Route[],
    provider?: string,
    options?: NavigationStartOptions,
  ) => void;
  /** Switch the followed route to one of `routes` (an alternative shown on the map). */
  selectRoute: (index: number) => void;
  /**
   * Swap in a freshly-planned route after a stop was added or left out,
   * persisting the new waypoint list and journey so later reroutes keep the
   * change. Clears stale progress like a reroute.
   */
  changeStops: (
    route: Route,
    waypoints: LngLat[],
    provider?: string,
    journey?: JourneyIntent | null,
  ) => void;
  startTransitNavigation: (
    itinerary: TripItinerary,
    replanOptions?: TransitReplanOptions,
    journey?: JourneyIntent,
  ) => void;
  applyTransitProgress: (p: TransitProgress) => void;
  applyTransitAction: (action: TransitRiderAction) => boolean;
  setTransitCaptures: (captures: TransitLegCapture[]) => void;
  repairTransitWalk: (legIndex: number, route: Route) => boolean;
  setTransitRerouteNeeded: (v: boolean) => void;
  /** Swap in a freshly-planned itinerary (on-trip replan) and clear the flag. */
  replaceItinerary: (itinerary: TripItinerary) => void;
  /**
   * Update the itinerary in place with a live-refreshed copy (same leg
   * structure, updated realtime times/platforms/cancellations). Unlike
   * {@link replaceItinerary} it keeps the current transit progress, since the
   * geometry is unchanged — no need to blank the banner until the next fix.
   */
  updateItinerary: (itinerary: TripItinerary) => void;
  applyProgress: (progress: NavProgress) => void;
  /**
   * Publish everything one accepted ground fix produced in a single update. The
   * granular setters below remain for callers outside the per-fix hot path.
   */
  applyGroundFix: (update: GroundFixStoreUpdate) => void;
  setSpeedLimit: (v: number | null) => void;
  setLiveSpeedLimits: (v: (number | null)[] | null) => void;
  setApproachWayIds: (v: Record<number, number> | null) => void;
  setSignalEvidence: (v: {
    signalsAlong: number[] | null;
    signalSpans: { from: number; to: number }[];
  }) => void;
  setLandmarkReferences: (
    v: { route: Route; byStep: Record<number, LandmarkReference> } | null,
  ) => void;
  setRouteCountries: (v: RouteCountrySpan[] | null) => void;
  setRouteTiming: (v: RouteTiming) => void;
  setOffRoute: (v: boolean) => void;
  setWeakGps: (v: boolean) => void;
  setCoasting: (v: boolean) => void;
  signalRerouteFailed: () => void;
  beginReroute: () => void;
  applyReroute: (
    route: Route,
    provider?: string,
    alternatives?: Route[],
    roadConditionImpact?: RoadConditionRouteImpact,
    destinationWaypoints?: LngLat[],
  ) => void;
  setConnectivity: (value: NavigationConnectivity) => void;
  setRerouteUnavailable: (value: boolean) => void;
  setLiveDataUnavailable: (value: boolean) => void;
  /**
   * One ground live source's latest outcome. Live data reads as current only
   * when none of them failed, so one source's success cannot hide another's failure.
   */
  reportLiveDataSource: (source: GroundLiveDataSource, ok: boolean) => void;
  markTransitRefreshUnavailable: (requestId: string | null) => void;
  requestRerouteRetry: () => void;
  restoreGroundNavigation: (snapshot: NavigationSessionSnapshot) => void;
  proposeFasterRoute: (proposal: FasterRouteProposal) => void;
  /** Switch to the pending proposal and adopt its fresh alternatives. */
  acceptFasterRoute: (routeIntent?: RouteSelectionIntent) => void;
  dismissFasterRoute: () => void;
  /** Withdraw an offer for system reasons without suppressing future offers. */
  clearFasterRoute: () => void;
  setCameraMode: (m: CameraMode) => void;
  toggleVoice: () => void;
  toggleKeepScreenOn: () => void;
  completeArrival: () => void;
  stopNavigation: () => void;
  /**
   * Re-read the persisted voice / keep-screen-on preferences from storage. The
   * store is created at module-eval time, which can run before the platform
   * storage adapter is configured; calling this once on the client (after
   * configuration) applies the saved choices instead of the defaults.
   */
  hydrate: () => void;

  /**
   * Adopt a complete native session state.
   *
   * A full snapshot is what the session *is*, so it is accepted at any revision
   * — a reload legitimately produces one from wherever the session had got to.
   */
  applyNativeFullSnapshot: (projection: NativeNavigationProjection) => NativeApplyOutcome;
  /**
   * Advance by exactly one native revision.
   *
   * Refused unless it declares the revision currently rendered as its base and
   * names the same session and route. Anything else means the page is behind,
   * and the answer to that is a full snapshot rather than a guess.
   */
  applyNativeDelta: (projection: NativeNavigationProjection) => NativeApplyOutcome;
  /** Return to browser authority and forget everything native told us. */
  clearNativeReadModel: () => void;
}

/**
 * Projects a native snapshot onto the fields the navigation UI reads.
 *
 * Only listed keys carried by the projection are copied, so a delta cannot
 * quietly rewrite the route (a route change with an unchanged fingerprint is
 * exactly what the fingerprint check exists to catch) and no snapshot can reach
 * browser-only replay, simulation, or matcher state.
 */
function nativeStatePatch(projection: NativeNavigationProjection): Partial<NavigationState> {
  const patch: Partial<NavigationState> = {
    navigationAuthority: "native",
    status: projection.status,
    kind: projection.kind,
    nativeSessionId: projection.sessionId,
    nativeRevision: projection.revision,
    nativeRouteFingerprint: projection.fingerprint,
  };
  const copy = <K extends keyof NativeNavigationProjection & keyof NavigationState>(key: K) => {
    const value = projection[key];
    if (value !== undefined) (patch as Record<string, unknown>)[key] = value;
  };
  copy("journey");
  copy("parkingLeg");
  copy("mode");
  copy("route");
  copy("routes");
  copy("routeProvider");
  if (projection.roadConditionImpact !== undefined) {
    patch.roadConditionImpact =
      expireRoadConditionRouteImpact(projection.roadConditionImpact, Date.now()) ?? null;
  }
  copy("routeSelectionIntent");
  copy("progress");
  copy("offRoute");
  copy("weakGps");
  copy("coasting");
  copy("currentSpeedLimit");
  copy("itinerary");
  copy("transitProgress");
  copy("transitCaptures");
  copy("transitReplanOptions");
  copy("connectivity");
  copy("permissionMode");
  copy("rerouteUnavailable");
  copy("rerouteFailedNonce");
  copy("liveDataUnavailable");
  copy("transitRerouteNeeded");
  if (projection.confidence !== undefined) patch.nativeConfidence = projection.confidence;
  if (projection.alertAvailability !== undefined) {
    patch.alertAvailability = projection.alertAvailability;
  }
  return patch;
}

/**
 * Fields derived from the OLD route that must never survive a route identity
 * change (route switch, added stop, reroute, or accepted faster route). They
 * are indexed into / measured against geometry that no longer exists, and
 * would mislead every consumer for one render until the next accepted fix
 * overwrites them. `currentSpeedLimit` belongs here alongside `progress` /
 * `offRoute` / `liveSpeedLimits` — it describes the OLD road, and leaving it
 * in place shows the previous route's regulatory badge against the new one.
 */
const ROUTE_IDENTITY_RESET = {
  progress: null as NavProgress | null,
  offRoute: false,
  liveSpeedLimits: null as (number | null)[] | null,
  approachWayIds: null as Record<number, number> | null,
  landmarkReferences: null as {
    route: Route;
    byStep: Record<number, LandmarkReference>;
  } | null,
  signalsAlong: null as number[] | null,
  signalSpans: [] as { from: number; to: number }[],
  routeCountries: null as RouteCountrySpan[] | null,
  routeTiming: null as RouteTiming | null,
  currentSpeedLimit: null as number | null,
  /**
   * A pending offer was priced against the old route and itinerary. Accepting it
   * later would replace the new route and drop whatever the change introduced,
   * such as a stop that was just added.
   */
  fasterRoute: null as FasterRouteProposal | null,
  fasterRouteSuppressed: false,
};

let nextTransitRequestId = 0;

const INITIAL = {
  journey: null as JourneyIntent | null,
  parkingLeg: false,
  status: "idle" as NavStatus,
  kind: "ground" as NavKind,
  mode: "driving" as TravelMode,
  route: null as Route | null,
  routes: [] as Route[],
  routeSelectionIntent: "automatic" as RouteSelectionIntent,
  routeOptions: DEFAULT_ROUTE_OPTIONS,
  routeProvider: null as string | null,
  roadConditionImpact: null as RoadConditionRouteImpact | null,
  activeRouteIndex: 0,
  destinationWaypoints: [] as LngLat[],
  progress: null,
  offRoute: false,
  weakGps: false,
  coasting: false,
  rerouteFailedNonce: 0,
  fasterRoute: null as FasterRouteProposal | null,
  fasterRouteSuppressed: false,
  cameraMode: "follow" as CameraMode,
  currentSpeedLimit: null,
  liveSpeedLimits: null as (number | null)[] | null,
  approachWayIds: null as Record<number, number> | null,
  landmarkReferences: null as {
    route: Route;
    byStep: Record<number, LandmarkReference>;
  } | null,
  signalsAlong: null as number[] | null,
  signalSpans: [] as { from: number; to: number }[],
  routeCountries: null as RouteCountrySpan[] | null,
  routeTiming: null as RouteTiming | null,
  itinerary: null as TripItinerary | null,
  transitRequestId: null as string | null,
  transitProgress: null as TransitProgress | null,
  transitTickState: null as TransitTickState | null,
  transitCaptures: [] as TransitLegCapture[],
  transitStopAreas: undefined,
  transitRerouteNeeded: false,
  transitReplanOptions: null as TransitReplanOptions | null,
  connectivity: "online" as NavigationConnectivity,
  rerouteUnavailable: false,
  liveDataUnavailable: false,
  failedLiveDataSources: [] as readonly GroundLiveDataSource[],
  transitRefreshUnavailable: false,
  rerouteRetryNonce: 0,
  navigationStartedAtMs: null as number | null,
  navigationOwnerId: undefined as string | null | undefined,
};

/**
 * The native read model, reset separately from {@link INITIAL}.
 *
 * Authority is not part of a navigation session: it is a property of where the
 * page is running. Folding it into the per-session reset would hand the browser
 * engine back its authority the moment a native session ended, inside an app
 * whose whole point is that it never had it.
 */
const NATIVE_READ_MODEL_INITIAL = {
  nativeSessionId: null as string | null,
  nativeRevision: null as number | null,
  nativeRouteFingerprint: null as string | null,
  nativeConfidence: "live" as NativeConfidence,
  permissionMode: null as NativePermissionMode | null,
  alertAvailability: "unknown" as AlertAvailability,
};

/**
 * Guards the browser start actions against a caller that should have used the
 * native adapter.
 *
 * Loud in development so the mistake is found while it is still a mistake;
 * silent-but-refused in production, because a driver mid-trip is not the person
 * to debug it. Returns true when the caller must stop.
 */
function refuseBrowserStart(authority: NavigationAuthority, action: string): boolean {
  if (authority !== "native") return false;
  const message = `${action} was called under native navigation authority; use the native command adapter`;
  if (process.env.NODE_ENV !== "production") throw new Error(message);
  coreLog.error(`[navigationStore] ${message}`);
  return true;
}

type NavigationSet = (
  partial: Partial<NavigationState> | ((state: NavigationState) => Partial<NavigationState>),
) => void;

/**
 * Applies a patch and keeps the road-condition lease timer attached to the
 * assessment the store holds afterwards. A patch that does not mention the
 * assessment leaves both it and its timer alone.
 */
function setHoldingLease(set: NavigationSet, patch: Partial<NavigationState>): void {
  const replacesImpact = "roadConditionImpact" in patch;
  if (replacesImpact) clearRoadConditionLeaseTimer();
  set(patch);
  if (replacesImpact) {
    armRoadConditionLeaseTimer(useNavigationStore.getState().roadConditionImpact);
  }
}

/**
 * The one place a change of route identity is applied. `derive` describes what
 * is new about the route from the current state, or returns null when there is
 * nothing to change; everything that belongs to the previous route is cleared
 * alongside it in a single update.
 */
function transitionRoute(
  set: NavigationSet,
  derive: (current: NavigationState) => Partial<NavigationState> | null,
): void {
  let patch: Partial<NavigationState> | null = null;
  set((current) => {
    patch = derive(current);
    return patch ? { ...ROUTE_IDENTITY_RESET, ...patch } : {};
  });
  const applied = patch as Partial<NavigationState> | null;
  if (applied && "roadConditionImpact" in applied) {
    clearRoadConditionLeaseTimer();
    armRoadConditionLeaseTimer(useNavigationStore.getState().roadConditionImpact);
  }
}

/**
 * Replaces the whole navigation session with a fresh one carrying `derive`'s
 * fields, and moves the road-condition lease timer to whatever assessment the
 * new session holds.
 */
function resetSession(
  set: NavigationSet,
  derive: (current: NavigationState) => Partial<NavigationState> = () => ({}),
): void {
  clearRoadConditionLeaseTimer();
  set((current) => ({ ...INITIAL, ...derive(current) }));
  armRoadConditionLeaseTimer(useNavigationStore.getState().roadConditionImpact);
}

export const useNavigationStore = create<NavigationState>((set, get) => ({
  ...INITIAL,
  ...NATIVE_READ_MODEL_INITIAL,
  navigationAuthority: "browser" as NavigationAuthority,
  voiceEnabled: readBoolPref(VOICE_STORAGE_KEY, true),
  keepScreenOn: readBoolPref(KEEP_SCREEN_ON_STORAGE_KEY, true),

  startGroundNavigation: (route, mode, waypoints, alternatives = [], provider, options) => {
    if (refuseBrowserStart(get().navigationAuthority, "startGroundNavigation")) return;
    const roadConditionImpact =
      expireRoadConditionRouteImpact(options?.roadConditionImpact, Date.now()) ?? null;
    resetSession(set, (current) => ({
      status: "navigating",
      kind: "ground",
      mode,
      route,
      routes: [route, ...alternatives],
      journey: options?.journey ?? null,
      parkingLeg: options?.parkingLeg ?? false,
      routeSelectionIntent: options?.routeIntent ?? "automatic",
      routeOptions: { ...DEFAULT_ROUTE_OPTIONS, ...options?.routeOptions },
      routeProvider: provider ?? null,
      roadConditionImpact,
      activeRouteIndex: 0,
      destinationWaypoints: waypoints,
      navigationStartedAtMs: Date.now(),
      navigationOwnerId: options?.ownerId,
      connectivity: current.connectivity,
      rerouteUnavailable: current.connectivity === "offline",
      liveDataUnavailable:
        current.connectivity === "offline" || roadConditionImpact?.availability === "expired",
    }));
  },
  // Switch the followed route to a shown alternative. The alternatives share the
  // held assessment, so it and its lease timer stay as they are. A reroute in
  // flight was asked for the route being left, so the choice ends it.
  selectRoute: (index) =>
    transitionRoute(set, (s) => {
      const next = s.routes[index];
      if (!next || index === s.activeRouteIndex) return null;
      return {
        route: next,
        activeRouteIndex: index,
        routeSelectionIntent: "userSelected",
        ...(s.status === "rerouting" ? { status: "navigating" as const } : {}),
      };
    }),
  changeStops: (route, waypoints, provider, journey) =>
    transitionRoute(set, (s) => ({
      journey: journey ?? s.journey,
      status: "navigating",
      route,
      routes: [route],
      activeRouteIndex: 0,
      destinationWaypoints: waypoints,
      routeProvider: provider ?? s.routeProvider,
      routeSelectionIntent: "userSelected",
      roadConditionImpact: null,
    })),
  startTransitNavigation: (itinerary, replanOptions, journey) => {
    if (refuseBrowserStart(get().navigationAuthority, "startTransitNavigation")) return;
    resetSession(set, (current) => ({
      status: "navigating",
      kind: "transit",
      transitRequestId: String(++nextTransitRequestId),
      itinerary,
      route: null,
      progress: null,
      transitProgress: null,
      journey: journey ?? null,
      transitReplanOptions: replanOptions ?? null,
      connectivity: current.connectivity,
      liveDataUnavailable: current.connectivity === "offline",
    }));
  },
  applyTransitProgress: (transitProgress) => set({ transitProgress }),
  setTransitCaptures: (transitCaptures) => set({ transitCaptures }),
  repairTransitWalk: (legIndex, route) => {
    const s = get();
    if (
      s.navigationAuthority !== "browser" ||
      s.kind !== "transit" ||
      s.status !== "navigating" ||
      !s.itinerary ||
      s.transitTickState?.currentLegIndex !== legIndex ||
      s.transitTickState.phase !== "walking"
    )
      return false;
    const next = repairTransitWalk(s.itinerary, legIndex, route);
    if (!next) return false;
    set({
      itinerary: next,
      transitTickState: {
        ...s.transitTickState,
        currentWalkStepIndex: 0,
        walkRevision: (s.transitTickState.walkRevision ?? 0) + 1,
        reachedStepEnd: false,
        distanceToNextStepMeters: route.steps[0]?.distance,
        offPlan: false,
      },
    });
    return true;
  },
  applyTransitAction: (action) => {
    const s = get();
    if (
      s.navigationAuthority !== "browser" ||
      !s.itinerary ||
      s.kind !== "transit" ||
      s.status === "idle"
    )
      return false;
    const prepared = prepareTransitProgress(s.itinerary);
    const result = processTransitFix({
      itinerary: s.itinerary,
      captures: s.transitCaptures,
      stopAreas: s.transitStopAreas,
      state: s.transitTickState ?? freshTransitTickState(Date.now(), s.itinerary),
      action,
      nowMs: Date.now(),
      prepared,
      options: {
        itineraryFingerprint: transitItineraryFingerprint(s.itinerary),
        accuracyCapMeters: 100,
      },
    });
    if (result.actionRejected) return false;
    set({
      transitTickState: result.state,
      transitProgress: transitProgressFromTick(result.state, prepared),
      status: result.state.phase === "arrived" ? "arrived" : "navigating",
    });
    return true;
  },
  setTransitRerouteNeeded: (transitRerouteNeeded) => set({ transitRerouteNeeded }),
  replaceItinerary: (itinerary) =>
    set((current) => ({
      itinerary,
      transitRequestId: String(++nextTransitRequestId),
      transitProgress: null,
      transitTickState: null,
      transitCaptures: [],
      transitStopAreas: undefined,
      liveDataUnavailable: current.connectivity === "offline",
      transitRefreshUnavailable: false,
      transitRerouteNeeded: false,
    })),
  updateItinerary: (itinerary) => {
    const s = get();
    const current = s.itinerary;
    const merged = current
      ? mergeTransitRefresh(
          current,
          itinerary,
          s.transitTickState?.currentLegIndex ?? 0,
          s.transitTickState?.walkRevision ?? 0,
        )
      : { itinerary, resetWalk: false, reinstated: false };
    if (!merged) {
      set({ liveDataUnavailable: true, transitRefreshUnavailable: true });
      return;
    }
    set({
      itinerary: merged.itinerary,
      ...(merged.resetWalk && s.transitTickState
        ? {
            transitTickState: {
              ...s.transitTickState,
              currentWalkStepIndex: 0,
              reachedStepEnd: false,
              distanceToNextStepMeters: undefined,
              walkRevision: (s.transitTickState.walkRevision ?? 0) + 1,
            },
          }
        : {}),
      ...(merged.reinstated && s.transitTickState
        ? { transitTickState: { ...s.transitTickState, legEnteredAtMs: Date.now() } }
        : {}),
    });
  },
  applyProgress: (progress) => set({ progress }),
  // One publication per accepted fix. A coasted fix omits `coasting` so the
  // ongoing coast survives; a real fix passes false to end it in the same update.
  applyGroundFix: (update) =>
    set((s) => ({
      progress: update.progress,
      weakGps: update.weakGps,
      offRoute: update.offRoute,
      currentSpeedLimit: update.currentSpeedLimit,
      coasting: update.coasting ?? s.coasting,
    })),
  setSpeedLimit: (currentSpeedLimit) => set({ currentSpeedLimit }),
  setLiveSpeedLimits: (liveSpeedLimits) => set({ liveSpeedLimits }),
  setApproachWayIds: (approachWayIds) => set({ approachWayIds }),
  setLandmarkReferences: (landmarkReferences) => set({ landmarkReferences }),
  setSignalEvidence: ({ signalsAlong, signalSpans }) => set({ signalsAlong, signalSpans }),
  setRouteCountries: (routeCountries) => set({ routeCountries }),
  // With the progress, so that no arrival is shown by two different times.
  setRouteTiming: (routeTiming) =>
    set(({ progress, route }) => ({
      routeTiming,
      progress: progress && route ? withRouteTiming(progress, route, routeTiming) : progress,
    })),
  setOffRoute: (offRoute) => set({ offRoute }),
  setWeakGps: (weakGps) => set({ weakGps }),
  setCoasting: (coasting) => set({ coasting }),
  signalRerouteFailed: () => set((s) => ({ rerouteFailedNonce: s.rerouteFailedNonce + 1 })),
  beginReroute: () => set({ status: "rerouting" }),
  // Clear progress: it belongs to the OLD route. Leaving the previous route's
  // (larger) alongMeters in place would mislead every progress consumer for one
  // render against the new, often shorter, geometry until the next fix arrives.
  applyReroute: (route, provider, alternatives, impact, destinationWaypoints) => {
    const roadConditionImpact = expireRoadConditionRouteImpact(impact, Date.now()) ?? null;
    transitionRoute(set, (s) => ({
      status: "navigating",
      route,
      routeProvider: provider ?? s.routeProvider,
      destinationWaypoints: destinationWaypoints ?? s.destinationWaypoints,
      roadConditionImpact,
      routeSelectionIntent: "automatic",
      rerouteUnavailable: false,
      liveDataUnavailable:
        s.connectivity === "offline" || roadConditionImpact?.availability === "expired",
      ...(alternatives && { routes: [route, ...alternatives], activeRouteIndex: 0 }),
    }));
  },
  setConnectivity: (connectivity) =>
    set({
      connectivity,
      ...(connectivity === "offline" && {
        rerouteUnavailable: true,
        liveDataUnavailable: true,
      }),
    }),
  setRerouteUnavailable: (rerouteUnavailable) => set({ rerouteUnavailable }),
  setLiveDataUnavailable: (liveDataUnavailable) => set({ liveDataUnavailable }),
  reportLiveDataSource: (source, ok) =>
    set((current) => {
      const others = current.failedLiveDataSources.filter((failed) => failed !== source);
      const failedLiveDataSources = ok ? others : [...others, source];
      return {
        failedLiveDataSources,
        liveDataUnavailable:
          failedLiveDataSources.length > 0 ||
          current.connectivity === "offline" ||
          current.roadConditionImpact?.availability === "expired",
      };
    }),
  markTransitRefreshUnavailable: (requestId) => {
    const s = get();
    if (
      requestId !== null &&
      s.transitRequestId === requestId &&
      s.navigationAuthority === "browser" &&
      s.kind === "transit" &&
      s.status === "navigating"
    )
      set({ transitRefreshUnavailable: true, liveDataUnavailable: true });
  },
  requestRerouteRetry: () => set((s) => ({ rerouteRetryNonce: s.rerouteRetryNonce + 1 })),
  restoreGroundNavigation: (snapshot) => {
    if (
      snapshot.kind !== "ground" ||
      !["driving", "walking", "cycling", "motorcycle"].includes(snapshot.mode)
    ) {
      throw new Error("only a ground navigation snapshot can be restored");
    }
    const restored = createNavigationSessionSnapshot({
      ownerId: snapshot.ownerId,
      route: snapshot.route,
      routes: snapshot.routes,
      activeRouteIndex: snapshot.activeRouteIndex,
      routeSelectionIntent: snapshot.routeSelectionIntent,
      mode: snapshot.mode,
      journey: snapshot.journey,
      parkingLeg: snapshot.parkingLeg,
      arrivedAtParking: snapshot.arrivedAtParking,
      routeOptions: snapshot.routeOptions,
      routeProvider: snapshot.routeProvider,
      destinationWaypoints: snapshot.destinationWaypoints,
      progress: snapshot.progress,
      packageIds: snapshot.packageIds,
      startedAtMs: snapshot.startedAtMs,
      updatedAtMs: snapshot.updatedAtMs,
      lastKnownPosition: snapshot.lastKnownPosition,
    });
    resetSession(set, (current) => ({
      status: restored.arrivedAtParking ? "arrived" : "navigating",
      kind: "ground",
      mode: restored.mode,
      route: restored.route,
      routes: restored.routes,
      activeRouteIndex: restored.activeRouteIndex,
      routeSelectionIntent: restored.routeSelectionIntent,
      journey: restored.journey,
      parkingLeg: restored.parkingLeg,
      routeOptions: restored.routeOptions,
      routeProvider: restored.routeProvider,
      destinationWaypoints: restored.destinationWaypoints,
      progress: restored.progress,
      navigationStartedAtMs: restored.startedAtMs,
      navigationOwnerId: restored.ownerId,
      connectivity: current.connectivity,
      rerouteUnavailable: current.connectivity === "offline",
      liveDataUnavailable: current.connectivity === "offline",
    }));
  },
  proposeFasterRoute: (fasterRoute) => set({ fasterRoute }),
  acceptFasterRoute: (routeIntent) =>
    transitionRoute(set, (s) => {
      const proposal = s.fasterRoute;
      if (!proposal) return null;
      return {
        status: "navigating",
        route: proposal.route,
        destinationWaypoints: proposal.destinationWaypoints ?? s.destinationWaypoints,
        routes: [proposal.route, ...proposal.alternatives],
        routeProvider: proposal.provider ?? s.routeProvider,
        activeRouteIndex: 0,
        routeSelectionIntent: routeIntent ?? s.routeSelectionIntent,
        roadConditionImpact: null,
      };
    }),
  dismissFasterRoute: () => set({ fasterRoute: null, fasterRouteSuppressed: true }),
  clearFasterRoute: () => set({ fasterRoute: null }),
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
  completeArrival: () =>
    setHoldingLease(set, {
      status: "arrived",
      rerouteUnavailable: false,
      liveDataUnavailable: false,
      transitRefreshUnavailable: false,
      roadConditionImpact: null,
    }),
  stopNavigation: () => resetSession(set, (current) => ({ connectivity: current.connectivity })),
  hydrate: () =>
    set({
      voiceEnabled: readBoolPref(VOICE_STORAGE_KEY, true),
      keepScreenOn: readBoolPref(KEEP_SCREEN_ON_STORAGE_KEY, true),
    }),

  applyNativeFullSnapshot: (projection) => {
    const current = get();
    const sameSession = current.nativeSessionId === projection.sessionId;
    if (
      sameSession &&
      current.nativeRevision === projection.revision &&
      current.nativeRouteFingerprint === projection.fingerprint
    ) {
      // OS receipts change independently of the durable navigation revision.
      // A fresh full snapshot can correct just this field after recovery.
      if (
        current.kind === "transit" &&
        projection.kind === "transit" &&
        projection.alertAvailability !== undefined &&
        projection.alertAvailability !== current.alertAvailability
      ) {
        set({ alertAvailability: projection.alertAvailability });
        return "applied";
      }
      return "duplicate";
    }
    // A full snapshot replaces whatever browser read model a stale session
    // left behind. What the driver did on the page during this trip stays:
    // native does not know of it.
    const patch = nativeStatePatch(projection);
    const kept = sameSession && {
      cameraMode: current.cameraMode,
      fasterRouteSuppressed: current.fasterRouteSuppressed,
    };
    resetSession(set, () => ({ ...kept, ...patch }));
    return "applied";
  },

  applyNativeDelta: (projection) => {
    const current = get();
    if (current.nativeRevision === null || current.nativeSessionId !== projection.sessionId) {
      return "needs-full-snapshot";
    }
    if (current.nativeRouteFingerprint !== projection.fingerprint) return "needs-full-snapshot";
    if (projection.revision === current.nativeRevision) return "duplicate";
    if (projection.revision < current.nativeRevision) return "stale";
    const base = projection.baseRevision ?? projection.revision - 1;
    // A missed update is a moment of staleness; an invented one is a puck on the
    // wrong road.
    if (base !== current.nativeRevision) return "needs-full-snapshot";
    setHoldingLease(set, nativeStatePatch(projection));
    return "applied";
  },

  clearNativeReadModel: () =>
    resetSession(set, (current) => ({
      ...NATIVE_READ_MODEL_INITIAL,
      connectivity: current.connectivity,
      // Authority describes where the page is running, not what it is doing, so
      // ending a session does not hand the browser engine the wheel.
      navigationAuthority: current.navigationAuthority,
    })),
}));

let roadConditionLeaseTimer: ReturnType<typeof setTimeout> | null = null;

function clearRoadConditionLeaseTimer(): void {
  if (roadConditionLeaseTimer !== null) clearTimeout(roadConditionLeaseTimer);
  roadConditionLeaseTimer = null;
}

function armRoadConditionLeaseTimer(impact: RoadConditionRouteImpact | null): void {
  if (impact?.availability !== "current") return;
  const deadline = impact.validUntil ? Date.parse(impact.validUntil) : NaN;
  const delay = Number.isFinite(deadline) ? Math.max(0, deadline - Date.now()) : 0;
  roadConditionLeaseTimer = setTimeout(() => {
    roadConditionLeaseTimer = null;
    useNavigationStore.setState((state) => {
      if (
        state.roadConditionImpact?.availability !== "current" ||
        state.roadConditionImpact.evaluatedAt !== impact.evaluatedAt ||
        state.roadConditionImpact.validUntil !== impact.validUntil
      ) {
        return {};
      }
      return {
        roadConditionImpact:
          expireRoadConditionRouteImpact(state.roadConditionImpact, Date.now()) ?? null,
        liveDataUnavailable: true,
      };
    });
  }, delay);
}

/**
 * Declares that this page is inside the installed shell.
 *
 * Called before any handshake completes: the browser engine must be refused
 * during negotiation too, not merely once negotiation has failed.
 */
export function setNavigationAuthority(navigationAuthority: NavigationAuthority): void {
  useNavigationStore.setState({ navigationAuthority });
}
