import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { create } from "zustand";
import { type TransitPlanQuery, transitPlanQueryKey } from "../api/transit";
import {
  rankItineraries,
  TRANSIT_PREFER_MOTIS_MODES,
  TRANSIT_PREFER_OPTIONS,
  type TransitAccessMode,
  type TransitPreferKey,
  type TransitRoutePreference,
} from "../constants/transit";
import { getStorage } from "../platform/storage";
import { STORAGE_KEYS } from "../platform/storageKeys";
import {
  type BikeHillPreference,
  type BikeProfile,
  isBikeHillPreference,
  isBikeProfile,
  isBikeSpeedKmh,
} from "../routing/bicycleOptions";
import { type JourneyDraft, MAX_DIRECTIONS_WAYPOINTS } from "../routing/journeyIntent";
import { isValidWaypointOrder } from "../routing/waypointOrder";
import type { ResolvedTravelPlan } from "../travel-plans/resolve";
import type { LngLat } from "../types/geometry";
import { coordinateId } from "../types/placeIds";
import type { EvDirectionsRequest, TravelMode, Waypoint, WaypointSchedule } from "../types/routing";
import { isTimedGroundMode } from "../utils/timedGroundMode";
import { transitItineraryKey } from "../utils/transitItineraryKey";

// Route-avoidance defaults persist so a chosen preference (also editable in the
// nav settings screen) applies to every route rather than resetting each session.
const AVOID_HIGHWAYS_STORAGE_KEY = STORAGE_KEYS.avoidHighways.key;
const AVOID_TOLLS_STORAGE_KEY = STORAGE_KEYS.avoidTolls.key;
const AVOID_FERRIES_STORAGE_KEY = STORAGE_KEYS.avoidFerries.key;
const BIKE_PROFILE_STORAGE_KEY = STORAGE_KEYS.bikeProfile.key;
const BIKE_HILL_PREFERENCE_STORAGE_KEY = STORAGE_KEYS.bikeHillPreference.key;
const BIKE_PREFER_QUIET_ROADS_STORAGE_KEY = STORAGE_KEYS.bikePreferQuietRoads.key;
const BIKE_PREFER_SMOOTH_SURFACES_STORAGE_KEY = STORAGE_KEYS.bikePreferSmoothSurfaces.key;
const BIKE_SPEED_KMH_STORAGE_KEY = STORAGE_KEYS.bikeSpeedKmh.key;

function readBool(key: string): boolean {
  return getStorage().getString(key) === "true";
}

function readRoutePrefs() {
  const storage = getStorage(),
    profile = storage.getString(BIKE_PROFILE_STORAGE_KEY),
    hills = storage.getString(BIKE_HILL_PREFERENCE_STORAGE_KEY),
    speed = Number(storage.getString(BIKE_SPEED_KMH_STORAGE_KEY));
  return {
    avoidHighways: readBool(AVOID_HIGHWAYS_STORAGE_KEY),
    avoidTolls: readBool(AVOID_TOLLS_STORAGE_KEY),
    avoidFerries: readBool(AVOID_FERRIES_STORAGE_KEY),
    bikeProfile: isBikeProfile(profile) ? profile : ("trekking" as const),
    bikeHillPreference: isBikeHillPreference(hills) ? hills : ("default" as const),
    bikePreferQuietRoads: readBool(BIKE_PREFER_QUIET_ROADS_STORAGE_KEY),
    bikePreferSmoothSurfaces: readBool(BIKE_PREFER_SMOOTH_SURFACES_STORAGE_KEY),
    bikeSpeedKmh: isBikeSpeedKmh(speed) ? speed : undefined,
  };
}
let waypointCounter = 0;
function newWaypointId(): string {
  return `wp_${++waypointCounter}_${Date.now()}`;
}

function deriveTypes(wps: Waypoint[]): Waypoint[] {
  return wps.map((wp, i) => ({
    ...wp,
    type: i === 0 ? "origin" : i === wps.length - 1 ? "destination" : "waypoint",
  }));
}

function makeEmptyWaypoint(): Waypoint {
  return { id: newWaypointId(), coords: null, label: "", type: "waypoint" };
}

/** Origin, destination and stops together; routing requests are bounded by this. */
export { MAX_DIRECTIONS_WAYPOINTS };

/**
 * The selected alternative within an answer of `routeCount` routes: a refreshed
 * answer can bring fewer alternatives than the one the selection was made in,
 * and then its first route is the one shown and followed.
 */
export function selectedRouteIndex(activeRouteIndex: number, routeCount: number): number {
  return Number.isInteger(activeRouteIndex) &&
    activeRouteIndex >= 0 &&
    activeRouteIndex < routeCount
    ? activeRouteIndex
    : 0;
}

function hasWindow(schedule: WaypointSchedule | undefined): boolean {
  return (
    schedule !== undefined &&
    (schedule.departAfter !== undefined ||
      schedule.arriveBy !== undefined ||
      schedule.fixedAt !== undefined)
  );
}

export interface PendingTransitSelection {
  requestKey: string;
  itineraryKey: string;
}

export interface DirectionsState {
  isOpen: boolean;
  waypoints: Waypoint[];
  /**
   * Active travel mode. ROUTING BOUNDARY: `driving`/`walking`/`cycling` are
   * served by the street-routing orchestrator (`integrations/routing/*` →
   * OSRM/Valhalla); `transit` is served by the transit orchestrator
   * (`integrations/transit/*` → MOTIS). These paths share no code or types.
   * MOTIS street routing must only ever reach the app inside transit
   * `TripLeg` access legs (intermodal first/last-mile), never wire MOTIS into
   * the `/directions` chain.
   */
  mode: TravelMode;
  /**
   * EV trip-planning mode. Deliberately NOT folded into `mode`: `"ev"` is not
   * a `TravelMode` (that would ripple through the transit/flying guards in
   * `parseTravelMode` and every routing engine). Toggling EV mode leaves
   * `mode` at `"driving"` so the map/base plumbing still sees a driving route;
   * `DirectionsPanelContent` branches on `isEvMode` to swap in the EV panel
   * and call `useEvDirections` instead of `useDirections`.
   */
  isEvMode: boolean;
  /**
   * Trip-level time selection, shared by the ground and transit flows. It lives
   * here rather than in the panel because the map's independent directions
   * query has to build the same request, otherwise the two split the cache and
   * draw different routes.
   */
  timeMode: "now" | "depart" | "arrive";
  tripTime: Date | null;
  /** Transient (not persisted) current battery state of charge, 0–100. */
  evSocStartPct: number;
  /** Transient (not persisted) minimum arrival-reserve state of charge, 0–100. */
  evSocArrivalMinPct: number;
  /** Transient (not persisted) outside temperature in °C; null leaves the planner's default. */
  evAmbientTempC: number | null;
  /** The restricted request the driver chose to retry, shared by the panel and map. */
  evNetworkRetry: EvDirectionsRequest | null;
  activeRouteIndex: number;
  avoidHighways: boolean;
  avoidTolls: boolean;
  avoidFerries: boolean;
  /**
   * The routing integration a ground route is pinned to after a failed or
   * empty answer offered another engine. Any change to the trip releases it.
   */
  routingProvider: string | null;
  setRoutingProvider: (integrationId: string | null) => void;
  transitItineraries: TripItinerary[];
  /** Chosen legs across all segments, for map display only. */
  transitChainPreview: Pick<TripItinerary, "legs"> | null;
  transitTimeMode: "now" | "depart" | "arrive";
  transitSelection: TransitPlanQuery | null;
  pendingTransitSelection: PendingTransitSelection | null;
  openTransitSelection: (result: ResolvedTravelPlan) => boolean;
  completeTransitSelection: (expected: PendingTransitSelection) => boolean;
  cancelTransitSelection: (expected: PendingTransitSelection) => boolean;
  setTransitTimeMode: (mode: "now" | "depart" | "arrive") => void;
  activeItineraryIndex: number;
  transitDepartureTime: "now" | Date;
  transitArrivalTime: Date | null;
  /** "Prefer" column: transit modes to allow-list (empty = all modes). */
  transitPreferredModes: TransitPreferKey[];
  /** "Routes" column: single-select route optimisation. */
  transitRoutePreference: TransitRoutePreference;
  /** First/last-mile access mode for intermodal transit (walk/bike/car). */
  transitAccessMode: TransitAccessMode;
  wheelchairRequired: boolean;
  maxTransfers: number | null;
  transferBuffer: "standard" | "relaxed" | "extra";
  requireBikeTransport: boolean;
  bikeHillPreference: BikeHillPreference;
  bikeProfile: BikeProfile;
  bikePreferQuietRoads: boolean;
  bikePreferSmoothSurfaces: boolean;
  bikeSpeedKmh: number | undefined;
  /** Germany-only: restrict transit to Deutschlandticket-covered services. */
  deutschlandticketOnly: boolean;

  // Actions
  openJourney: (journey: JourneyDraft) => void;
  open: () => void;
  close: () => void;
  setWaypoint: (
    index: number,
    coords: LngLat | null,
    label: string,
    place?: Waypoint["place"],
  ) => void;
  addWaypoint: (afterIndex: number) => void;
  /**
   * Insert a filled stop before `index` (between the origin and destination).
   * False, with nothing changed, at the waypoint cap or for an index outside
   * the itinerary's interior.
   */
  insertWaypoint: (
    index: number,
    coords: LngLat,
    label: string,
    place?: Waypoint["place"],
  ) => boolean;
  removeWaypoint: (index: number) => void;
  reorderWaypoints: (fromIndex: number, toIndex: number) => void;
  reverseWaypoints: () => void;
  setMode: (mode: TravelMode) => void;
  /** Toggle EV trip-planning mode. Turning it on forces `mode` back to `"driving"`. */
  setEvMode: (on: boolean) => void;
  setTimeMode: (mode: "now" | "depart" | "arrive") => void;
  setTripTime: (t: Date | null) => void;
  /** `null` clears the waypoint's constraints entirely. */
  setWaypointSchedule: (index: number, schedule: WaypointSchedule | null) => void;
  /**
   * Reorder waypoints by original index, moving each waypoint object whole so
   * its schedule travels with it. Returns false (leaving the order untouched)
   * for an invalid order or when reordering could break an appointment.
   */
  applyWaypointOrder: (order: number[]) => boolean;
  /** Any waypoint carries `departAfter`, `arriveBy` or `fixedAt`. */
  hasScheduleConstraints: () => boolean;
  setEvSocStartPct: (v: number) => void;
  setEvSocArrivalMinPct: (v: number) => void;
  setEvAmbientTempC: (v: number | null) => void;
  setEvNetworkRetry: (request: EvDirectionsRequest | null) => void;
  setActiveRouteIndex: (index: number) => void;
  setAvoidHighways: (v: boolean) => void;
  setAvoidTolls: (v: boolean) => void;
  setAvoidFerries: (v: boolean) => void;
  /** Re-read the persisted route-avoidance defaults (storage may configure late). */
  hydrateRoutePrefs: () => void;
  /** Saved defaults while a link temporarily overrides the active route. */
  linkedRouteDefaults: ReturnType<typeof readRoutePrefs> | null;
  setTransitItineraries: (items: TripItinerary[], requestKey?: string) => void;
  /** Puts a newer answer in the place of a listed itinerary. The chosen one stays chosen. */
  updateTransitItinerary: (listed: TripItinerary, updated: TripItinerary) => void;
  setActiveItineraryIndex: (i: number) => void;
  setTransitDepartureTime: (t: "now" | Date) => void;
  setTransitArrivalTime: (t: Date | null) => void;
  toggleTransitPreferredMode: (key: TransitPreferKey) => void;
  setTransitRoutePreference: (p: TransitRoutePreference) => void;
  setTransitAccessMode: (m: TransitAccessMode) => void;
  setWheelchairRequired: (v: boolean) => void;
  setMaxTransfers: (v: number | null) => void;
  setTransferBuffer: (v: "standard" | "relaxed" | "extra") => void;
  setRequireBikeTransport: (v: boolean) => void;
  setBikeHillPreference: (v: BikeHillPreference) => void;
  setBikeProfile: (v: BikeProfile) => void;
  setBikePreferQuietRoads: (v: boolean) => void;
  setBikePreferSmoothSurfaces: (v: boolean) => void;
  setBikeSpeedKmh: (v: number | undefined) => void;
  setDeutschlandticketOnly: (v: boolean) => void;
}

function initialWaypoints(): Waypoint[] {
  return deriveTypes([
    { id: newWaypointId(), coords: null, label: "", type: "origin" },
    { id: newWaypointId(), coords: null, label: "", type: "destination" },
  ]);
}

/** Whether a request value is unchanged: a time picker hands over a new Date for the same time. */
function sameRequestValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return Object.is(a, b);
}

export const useDirectionsStore = create<DirectionsState>((set, get) => {
  const initWps = initialWaypoints();
  // A route edit releases an exact provider reference and an unconsumed handoff.
  const routingKeys = new Set([
    "waypoints",
    "mode",
    "isEvMode",
    "timeMode",
    "tripTime",
    "transitTimeMode",
    "transitDepartureTime",
    "transitArrivalTime",
    "transitPreferredModes",
    "transitRoutePreference",
    "transitAccessMode",
    "wheelchairRequired",
    "maxTransfers",
    "transferBuffer",
    "requireBikeTransport",
    "bikeHillPreference",
    "deutschlandticketOnly",
  ]);
  const pinnedRequestKeys = new Set([
    ...routingKeys,
    "avoidHighways",
    "avoidTolls",
    "avoidFerries",
    "bikeProfile",
    "bikePreferQuietRoads",
    "bikePreferSmoothSurfaces",
    "bikeSpeedKmh",
  ]);
  // Everything a ground route request is built from. The selected alternative
  // indexes one answer, so changing any of these makes it point into another.
  const groundRouteKeys = new Set([
    "waypoints",
    "mode",
    "isEvMode",
    "timeMode",
    "tripTime",
    "avoidHighways",
    "avoidTolls",
    "avoidFerries",
    "bikeProfile",
    "bikeHillPreference",
    "bikePreferQuietRoads",
    "bikePreferSmoothSurfaces",
    "bikeSpeedKmh",
    "evSocStartPct",
    "evSocArrivalMinPct",
    "evAmbientTempC",
    "evNetworkRetry",
  ]);
  const tripTimeKeys = new Set(["timeMode", "tripTime"]);
  const update = (patch: Partial<DirectionsState>) => {
    const current = get();
    const release =
      (current.pendingTransitSelection || current.transitSelection) &&
      Object.keys(patch).some((key) => routingKeys.has(key));
    // A walk or a bike ride takes the same way at any hour, so its route stays.
    const routeEdits = Object.entries(patch).filter(
      ([key]) => !tripTimeKeys.has(key) || isTimedGroundMode(current.mode),
    );
    const unpin =
      current.routingProvider !== null && routeEdits.some(([key]) => pinnedRequestKeys.has(key));
    const routeChanged = routeEdits.some(
      ([key, value]) =>
        groundRouteKeys.has(key) && !sameRequestValue(current[key as keyof DirectionsState], value),
    );
    set({
      ...patch,
      ...(release && {
        pendingTransitSelection: null,
        transitSelection: null,
        transitItineraries: [],
        activeItineraryIndex: 0,
      }),
      ...(unpin && { routingProvider: null }),
      ...(routeChanged && !("activeRouteIndex" in patch) && { activeRouteIndex: 0 }),
      ...(routeChanged &&
        current.evNetworkRetry &&
        !("evNetworkRetry" in patch) && { evNetworkRetry: null }),
    });
  };

  // An explicit edit changes the saved preference as well as this journey.
  const updatePreference = (patch: Partial<DirectionsState>) =>
    update(get().linkedRouteDefaults ? { ...patch, linkedRouteDefaults: readRoutePrefs() } : patch);

  return {
    isOpen: false,
    waypoints: initWps,
    mode: "driving",
    isEvMode: false,
    timeMode: "now" as const,
    tripTime: null,
    evSocStartPct: 80,
    evSocArrivalMinPct: 10,
    evAmbientTempC: null,
    evNetworkRetry: null,
    activeRouteIndex: 0,
    routingProvider: null,
    setRoutingProvider: (routingProvider) => set({ routingProvider, activeRouteIndex: 0 }),
    transitChainPreview: null,
    transitItineraries: [],
    transitTimeMode: "now",
    transitSelection: null,
    pendingTransitSelection: null,
    activeItineraryIndex: 0,
    transitDepartureTime: "now" as const,
    transitArrivalTime: null,
    transitPreferredModes: [],
    transitRoutePreference: "best" as const,
    transitAccessMode: "walk" as const,
    wheelchairRequired: false,
    maxTransfers: null,
    transferBuffer: "standard" as const,
    requireBikeTransport: false,
    ...readRoutePrefs(),
    linkedRouteDefaults: null,
    deutschlandticketOnly: false,

    openTransitSelection: (result) => {
      const params = result.query.params;
      const current = get();
      // This station-to-station handoff uses walking access. Keep a mandatory
      // bike requirement visible in the existing bike session, without dropping it.
      if (params.requireBikeTransport || current.requireBikeTransport) return false;
      if (
        Boolean(params.wheelchairRequired) !== current.wheelchairRequired ||
        Boolean(params.requireBikeTransport) !== current.requireBikeTransport ||
        (params.bikeHillPreference ?? "default") !== "default"
      )
        return false;
      const wanted = new Set(params.modes ?? []);
      const preferred = TRANSIT_PREFER_OPTIONS.filter((key) =>
        TRANSIT_PREFER_MOTIS_MODES[key].every((mode) => wanted.has(mode)),
      );
      const represented = new Set(preferred.flatMap((key) => TRANSIT_PREFER_MOTIS_MODES[key]));
      if (wanted.size && represented.size !== wanted.size) return false;
      if (
        result.query.kind === "search" &&
        ((result.query.params.numItineraries ?? 3) !== 3 ||
          result.query.params.deutschlandticketOnly ||
          result.query.params.preTransitModes?.length ||
          result.query.params.postTransitModes?.length ||
          result.query.params.directModes?.length)
      )
        return false;
      const itineraries = rankItineraries([...result.plan.data.itineraries], "best");
      const index = itineraries.findIndex(
        (item) =>
          transitItineraryKey(item, result.plan.data.provider) === result.selectedItineraryKey,
      );
      const selected = itineraries[index];
      if (!selected) return false;
      const transit = selected.legs.filter((leg) => leg.tripId || leg.route);
      const first = transit[0]?.from,
        last = transit.at(-1)?.to;
      if (!first || !last) return false;
      const anchor =
        result.query.kind === "search"
          ? result.query.params.time
          : new Date(
              Date.parse(result.query.params.reference.legs[0]?.scheduledDeparture ?? "") - 120000,
            ).toISOString();
      const time = new Date(anchor);
      if (!Number.isFinite(time.getTime())) return false;
      set({
        isOpen: true,
        mode: "transit",
        isEvMode: false,
        transitTimeMode: "depart",
        transitDepartureTime: time,
        transitArrivalTime: null,
        transitChainPreview: null,
        transitItineraries: itineraries,
        activeItineraryIndex: index,
        transitPreferredModes: preferred,
        transitRoutePreference: "best",
        transitAccessMode: "walk",
        maxTransfers:
          result.query.kind === "search" ? (result.query.params.maxTransfers ?? null) : null,
        transferBuffer:
          result.query.kind === "search"
            ? (result.query.params.transferBuffer ?? "standard")
            : "standard",
        deutschlandticketOnly: false,
        transitSelection: result.query,
        pendingTransitSelection: {
          requestKey: JSON.stringify(transitPlanQueryKey(result.query)),
          itineraryKey: result.selectedItineraryKey,
        },
      });
      return true;
    },
    completeTransitSelection: (expected) => {
      if (get().pendingTransitSelection !== expected) return false;
      set({ pendingTransitSelection: null });
      return true;
    },
    cancelTransitSelection: (expected) => {
      if (get().pendingTransitSelection !== expected) return false;
      set({
        pendingTransitSelection: null,
        transitSelection: null,
        transitItineraries: [],
        activeItineraryIndex: 0,
      });
      return true;
    },
    setTransitTimeMode: (mode) => update({ transitTimeMode: mode }),
    openJourney: (journey) => {
      get().close();
      const { mode, transit, timeMode = "now", tripTime, waypoints } = journey;
      const time = tripTime ? new Date(tripTime) : null;
      const slots = Math.max(2, Math.min(waypoints.length, MAX_DIRECTIONS_WAYPOINTS));
      update({
        isOpen: true,
        mode,
        isEvMode: journey.isEvMode ?? false,
        waypoints: deriveTypes(
          Array.from({ length: slots }, (_, i) => ({
            ...makeEmptyWaypoint(),
            ...waypoints[i],
            ...(waypoints[i]?.coords &&
              !waypoints[i].label && { label: coordinateId(waypoints[i].coords) }),
          })),
        ),
        linkedRouteDefaults: readRoutePrefs(),
        avoidHighways: journey.avoidHighways ?? false,
        avoidTolls: journey.avoidTolls ?? false,
        avoidFerries: journey.avoidFerries ?? false,
        ...(mode === "cycling" && {
          bikeProfile: journey.bikeProfile ?? "trekking",
          bikeHillPreference: journey.bikeHillPreference ?? "default",
          bikePreferQuietRoads: journey.bikePreferQuietRoads ?? false,
          bikePreferSmoothSurfaces: journey.bikePreferSmoothSurfaces ?? false,
          bikeSpeedKmh: journey.bikeSpeedKmh,
        }),
        ...(mode === "transit"
          ? {
              ...transit,
              ...(journey.bikeHillPreference && { bikeHillPreference: journey.bikeHillPreference }),
              transitTimeMode: timeMode,
              transitDepartureTime: timeMode === "depart" && time ? time : "now",
              transitArrivalTime: timeMode === "arrive" ? time : null,
            }
          : { timeMode, tripTime: time }),
      });
    },
    open: () => update({ isOpen: true }),
    close: () => {
      const wps = initialWaypoints();
      update({
        ...get().linkedRouteDefaults,
        linkedRouteDefaults: null,
        isOpen: false,
        waypoints: wps,
        activeRouteIndex: 0,
        isEvMode: false,
        timeMode: "now" as const,
        tripTime: null,
        evSocStartPct: 80,
        evSocArrivalMinPct: 10,
        evAmbientTempC: null,
        evNetworkRetry: null,
        transitChainPreview: null,
        transitItineraries: [],
        activeItineraryIndex: 0,
        transitTimeMode: "now" as const,
        transitSelection: null,
        pendingTransitSelection: null,
        transitDepartureTime: "now" as const,
        transitArrivalTime: null,
        transitPreferredModes: [],
        transitRoutePreference: "best" as const,
        transitAccessMode: "walk" as const,
        wheelchairRequired: false,
        maxTransfers: null,
        transferBuffer: "standard" as const,
        requireBikeTransport: false,

        deutschlandticketOnly: false,
      });
    },

    setWaypoint: (index, coords, label, place) => {
      const wps = [...get().waypoints];
      const current = wps[index];
      if (!current) return;
      const next = { ...current, coords, label, place: coords ? place : undefined };
      // The appointment is a wall-clock time at the stop, even after replacing
      // it. A schedule without a zone is read in its stop's own zone.
      if (
        coords &&
        current.schedule?.timeZone &&
        (current.coords?.[0] !== coords[0] || current.coords?.[1] !== coords[1])
      ) {
        const { timeZone: _previousZone, ...schedule } = current.schedule;
        next.schedule = schedule;
      }
      wps[index] = next;
      update({ waypoints: wps, activeRouteIndex: 0 });
    },

    addWaypoint: (afterIndex) => {
      const wps = [...get().waypoints];
      if (wps.length >= MAX_DIRECTIONS_WAYPOINTS) return;
      const newWp = makeEmptyWaypoint();
      wps.splice(afterIndex + 1, 0, newWp);
      const typed = deriveTypes(wps);
      update({ waypoints: typed, activeRouteIndex: 0 });
    },

    insertWaypoint: (index, coords, label, place) => {
      const wps = [...get().waypoints];
      if (wps.length >= MAX_DIRECTIONS_WAYPOINTS) return false;
      if (!Number.isInteger(index) || index < 1 || index > wps.length - 1) return false;
      wps.splice(index, 0, { ...makeEmptyWaypoint(), coords, label, place });
      update({ waypoints: deriveTypes(wps), activeRouteIndex: 0 });
      return true;
    },

    removeWaypoint: (index) => {
      const wps = [...get().waypoints];
      if (wps.length <= 2) return;
      wps.splice(index, 1);
      const typed = deriveTypes(wps);
      update({ waypoints: typed, activeRouteIndex: 0 });
    },

    reorderWaypoints: (fromIndex, toIndex) => {
      const wps = [...get().waypoints];
      const [moved] = wps.splice(fromIndex, 1);
      if (!moved) return;
      wps.splice(toIndex, 0, moved);
      const typed = deriveTypes(wps);
      update({ waypoints: typed, activeRouteIndex: 0 });
    },

    reverseWaypoints: () => {
      const wps = [...get().waypoints].reverse();
      const typed = deriveTypes(wps);
      update({ waypoints: typed, activeRouteIndex: 0 });
    },

    setMode: (mode) => update({ mode, activeRouteIndex: 0, isEvMode: false }),
    setEvMode: (isEvMode) => {
      if (!isEvMode) {
        update({ isEvMode });
        return;
      }
      // EV re-routing only supports origin + destination (see ev-plan.ts):
      // drop any intermediate waypoints picked up before switching into EV mode.
      const wps = get().waypoints;
      const origin = wps[0];
      const destination = wps.at(-1);
      const trimmed =
        wps.length > 2 && origin && destination ? deriveTypes([origin, destination]) : wps;
      update({
        // The EV planner only supports departure times.
        ...(get().timeMode === "arrive" ? { timeMode: "now" as const, tripTime: null } : {}),
        waypoints: trimmed,
        isEvMode,
        mode: "driving",
        activeRouteIndex: 0,
        evNetworkRetry: null,
      });
    },
    setEvSocStartPct: (evSocStartPct) => update({ evSocStartPct }),
    setEvSocArrivalMinPct: (evSocArrivalMinPct) => update({ evSocArrivalMinPct }),
    setEvAmbientTempC: (evAmbientTempC) => update({ evAmbientTempC }),
    setEvNetworkRetry: (evNetworkRetry) => update({ evNetworkRetry }),
    setTimeMode: (timeMode) =>
      update(timeMode === "now" ? { timeMode, tripTime: null } : { timeMode }),
    setTripTime: (tripTime) => update({ tripTime }),

    setWaypointSchedule: (index, schedule) => {
      const next = [...get().waypoints];
      const current = next[index];
      if (!current) return;
      const { schedule: _previous, ...rest } = current;
      next[index] = schedule === null ? rest : { ...rest, schedule };
      update({ waypoints: next, activeRouteIndex: 0 });
    },

    applyWaypointOrder: (order) => {
      const wps = get().waypoints;
      if (!isValidWaypointOrder(order, wps.length)) return false;
      if (wps.some((wp) => hasWindow(wp.schedule))) return false;
      const reordered = order.flatMap((index) => {
        const waypoint = wps[index];
        return waypoint ? [waypoint] : [];
      });
      if (reordered.length !== order.length) return false;
      // The same trip keeps its chosen routing engine.
      if (reordered.every((wp, index) => wp === wps[index])) return true;
      update({ waypoints: deriveTypes(reordered), activeRouteIndex: 0 });
      return true;
    },

    hasScheduleConstraints: () => get().waypoints.some((wp) => hasWindow(wp.schedule)),

    setActiveRouteIndex: (activeRouteIndex) => update({ activeRouteIndex }),
    setAvoidHighways: (avoidHighways) => {
      getStorage().setString(AVOID_HIGHWAYS_STORAGE_KEY, String(avoidHighways));
      updatePreference({ avoidHighways });
    },
    setAvoidTolls: (avoidTolls) => {
      getStorage().setString(AVOID_TOLLS_STORAGE_KEY, String(avoidTolls));
      updatePreference({ avoidTolls });
    },
    setAvoidFerries: (avoidFerries) => {
      getStorage().setString(AVOID_FERRIES_STORAGE_KEY, String(avoidFerries));
      updatePreference({ avoidFerries });
    },
    hydrateRoutePrefs: () => {
      const defaults = readRoutePrefs();
      if (get().linkedRouteDefaults) set({ linkedRouteDefaults: defaults });
      else update(defaults);
    },
    setTransitItineraries: (transitItineraries, requestKey) => {
      if (get().pendingTransitSelection && get().pendingTransitSelection?.requestKey !== requestKey)
        return;
      update({ transitItineraries, activeItineraryIndex: 0 });
    },
    updateTransitItinerary: (listed, updated) =>
      update({
        transitItineraries: get().transitItineraries.map((item) =>
          item === listed ? updated : item,
        ),
      }),
    setActiveItineraryIndex: (activeItineraryIndex) => update({ activeItineraryIndex }),
    setTransitDepartureTime: (transitDepartureTime) => update({ transitDepartureTime }),
    setTransitArrivalTime: (transitArrivalTime) => update({ transitArrivalTime }),
    toggleTransitPreferredMode: (key) => {
      const current = get().transitPreferredModes;
      const next = current.includes(key) ? current.filter((k) => k !== key) : [...current, key];
      update({ transitPreferredModes: next, activeItineraryIndex: 0 });
    },
    setTransitRoutePreference: (transitRoutePreference) =>
      update({ transitRoutePreference, activeItineraryIndex: 0 }),
    setTransitAccessMode: (transitAccessMode) =>
      update({
        transitAccessMode,
        activeItineraryIndex: 0,
        ...(transitAccessMode !== "bike" ? { requireBikeTransport: false } : {}),
      }),
    setWheelchairRequired: (wheelchairRequired) =>
      update({ wheelchairRequired, activeItineraryIndex: 0 }),
    setMaxTransfers: (maxTransfers) => update({ maxTransfers, activeItineraryIndex: 0 }),
    setTransferBuffer: (transferBuffer) => update({ transferBuffer, activeItineraryIndex: 0 }),
    setRequireBikeTransport: (requireBikeTransport) =>
      update({ requireBikeTransport, activeItineraryIndex: 0 }),
    setBikeHillPreference: (bikeHillPreference) => {
      getStorage().setString(BIKE_HILL_PREFERENCE_STORAGE_KEY, bikeHillPreference);
      updatePreference({ bikeHillPreference, activeItineraryIndex: 0, activeRouteIndex: 0 });
    },
    setBikeProfile: (bikeProfile) => {
      getStorage().setString(BIKE_PROFILE_STORAGE_KEY, bikeProfile);
      updatePreference({ bikeProfile, activeRouteIndex: 0 });
    },
    setBikePreferQuietRoads: (bikePreferQuietRoads) => {
      getStorage().setString(BIKE_PREFER_QUIET_ROADS_STORAGE_KEY, String(bikePreferQuietRoads));
      updatePreference({ bikePreferQuietRoads, activeRouteIndex: 0 });
    },
    setBikePreferSmoothSurfaces: (bikePreferSmoothSurfaces) => {
      getStorage().setString(
        BIKE_PREFER_SMOOTH_SURFACES_STORAGE_KEY,
        String(bikePreferSmoothSurfaces),
      );
      updatePreference({ bikePreferSmoothSurfaces, activeRouteIndex: 0 });
    },
    setBikeSpeedKmh: (bikeSpeedKmh) => {
      if (bikeSpeedKmh !== undefined && !isBikeSpeedKmh(bikeSpeedKmh)) return;
      if (bikeSpeedKmh === undefined) getStorage().remove(BIKE_SPEED_KMH_STORAGE_KEY);
      else getStorage().setString(BIKE_SPEED_KMH_STORAGE_KEY, String(bikeSpeedKmh));
      updatePreference({ bikeSpeedKmh, activeRouteIndex: 0 });
    },
    setDeutschlandticketOnly: (deutschlandticketOnly) =>
      update({ deutschlandticketOnly, activeItineraryIndex: 0 }),
  };
});
