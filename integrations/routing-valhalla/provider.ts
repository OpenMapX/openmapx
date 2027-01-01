import { randomUUID } from "node:crypto";
import type {
  DirectionsResult,
  Route,
  RouteLeg,
  RouteStep,
  RoutingTrafficProof,
  TravelMode,
} from "@openmapx/core";
import { decodePolyline, isValidWaypointOrder, parseEngineJson } from "@openmapx/core";
import {
  type HttpClient,
  isStadiaValhalla,
  RouteTooFarError,
} from "@openmapx/integration-framework";
import type {
  IsochroneResult,
  IsochroneTravelMode,
  ManeuverLane,
  ManeuverSign,
  MatchEdge,
  MatchOptions,
  MatchPoint,
  MatchResult,
  MatchTracePoint,
  RoutingOptions,
  RoutingProvider,
} from "@openmapx/provider-kit/routing";
import { drivingSideIn } from "./driving-side.js";
import { correctGermanGuidance } from "./german-guidance.js";
import { requestValhallaIsochrone } from "./isochrone.js";
import { type CoverageTraceResponse, traceRouteCoverage } from "./live-coverage.js";
import { viaSummaries } from "./route-names.js";
import { readTrafficProof } from "./traffic-proof.js";
import {
  sanitizeValhallaExclusions,
  type LngLat as ValhallaLngLat,
} from "./valhalla-exclusions.js";
import {
  composeWalkingSteps,
  type LocatedEdge,
  type NameLookup,
  nameLookups,
  nameStretches,
  nearestStreetName,
  planWalkingLeg,
  type WalkEdge,
} from "./walking-guidance.js";

/** One generation's Valhalla configuration, resolved during setup. */
export interface ValhallaSettings {
  url: string;
  /** Key appended to requests (e.g. Stadia Maps); undefined for key-less instances. */
  apiKey?: string;
  authenticated?: boolean;
  hostedPost?: (
    body: string,
    signal?: AbortSignal,
    beforeDispatch?: (signal: AbortSignal) => Promise<void>,
  ) => Promise<{ body: string; status: number }>;
  /**
   * Master switch for the traffic-aware request additions. The operator can
   * turn it off if bidirectional route choice regresses somewhere.
   */
  bidirectionalAlternates: boolean;
}

/**
 * Manifest sourceId of the endpoint that answers requests, so a route credits
 * Stadia Maps only when Stadia actually computed it.
 */
export function valhallaSourceIds(url: string): string[] {
  return [isStadiaValhalla(url) ? "stadia-maps" : "valhalla"];
}

/** A non-2xx Valhalla answer, with the engine's own error code when its body names one. */
export class ValhallaHttpError extends Error {
  constructor(
    readonly status: number,
    readonly errorCode: number | undefined,
    label: string,
    detail: string | undefined,
  ) {
    super(`${label} ${status}${detail ? `: ${detail}` : ""}`);
    this.name = "ValhallaHttpError";
  }
}

/** Valhalla answers a few MiB for long routes with elevation and alternates. */
const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

/** POSTs JSON to one generation's Valhalla instance through the host client. */
interface ValhallaClient {
  post<T>(
    path: string,
    body: Record<string, unknown>,
    timeoutMs: number,
    label: string,
  ): Promise<T>;
  readonly hostedByStadia: boolean;
  readonly bidirectionalAlternates: boolean;
}

/** Valhalla's code for a trip above its distance limit for the mode. */
const TOO_FAR = 154;

/** Valhalla's error code and a bounded copy of its diagnostic body. */
function errorDetail(body: string): { code?: number; detail?: string } {
  const detail = body.replace(/\s+/g, " ").trim().slice(0, 512) || undefined;
  try {
    const parsed = JSON.parse(body) as { error_code?: unknown };
    return {
      ...(typeof parsed.error_code === "number" ? { code: parsed.error_code } : {}),
      detail,
    };
  } catch {
    return { detail };
  }
}

function valhallaClient(http: HttpClient, settings: ValhallaSettings): ValhallaClient {
  const base = settings.url;
  return {
    hostedByStadia: isStadiaValhalla(base),
    bidirectionalAlternates: settings.bidirectionalAlternates,
    async post<T>(path: string, body: Record<string, unknown>, timeoutMs: number, label: string) {
      // Error bodies come back as bounded text, so Valhalla's error code survives.
      if (settings.hostedPost && path !== "/route") throw new Error("Unapproved hosted operation");
      const response = settings.hostedPost
        ? await settings.hostedPost(JSON.stringify(body))
        : await http.postText(`${base}${path}`, JSON.stringify(body), {
            ...(settings.apiKey ? { params: { api_key: settings.apiKey } } : {}),
            headers: { "Content-Type": "application/json" },
            contentTypes: ["application/json"],
            fallbackContentType: "application/json",
            redirect: "error",
            maxBytes: MAX_RESPONSE_BYTES,
            timeoutMs,
          });
      if (response.status < 200 || response.status >= 300) {
        const { code, detail } = errorDetail(response.body);
        if (response.status === 400 && code === TOO_FAR) throw new RouteTooFarError();
        throw new ValhallaHttpError(
          response.status,
          code,
          label,
          settings.authenticated ? undefined : detail,
        );
      }
      return parseEngineJson<T>(response.body);
    },
  };
}

const COSTING_MAP: Record<string, string> = {
  driving: "auto",
  walking: "pedestrian",
  cycling: "bicycle",
  motorcycle: "motorcycle",
};

/** The Valhalla costing for a travel mode; a mode Valhalla cannot route is refused. */
function costingFor(mode: TravelMode): string {
  const costing = COSTING_MAP[mode];
  if (!costing) throw new Error(`Valhalla has no costing for ${mode}`);
  return costing;
}

/**
 * Per-maneuver penalty (seconds) for motorised costings: nudges routes toward
 * fewer turns than Valhalla's turn-happy ~5s default.
 */
const MANEUVER_PENALTY_SECONDS = 10;

const ELEVATION_INTERVAL = 30; // metres between elevation samples
/** Height in metres Valhalla reports for roads its graph has no elevation for. */
const NO_ELEVATION_DATA = -500;
/** Valhalla's production service limit is two alternates (three routes total). */
const REQUESTED_ALTERNATES = 2;

/** A coverage trace is a cheap walk of a known path; a slow one leaves coverage unknown. */
const COVERAGE_TRACE_TIMEOUT_MS = 3_000;

/**
 * Attach live-speed coverage evidence to routes the engine proved against its
 * current traffic write. Coverage is extra evidence: a failed trace leaves it
 * absent and never fails the route.
 */
async function attachTrafficCoverage(
  client: ValhallaClient,
  routes: Route[],
  proof: RoutingTrafficProof,
  costingOptions: Record<string, unknown>,
): Promise<void> {
  const post = (body: Record<string, unknown>) =>
    client.post<CoverageTraceResponse>(
      "/trace_attributes",
      body,
      COVERAGE_TRACE_TIMEOUT_MS,
      "Valhalla coverage trace error",
    );
  const coverage = await Promise.all(
    routes.map((route) =>
      traceRouteCoverage(route, proof, costingOptions, post).catch(() => undefined),
    ),
  );
  routes.forEach((route, index) => {
    const evidence = coverage[index];
    if (evidence) route.trafficCoverage = evidence;
  });
}

/** Walking guidance lookups are refinements: a slow one leaves Valhalla's own steps. */
const WALKING_LOOKUP_TIMEOUT_MS = 4_000;
/** Street-name lookups per request; stretches past this keep no name. */
const MAX_NAME_LOOKUPS = 60;

/** Each edge's use along a leg's own shape, for finding its crosswalks. */
async function walkingEdges(
  client: ValhallaClient,
  shape: string,
): Promise<WalkEdge[] | undefined> {
  const data = await client
    .post<{ edges?: WalkEdge[] }>(
      "/trace_attributes",
      {
        encoded_polyline: shape,
        shape_match: "walk_or_snap",
        costing: "pedestrian",
        ...(!client.hostedByStadia && { costing_options: { pedestrian: { speed_types: [] } } }),
        filters: {
          attributes: ["edge.use", "edge.begin_shape_index", "edge.end_shape_index"],
          action: "include",
        },
      },
      WALKING_LOOKUP_TIMEOUT_MS,
      "Valhalla walking trace error",
    )
    .catch(() => undefined);
  return Array.isArray(data?.edges) ? data.edges : undefined;
}

/** The street nearest each lookup's point, in one `/locate` request. */
async function streetNamesNear(
  client: ValhallaClient,
  lookups: ReadonlyArray<Pick<NameLookup, "field" | "point" | "radius">>,
): Promise<Array<string | undefined>> {
  if (lookups.length === 0) return [];
  const data = await client
    .post<Array<{ edges?: LocatedEdge[] | null }>>(
      "/locate",
      {
        locations: lookups.map(({ point: [lon, lat], radius }) => ({ lon, lat, radius })),
        costing: "pedestrian",
        ...(!client.hostedByStadia && { costing_options: { pedestrian: { speed_types: [] } } }),
        verbose: true,
      },
      WALKING_LOOKUP_TIMEOUT_MS,
      "Valhalla locate error",
    )
    .catch(() => undefined);
  return lookups.map((lookup, i) =>
    Array.isArray(data) ? nearestStreetName(data[i]?.edges, lookup) : undefined,
  );
}

/**
 * Rewrite walking steps so they name streets and crossings instead of "the
 * walkway" (see walking-guidance.ts). `routes[i]` came from `trips[i]`.
 */
async function refineWalkingRoutes(
  client: ValhallaClient,
  routes: Route[],
  trips: ValhallaTrip[],
  lang: string | undefined,
): Promise<void> {
  const legs = trips.flatMap((trip, r) =>
    trip.legs.flatMap((leg, l) => {
      const routeLeg = routes[r]?.legs[l];
      return routeLeg && routeLeg.steps.length === leg.maneuvers.length ? [{ leg, routeLeg }] : [];
    }),
  );
  const plans = await Promise.all(
    legs.map(async ({ leg, routeLeg }) => ({
      routeLeg,
      plan: planWalkingLeg(
        leg.maneuvers,
        routeLeg.steps,
        routeLeg.geometry,
        await walkingEdges(client, leg.shape),
      ),
    })),
  );
  const lookups = plans
    .flatMap(({ plan }, p) => nameLookups(plan).map((lookup) => ({ p, ...lookup })))
    .slice(0, MAX_NAME_LOOKUPS);
  const names = await streetNamesNear(client, lookups);
  plans.forEach(({ plan, routeLeg: leg }, p) => {
    nameStretches(
      plan,
      lookups.flatMap((lookup, i) => (lookup.p === p ? [{ ...lookup, name: names[i] }] : [])),
    );
    leg.steps = composeWalkingSteps(plan, lang);
    [leg.summary] = viaSummaries([leg], lang);
  });
  for (const route of routes) route.steps = route.legs.flatMap((leg) => leg.steps);
}

function summarizeRoutes(routes: Route[], lang: string | undefined): void {
  const summaries = viaSummaries(routes, lang);
  routes.forEach((route, i) => {
    route.summary = summaries[i];
  });
}

interface ValhallaLaneRaw {
  directions?: number;
  active?: number;
  valid?: number;
}

/** A single signage element on a Valhalla maneuver's `sign`. */
interface ValhallaSignElement {
  text: string;
  consecutive_count?: number;
}

interface ValhallaSign {
  exit_number_elements?: ValhallaSignElement[];
  exit_branch_elements?: ValhallaSignElement[];
  exit_toward_elements?: ValhallaSignElement[];
  exit_name_elements?: ValhallaSignElement[];
}

interface ValhallaManeuver {
  type: number;
  instruction: string;
  length: number; // requested miles or kilometers
  time: number; // seconds
  begin_shape_index: number;
  end_shape_index: number;
  street_names?: string[];
  lanes?: ValhallaLaneRaw[];
  // Voice-optimized phrasings + signage. Present in the standard narrative
  // output; absent on engines/old builds: consumers fall back gracefully.
  verbal_transition_alert_instruction?: string;
  verbal_pre_transition_instruction?: string;
  verbal_post_transition_instruction?: string;
  verbal_succinct_transition_instruction?: string;
  roundabout_exit_count?: number;
  sign?: ValhallaSign;
  /** Serialised only when true: absent (never false) on ramps and unflagged edges. */
  highway?: boolean;
  /** Serialised only when true. A ferry is a maneuver of its own, also where a route starts aboard. */
  ferry?: boolean;
  bearing_before?: number;
  bearing_after?: number;
}

/** A country or region the leg passes, as `admin_crossings` lists them. */
interface ValhallaAdmin {
  country_code?: string;
}

/** Where the leg passes from one listed region into another, by shape index. */
interface ValhallaAdminCrossing {
  from_admin_index: number;
  to_admin_index: number;
  begin_shape_index: number;
  end_shape_index: number;
}

interface ValhallaLeg {
  shape: string; // polyline6 encoded
  summary: {
    length: number;
    time: number;
    /** With `admin_crossings`: the regions the leg lies in, and where it crosses between them. */
    admins?: ValhallaAdmin[];
    admin_crossings?: ValhallaAdminCrossing[];
  };
  maneuvers: ValhallaManeuver[];
  elevation?: number[];
  elevation_interval?: number;
}

interface ValhallaLocation {
  lat: number;
  lon: number;
  original_index?: number;
}

interface ValhallaTrip {
  /**
   * `time_<name>` keys are emitted per requested recosting. We request one named
   * `baseline`; Valhalla sends `null` when a leg could not be recosted.
   */
  summary: {
    length: number;
    time: number;
    time_baseline?: number | null;
    /** Whether any edge of the trip is a toll road. */
    has_toll?: boolean;
  };
  legs: ValhallaLeg[];
  units?: "miles" | "mi" | "kilometers" | "km";
  /** The language of the directions, as it was asked for. */
  language?: string;
  locations?: ValhallaLocation[];
}

interface ValhallaResponse {
  openmapx_traffic_proof?: unknown;
  trip: ValhallaTrip;
  alternates?: Array<{ trip: ValhallaTrip }>;
}

/**
 * Discriminated union mirroring Valhalla's `date_time` shape: type 0 carries
 * no value (engine uses "now"), types 1 and 2 require an explicit wall-clock.
 */
type ValhallaDateTime = { type: 0 } | { type: 1; value: string } | { type: 2; value: string };

/**
 * Build Valhalla's `date_time` object from routing options.
 *
 * Valhalla treats requests without `date_time` as time-agnostic, which means it
 * ignores time-conditional OSM access tags (school zones, restricted hours,
 * ferry schedules). Send `{ type: 0 }` (current departure) by default so
 * these restrictions still apply even without traffic data.
 *
 * Per Valhalla API: type 0 = current depart, 1 = depart at, 2 = arrive by.
 * `value` is `YYYY-MM-DDTHH:mm` in the local time zone of the origin, or of the
 * destination for an arrival time.
 *
 * Throws if both `departAt` and `arriveBy` are set; the API handler also
 * rejects this case with 400, but enforcing it here protects future callers
 * that compose the provider directly.
 */
function buildDateTime(options: RoutingOptions): ValhallaDateTime {
  if (options.arriveBy && options.departAt) {
    throw new Error("departAt and arriveBy are mutually exclusive");
  }
  if (options.arriveBy) return { type: 2, value: options.arriveBy };
  if (options.departAt) return { type: 1, value: options.departAt };
  return { type: 0 };
}

/**
 * Map a Valhalla maneuver type enum to the normalized { type, modifier } shape.
 * Enum values follow Valhalla's documented `maneuver.type` table.
 * Exported for testing.
 */
export function valhallaManeuverType(t: number): { type: string; modifier?: string } {
  switch (t) {
    // 1-3 kStart{,Right,Left}
    case 1:
    case 2:
    case 3:
      return { type: "depart" };
    // 4-6 kDestination{,Right,Left}. The modifier is the side of the road.
    case 4:
      return { type: "arrive" };
    case 5:
      return { type: "arrive", modifier: "right" };
    case 6:
      return { type: "arrive", modifier: "left" };
    // Turns (9-16). NB Valhalla's left family is 14 kSharpLeft, 15 kLeft,
    // 16 kSlightLeft: mirror of the right family, NOT shifted.
    case 9:
      return { type: "turn", modifier: "slight right" };
    case 10:
      return { type: "turn", modifier: "right" };
    case 11:
      return { type: "turn", modifier: "sharp right" };
    case 12: // kUturnRight, only a left U-turn glyph exists, used for both
    case 13: // kUturnLeft
      return { type: "turn", modifier: "uturn" };
    case 14:
      return { type: "turn", modifier: "sharp left" };
    case 15:
      return { type: "turn", modifier: "left" };
    case 16:
      return { type: "turn", modifier: "slight left" };
    // Ramps (18/19) and exits (20/21): a fork off the through road.
    case 18: // kRampRight
    case 20: // kExitRight
      return { type: "fork", modifier: "right" };
    case 19: // kRampLeft
    case 21: // kExitLeft
      return { type: "fork", modifier: "left" };
    // Staying on the current road is distinct from taking a branch. Preserve
    // that distinction so the UI can use a gentle directional arrow and prefer
    // through lanes rather than drawing a fork/exit glyph.
    case 22: // kStayStraight
      return { type: "keep", modifier: "straight" };
    case 23: // kStayRight
      return { type: "keep", modifier: "right" };
    case 24: // kStayLeft
      return { type: "keep", modifier: "left" };
    // Merges (25 kMerge, 37 kMergeRight, 38 kMergeLeft).
    case 25:
    case 37:
    case 38:
      return { type: "merge" };
    // Roundabouts: entering (26) and leaving (27) are distinct maneuvers, named
    // as OSRM names them, so the leaving step is not read as another roundabout.
    case 26:
      return { type: "roundabout" };
    case 27:
      return { type: "exit roundabout" };
    // Pedestrian/indoor: 39 kElevatorEnter, 40 kStepsEnter, 41 kEscalatorEnter.
    // Surface a dedicated glyph (escalator maps to stairs: closest icon) so foot
    // routing shows "take the lift/stairs" instead of a bare straight arrow.
    case 39:
      return { type: "elevator" };
    case 40:
    case 41:
      return { type: "stairs" };
    // Everything else proceeds straight, with no dedicated glyph: kNone (0),
    // kBecomes (7), kContinue (8), kRampStraight (17), ferry (28-29),
    // transit (30-36), and building enter/exit (42-43).
    default:
      return { type: "turn", modifier: "straight" };
  }
}

const VALHALLA_LANE_BITS = [
  [1, "none"],
  [2, "through"],
  [4, "sharp_left"],
  [8, "left"],
  [16, "slight_left"],
  [32, "slight_right"],
  [64, "right"],
  [128, "sharp_right"],
  [256, "reverse"],
  [512, "merge_to_left"],
  [1024, "merge_to_right"],
] as const;

/** Decode Valhalla's lane-direction bitmask. */
function laneDirections(value: ValhallaLaneRaw["directions"]): string[] {
  if (typeof value !== "number" || !Number.isFinite(value)) return [];
  return VALHALLA_LANE_BITS.filter(([bit]) => (value & bit) !== 0).map(([, token]) => token);
}

/** True when a Valhalla lane bitmask is set. */
function laneFlagSet(flag: number | undefined): boolean {
  return typeof flag === "number" && Number.isFinite(flag) && flag > 0;
}

/** The active indication string from a Valhalla lane flag, when it carries one. */
function laneFlagIndication(flag: number | undefined, directions: string[]): string | undefined {
  if (typeof flag === "number") {
    const active = laneDirections(flag);
    return active.find((candidate) => directions.includes(candidate)) ?? active[0];
  }
  return undefined;
}

/** Lane guidance from a Valhalla maneuver, when present. Exported for testing. */
export function valhallaLanes(maneuver: ValhallaManeuver): ManeuverLane[] | undefined {
  if (!maneuver.lanes || maneuver.lanes.length === 0) return undefined;
  // Valhalla serializes nonzero lane states only. Once this maneuver reports
  // guidance, omitted flags on its other lanes represent zero, not unknown.
  const reported = maneuver.lanes.some(
    (lane) => lane.valid !== undefined || lane.active !== undefined,
  );
  const preferredReported = maneuver.lanes.some((lane) => lane.active !== undefined);
  return maneuver.lanes.map((l) => {
    const indications = laneDirections(l.directions);
    const lane: ManeuverLane = {
      indications,
      ...(reported ? { valid: laneFlagSet(l.valid) || laneFlagSet(l.active) } : {}),
      ...(preferredReported ? { preferred: laneFlagSet(l.active) } : {}),
    };
    const active =
      laneFlagIndication(l.active, indications) ?? laneFlagIndication(l.valid, indications);
    if (active) lane.active = active;
    return lane;
  });
}

/** Map a Valhalla maneuver `sign` to the normalized {@link ManeuverSign}. Exported for testing. */
export function valhallaSign(sign: ValhallaSign | undefined): ManeuverSign | undefined {
  if (!sign) return undefined;
  const texts = (els: ValhallaSignElement[] | undefined): string[] | undefined => {
    const list = els?.map((e) => e.text).filter((t): t is string => Boolean(t));
    return list && list.length > 0 ? list : undefined;
  };
  const out: ManeuverSign = {};
  const exitNumbers = texts(sign.exit_number_elements);
  const exitBranches = texts(sign.exit_branch_elements);
  const exitToward = texts(sign.exit_toward_elements);
  const exitNames = texts(sign.exit_name_elements);
  if (exitNumbers) out.exitNumbers = exitNumbers;
  if (exitBranches) out.exitBranches = exitBranches;
  if (exitToward) out.exitToward = exitToward;
  if (exitNames) out.exitNames = exitNames;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * The side traffic keeps to where each maneuver begins: the country the leg
 * starts in until it has crossed into the next. Undefined where Valhalla names
 * no country (an engine without `admin_crossings`).
 */
function maneuverDrivingSides(leg: ValhallaLeg): ("left" | "right" | undefined)[] {
  const admins = leg.summary.admins ?? [];
  const crossings = [...(leg.summary.admin_crossings ?? [])].sort(
    (a, b) => a.begin_shape_index - b.begin_shape_index,
  );
  const startIndex = crossings[0]?.from_admin_index ?? 0;
  return leg.maneuvers.map((m) => {
    let index = startIndex;
    // Past the end of the edge that crosses the border, the leg is in the next country.
    for (const crossing of crossings) {
      if (m.begin_shape_index >= crossing.end_shape_index) index = crossing.to_admin_index;
    }
    return drivingSideIn(admins[index]?.country_code);
  });
}

function transformLeg(
  leg: ValhallaLeg,
  distanceMetresPerUnit: number,
  lang: string | undefined,
): RouteLeg {
  const coords = decodePolyline(leg.shape, 6);
  const sides = maneuverDrivingSides(leg);
  const steps: RouteStep[] = leg.maneuvers.map((m, i) => ({
    instruction: m.instruction,
    distance: m.length * distanceMetresPerUnit,
    duration: m.time,
    coordinates: coords.slice(m.begin_shape_index, m.end_shape_index + 1),
    roadNames: m.street_names?.length ? m.street_names : undefined,
    maneuver: valhallaManeuverType(m.type),
    lanes: valhallaLanes(m),
    verbalAlert: m.verbal_transition_alert_instruction,
    verbalPre: m.verbal_pre_transition_instruction,
    verbalPost: m.verbal_post_transition_instruction,
    verbalSuccinct: m.verbal_succinct_transition_instruction,
    roundaboutExitCount: m.roundabout_exit_count,
    sign: valhallaSign(m.sign),
    motorway: m.highway === true ? true : undefined,
    ferry: m.ferry === true ? true : undefined,
    bearingBefore: typeof m.bearing_before === "number" ? m.bearing_before : undefined,
    bearingAfter: typeof m.bearing_after === "number" ? m.bearing_after : undefined,
    drivingSide: sides[i],
  }));

  return {
    distance: leg.summary.length * distanceMetresPerUnit,
    duration: leg.summary.time,
    geometry: coords,
    steps,
    summary: viaSummaries([{ steps }], lang)[0],
  };
}

/** A route has one sample interval. Gaps would shorten the drive for the EV planner
 * and join unrelated heights in the walking or cycling profile. */
function tripElevation(
  legs: readonly ValhallaLeg[],
  metresPerUnit: number,
): Pick<Route, "elevation" | "elevationInterval"> {
  const elevation: number[] = [];
  let elevationInterval: number | undefined;
  for (const leg of legs) {
    if (!leg.elevation?.length) {
      if (leg.summary.length === 0) continue;
      return {};
    }
    // The request interval is metres, but Valhalla echoes it in feet for miles.
    const spacing = leg.elevation_interval;
    const interval =
      typeof spacing === "number" && Number.isFinite(spacing) && spacing > 0
        ? spacing * metresPerUnit
        : ELEVATION_INTERVAL;
    if (elevationInterval !== undefined && interval !== elevationInterval) return {};
    elevationInterval = interval;
    for (const sample of leg.elevation) {
      const metres = sample * metresPerUnit;
      if (!Number.isFinite(metres) || Math.round(metres) <= NO_ELEVATION_DATA) return {};
      elevation.push(metres);
    }
  }
  return elevationInterval === undefined ? {} : { elevation, elevationInterval };
}

export function transformTrip(
  trip: ValhallaTrip,
  mode: TravelMode,
  requestedUnits: RoutingOptions["units"] = "metric",
  lang?: string,
): Route {
  // Valhalla narrates in the requested units. Normalize only numeric fields
  // before exposing them through Route's metre-based contract.
  const miles =
    trip.units === "miles" || trip.units === "mi"
      ? true
      : trip.units === "kilometers" || trip.units === "km"
        ? false
        : requestedUnits === "imperial";
  const distanceMetresPerUnit = miles ? 1609.344 : 1000;
  const elevationMetresPerUnit = miles ? 0.3048 : 1;
  const german = trip.language?.startsWith("de") ?? false;
  const legs = trip.legs.map((leg) =>
    transformLeg(
      german ? { ...leg, maneuvers: correctGermanGuidance(leg.maneuvers) } : leg,
      distanceMetresPerUnit,
      lang,
    ),
  );

  const allCoords = legs.flatMap((leg) => leg.geometry);
  const steps: RouteStep[] = legs.flatMap((leg) => leg.steps);

  const baselineDuration = trip.summary.time_baseline;

  return {
    distance: trip.summary.length * distanceMetresPerUnit,
    duration: trip.summary.time,
    ...(typeof baselineDuration === "number" &&
      Number.isFinite(baselineDuration) &&
      baselineDuration >= 0 && {
        baselineDuration,
      }),
    geometry: allCoords,
    legs,
    steps,
    mode,
    ...(typeof trip.summary.has_toll === "boolean" && { hasTolls: trip.summary.has_toll }),
    ...tripElevation(trip.legs, elevationMetresPerUnit),
  };
}

/**
 * Subset of Valhalla's `trace_attributes` response that we consume. The full
 * shape includes ~30 attribute groups; we only request and parse the ones
 * needed for the {@link MatchResult} contract.
 *
 * https://valhalla.github.io/valhalla/api/map-matching/api-reference/
 */
interface ValhallaTraceEdge {
  way_id?: number;
  length?: number; // km
  speed?: number; // km/h
  speed_limit?: number; // km/h (posted)
  surface?: string;
  names?: string[];
  begin_shape_index?: number;
  end_shape_index?: number;
  end_node?: { traffic_signal?: boolean; admin_index?: number };
}

/** An administrative area referenced by `end_node.admin_index`. */
interface ValhallaTraceAdmin {
  country_code?: string;
}

interface ValhallaTraceMatchedPoint {
  lat?: number;
  lon?: number;
  type?: "matched" | "interpolated" | "unmatched";
  edge_index?: number;
  distance_along_edge?: number; // 0–1 ratio along the matched edge
  distance_from_trace_point?: number; // metres
}

interface ValhallaTraceAttributesResponse {
  shape?: string;
  edges?: ValhallaTraceEdge[];
  admins?: ValhallaTraceAdmin[];
  matched_points?: ValhallaTraceMatchedPoint[];
}

export const TRACE_ATTRIBUTE_FILTER = [
  "edge.way_id",
  "edge.length",
  "edge.speed",
  "edge.speed_limit",
  "edge.surface",
  "edge.names",
  "edge.begin_shape_index",
  "edge.end_shape_index",
  "node.traffic_signal",
  "node.admin_index",
  "admin.country_code",
  "matched.point",
  "matched.type",
  "matched.edge_index",
  "matched.distance_along_edge",
  "matched.distance_from_trace_point",
  "shape",
] as const;

export function transformTraceEdge(
  edge: ValhallaTraceEdge,
  admins: ValhallaTraceAdmin[] = [],
): MatchEdge {
  const adminIndex = edge.end_node?.admin_index;
  const countryCode = adminIndex === undefined ? undefined : admins[adminIndex]?.country_code;
  return {
    wayId: edge.way_id,
    length: (edge.length ?? 0) * 1000, // km -> metres
    speed: edge.speed,
    // Valhalla returns km/h; absent/0 means unknown: passed through as-is.
    // The client treats <=0 as null.
    speedLimit: edge.speed_limit,
    surface: edge.surface,
    names: edge.names,
    beginShapeIndex: edge.begin_shape_index ?? 0,
    endShapeIndex: edge.end_shape_index ?? 0,
    endNodeTrafficSignal: edge.end_node?.traffic_signal,
    ...(countryCode ? { endNodeCountryCode: countryCode.toUpperCase() } : {}),
  };
}

/**
 * One matched point, aligned with the trace point it answers. A point Valhalla
 * returns without finite coordinates stays where it was recorded, unmatched.
 */
function transformMatchedPoint(
  point: ValhallaTraceMatchedPoint,
  recorded: MatchTracePoint,
): MatchPoint {
  const placed = Number.isFinite(point.lat) && Number.isFinite(point.lon);
  return {
    lat: placed ? (point.lat as number) : recorded.lat,
    lng: placed ? (point.lon as number) : recorded.lng,
    type: placed ? (point.type ?? "unmatched") : "unmatched",
    edgeIndex: point.edge_index,
    // Pass through unchanged: Valhalla returns this as a 0–1 ratio along the
    // edge. Consumers multiply by `edges[edge_index].length` (metres) to get
    // an absolute offset.
    distanceAlongEdgeRatio: point.distance_along_edge,
    distanceFromTracePoint: point.distance_from_trace_point,
  };
}

/**
 * Build the per-mode Valhalla `costing_options` from the avoid flags. Each is a
 * 0–1 weight where 0 means "avoid": `use_highways`, `use_tolls`, `use_ferry`. Motorised
 * costings (`auto`, `motorcycle`) also get a raised `maneuver_penalty` for fewer turns.
 */
export function buildCostingOptions(
  options: RoutingOptions,
  costing: string,
): Record<string, unknown> {
  const costingOptions: Record<string, unknown> = {};
  if (costing === "bicycle") {
    if (options.bikeProfile)
      costingOptions.bicycle_type = {
        trekking: "hybrid",
        road: "road",
        gravel: "cross",
        mountain: "mountain",
      }[options.bikeProfile];
    // Penalties are relative to the bike type, and remain soft even in smooth mode.
    const surfacePenalty = { road: 0.75, trekking: 0.5, gravel: 0.25, mountain: 0.1 };
    costingOptions.avoid_bad_surfaces = options.bikePreferSmoothSurfaces
      ? 0.9
      : surfacePenalty[options.bikeProfile ?? "trekking"];
    if (options.bikeSpeedKmh !== undefined) costingOptions.cycling_speed = options.bikeSpeedKmh;
    if (options.bikeHillPreference && options.bikeHillPreference !== "default")
      costingOptions.use_hills = options.bikeHillPreference === "strongly-avoid" ? 0 : 0.1;
    if (options.bikePreferQuietRoads) costingOptions.use_roads = 0.1;
  }
  if (options.avoidHighways) costingOptions.use_highways = 0;
  if (options.avoidTolls) costingOptions.use_tolls = 0;
  if (options.avoidFerries) costingOptions.use_ferry = 0;
  if (costing === "auto" || costing === "motorcycle") {
    costingOptions.maneuver_penalty = MANEUVER_PENALTY_SECONDS;
  }
  // OpenConditions bakes freeflow and constrained speeds alongside predictions.
  // None has a serving-time permission check. Omitting speed_types enables
  // all three, even after a feed disappears or the next bake fails.
  costingOptions.speed_types = options.useLiveTraffic ? ["current"] : [];
  return costingOptions;
}

function buildClosureSafeCostingOptions(
  options: RoutingOptions,
  mode: TravelMode,
  hosted: boolean,
): { costingOptions: Record<string, unknown>; usesCurrentClosures: boolean } {
  const usesCurrentClosures =
    options.useLiveTraffic === true &&
    (mode === "driving" || mode === "motorcycle") &&
    !options.departAt &&
    !options.arriveBy;
  const costingOptions = buildCostingOptions(
    { ...options, useLiveTraffic: usesCurrentClosures },
    costingFor(mode),
  );
  // These providers do not read the operator's OpenConditions graph.
  if (hosted) {
    const speeds = ["freeflow", "constrained", "predicted"];
    if (usesCurrentClosures) speeds.push("current");
    costingOptions.speed_types = speeds;
  }

  // A current live tile contains closure bits as well as speeds. Valhalla
  // otherwise applies those bits to explicit future requests, while bike and
  // pedestrian costings do not reliably apply them at all. Make every request
  // outside the verified depart-now motorised envelope ignore binary closures.
  // Valhalla refuses the key, even when false, beside a location's
  // `exclude_closures`, so it is only ever sent as true.
  if (!usesCurrentClosures) costingOptions.ignore_closures = true;
  return { costingOptions, usesCurrentClosures };
}

/**
 * Extra request fields that make live traffic actually influence route choice.
 *
 * `prioritize_bidirectional` is the important one. Valhalla picks
 * `timedep_forward` whenever the origin carries a `date_time` and the trip is
 * shorter than `max_timedep_distance` (500 km by default), and that algorithm
 * has no alternates implementation, so every ordinary trip silently came back
 * with a single route. Bidirectional A* has alternates and is itself time-aware
 * (its forward tree advances `seconds_from_now`, so the live-traffic fade still
 * applies); only its reverse tree is approximate, which `reverse_time_tracking`
 * softens by giving it an estimated start time.
 *
 * The bidirectional switch is limited to two-waypoint depart-now requests:
 * `arriveBy` uses `timedep_reverse`, which ignores the flag entirely, an
 * explicit `departAt` is better served by the exact time-dependent algorithm,
 * and with more waypoints there are no alternates to gain so there is no reason
 * to accept the reverse-tree approximation.
 *
 * `recostings` re-runs the chosen path without live speeds, which costs no extra
 * round trip and yields the traffic-free duration route cards compare against.
 */
export function buildTrafficRequestExtras(
  options: RoutingOptions,
  costing: string,
  costingOptions: Record<string, unknown>,
  waypointCount: number,
  enabled: boolean,
): Record<string, unknown> {
  if (!enabled || !options.useLiveTraffic) return {};

  // A recosting carries its costing options flat; nested under
  // `costing_options` Valhalla ignores them and recosts with live speeds.
  const baseline = Array.isArray(costingOptions.speed_types)
    ? costingOptions.speed_types.filter((type) => type !== "current")
    : [];
  const extras: Record<string, unknown> = {
    recostings: [{ costing, name: "baseline", ...costingOptions, speed_types: baseline }],
  };

  const departNow = !options.departAt && !options.arriveBy;
  if (departNow && waypointCount === 2) {
    extras.prioritize_bidirectional = true;
    extras.reverse_time_tracking = "heuristic";
  }

  return extras;
}

/**
 * How far from a directed exclusion's heading an edge may run and still be
 * excluded. The opposite carriageway or direction runs about 180 degrees off;
 * a bend within a sampled edge stays well inside this.
 */
const DIRECTED_EXCLUSION_TOLERANCE_DEG = 45;

/**
 * How far from the direction of travel the street at the start may run. The
 * engine prefers such a street and takes another one when there is none.
 */
const DEPARTURE_HEADING_TOLERANCE_DEG = 60;

type ValhallaExclusions = {
  exclude_locations?: Array<{
    lon: number;
    lat: number;
    heading?: number;
    heading_tolerance?: number;
  }>;
  exclude_polygons?: Array<Array<[number, number]>>;
};

/**
 * Translate optional exclusion geometry from `RoutingOptions` into the
 * Valhalla request fields. Each key is omitted entirely when empty so the
 * engine receives a clean request without no-op empty arrays.
 */
export function buildExclusions(options: RoutingOptions): ValhallaExclusions {
  const sanitized = sanitizeValhallaExclusions({
    points: options.excludeLocations as ValhallaLngLat[] | undefined,
    directed: options.directedExclusions,
    polygons: options.excludePolygons as ValhallaLngLat[][] | undefined,
  });
  const result: ValhallaExclusions = {};
  // Valhalla correlates a heading-bearing exclusion only to edges running
  // within the tolerance of it, so the opposite direction keeps routing.
  const locations = [
    ...sanitized.points.map(([lon, lat]) => ({ lon, lat })),
    ...sanitized.directed.map(({ point: [lon, lat], heading }) => ({
      lon,
      lat,
      heading,
      heading_tolerance: DIRECTED_EXCLUSION_TOLERANCE_DEG,
    })),
  ];
  if (locations.length) result.exclude_locations = locations;
  if (sanitized.polygons.length) {
    result.exclude_polygons = sanitized.polygons;
  }
  return result;
}

/** Response shape for Valhalla's `sources_to_targets` matrix endpoint. */
interface ValhallaMatrixResponse {
  sources_to_targets: Array<
    Array<{ from_index: number; to_index: number; time: number | null; distance: number | null }>
  >;
}

interface ValhallaLocation {
  lon: number;
  lat: number;
  type: "break" | "through" | "via";
  waiting?: number;
  heading?: number;
  heading_tolerance?: number;
  /** 0 lets an end snap onto a street only reachable through a closed road. */
  minimum_reachability?: number;
  search_filter?: { exclude_closures: false };
}

/**
 * Valhalla honours `waiting` on `break` locations only, and forces it to zero at
 * the origin and destination, so sending it there would be silently dropped.
 * Setting it lets the engine advance its own clock across a stop, which is what
 * makes the time-dependent costing on later legs reflect the later hour.
 *
 * https://valhalla.github.io/valhalla/api/route/api-reference/
 */
export function buildLocations(
  waypoints: [number, number][],
  options: RoutingOptions,
  localAccess?: RoutingOptions["localAccess"],
): ValhallaLocation[] {
  const last = waypoints.length - 1;
  return waypoints.map((wp, index) => {
    const dwell = options.dwellSeconds?.[index];
    const waiting = index > 0 && index < last && typeof dwell === "number" && dwell > 0 ? dwell : 0;
    const end =
      index === 0 ? localAccess?.origin : index === last ? localAccess?.destination : undefined;
    return {
      lon: wp[0],
      lat: wp[1],
      type: "break" as const,
      ...(waiting > 0 ? { waiting } : {}),
      ...(index === 0 && options.heading !== undefined
        ? { heading: options.heading, heading_tolerance: DEPARTURE_HEADING_TOLERANCE_DEG }
        : {}),
      ...(end ? { minimum_reachability: 0 } : {}),
      ...(end?.snapOntoClosure ? { search_filter: { exclude_closures: false as const } } : {}),
    };
  });
}

/** Valhalla found no path between the locations (error 442). */
function isNoPath(error: unknown): boolean {
  return error instanceof ValhallaHttpError && error.status === 400 && error.errorCode === 442;
}

/**
 * Valhalla's answers that a trip has no route: no path between the locations
 * (442), locations in disconnected regions (170), or an end with no suitable
 * road near it (171).
 */
function isUnroutable(error: unknown): boolean {
  return (
    error instanceof ValhallaHttpError &&
    error.status === 400 &&
    error.errorCode !== undefined &&
    [170, 171, 442].includes(error.errorCode)
  );
}

/** Extra requests at most when an end is reachable only through a local-access road. */
const MAX_ACCESS_ATTEMPTS = 4;

/**
 * The location lists to try when an end near a road closed to all but local
 * access found no path: a location on the road at each access point, the
 * destination's before the origin's, first `through` (no U-turn), then `via`.
 * Valhalla lets a route leave or enter consecutive closed edges only at a
 * location on them, so a street behind the road is reached through it.
 */
export function localAccessAttempts(
  locations: readonly ValhallaLocation[],
  localAccess: NonNullable<RoutingOptions["localAccess"]>,
): ValhallaLocation[][] {
  const attempts: ValhallaLocation[][] = [];
  const at = (point: [number, number], type: "through" | "via"): ValhallaLocation => ({
    lon: point[0],
    lat: point[1],
    type,
    search_filter: { exclude_closures: false },
  });
  const ends = [
    { points: localAccess.destination?.accessPoints ?? [], index: locations.length - 1 },
    { points: localAccess.origin?.accessPoints ?? [], index: 1 },
  ];
  for (const { points, index } of ends) {
    for (const point of points) {
      for (const type of ["through", "via"] as const) {
        attempts.push([...locations.slice(0, index), at(point, type), ...locations.slice(index)]);
      }
    }
  }
  return attempts.slice(0, MAX_ACCESS_ATTEMPTS);
}

/**
 * The Valhalla routing provider of one generation. `settings` returns the
 * configuration resolved at activation, so a reload never keeps an older
 * endpoint or key.
 */
export function createValhallaService(
  http: HttpClient,
  settings: () => ValhallaSettings,
): RoutingProvider {
  return {
    id: "valhalla",
    priority: 10,
    supportedModes: ["walking", "cycling", "driving", "motorcycle"] as TravelMode[],
    supportsTimeAware: true,
    supportsExclusions: true,
    supportsDirectedExclusions: true,
    // A self-hosted engine answers with the live-traffic writer's proof.
    supportsTrafficProof: true,
    temporal: {
      tripDepartAt: "native",
      tripArriveBy: "native",
      dwell: "native",
      waypointDepartAfter: "emulated",
      waypointArriveBy: "emulated",
      timeDependentTravel: "native",
    },

    async getRoute(
      waypoints: [number, number][],
      mode: TravelMode,
      options: RoutingOptions = {},
    ): Promise<DirectionsResult> {
      const current = settings();
      const hosted = current.hostedPost;
      if (
        hosted &&
        (waypoints.length > (mode === "driving" ? 20 : 50) ||
          !["driving", "cycling", "walking"].includes(mode) ||
          options.departAt ||
          options.arriveBy ||
          options.excludeLocations?.length ||
          options.excludePolygons?.length ||
          options.localAccess)
      )
        throw new Error("Unsupported hosted request");
      const { signal, beforeDispatch } = options as RoutingOptions & {
        signal?: AbortSignal;
        beforeDispatch?: (signal: AbortSignal) => Promise<void>;
      };
      const client = valhallaClient(
        http,
        hosted
          ? { ...current, hostedPost: (body) => hosted(body, signal, beforeDispatch) }
          : current,
      );
      const sourceIds = hosted ? ["overpass-ch-routing"] : valhallaSourceIds(current.url);
      const { costingOptions, usesCurrentClosures } = buildClosureSafeCostingOptions(
        hosted ? { ...options, useLiveTraffic: false } : options,
        mode,
        !!hosted || client.hostedByStadia,
      );
      const effectiveTrafficOptions = { ...options, useLiveTraffic: usesCurrentClosures };

      // Only a request that honours closures may relax its ends: a location's
      // `exclude_closures` beside `ignore_closures` is an engine error.
      const localAccess = usesCurrentClosures ? options.localAccess : undefined;
      const locations = buildLocations(waypoints, options, localAccess);

      const body: Record<string, unknown> = {
        locations,
        costing: costingFor(mode),
        costing_options: { [costingFor(mode)]: costingOptions },
        directions_options: {
          units: options.units === "imperial" ? "miles" : "km",
          language: options.lang ?? "en",
        },
        turn_lanes: true,
        // The countries along the route, for the side traffic keeps to.
        admin_crossings: true,
        date_time: buildDateTime(options),
        elevation_interval: ELEVATION_INTERVAL,
        ...buildExclusions(options),
        ...buildTrafficRequestExtras(
          effectiveTrafficOptions,
          costingFor(mode),
          costingOptions,
          waypoints.length,
          client.bidirectionalAlternates,
        ),
      };

      // Valhalla only supports alternates with exactly 2 waypoints
      if (!hosted && waypoints.length === 2) {
        body.alternates = REQUESTED_ALTERNATES;
      }
      // A destination on a closed road is reachable only by the bidirectional
      // search; the time-dependent forward search finds no path to it.
      if (localAccess) body.prioritize_bidirectional = true;

      const requestId = randomUUID();
      const startedAt = Date.now();
      if (usesCurrentClosures) body.openmapx_request_id = requestId;
      if (hosted) {
        delete body.elevation_interval;
        delete body.openmapx_request_id;
      }
      const post = (request: Record<string, unknown>) =>
        client.post<ValhallaResponse>("/route", request, 15_000, "Valhalla error");
      const data = await post(body)
        .catch(async (error: unknown) => {
          if (!localAccess || !isNoPath(error)) throw error;
          // No alternates beside a location on the road: they need exactly two.
          const { alternates: _alternates, ...single } = body;
          for (const attempt of localAccessAttempts(locations, localAccess)) {
            try {
              return await post({ ...single, locations: attempt });
            } catch (retryError) {
              if (!isNoPath(retryError)) throw retryError;
            }
          }
          return post({ ...body, locations: buildLocations(waypoints, options) });
        })
        .catch((error: unknown) => {
          // Valhalla's answer that the trip has no route is not a failure to
          // answer: the caller shows no routes instead of a retry.
          if (isUnroutable(error)) return null;
          throw error;
        });
      if (data === null) return { waypoints, routes: [], activeRouteIndex: 0 };
      const travelMode = mode as TravelMode;
      const trafficProof =
        usesCurrentClosures && !client.hostedByStadia
          ? readTrafficProof(
              data.openmapx_traffic_proof,
              requestId,
              "route",
              costingFor(mode),
              startedAt,
            )
          : undefined;

      const trips = [data.trip, ...(data.alternates ?? []).map((alt) => alt.trip)];
      const routes: Route[] = trips.map((trip) =>
        transformTrip(trip, travelMode, options.units, options.lang),
      );
      if (!hosted && mode === "walking")
        await refineWalkingRoutes(client, routes, trips, options.lang);
      summarizeRoutes(routes, options.lang);

      for (const route of routes) {
        route.sourceIds = sourceIds;
        if (trafficProof) route.trafficProof = trafficProof;
      }
      if (trafficProof) await attachTrafficCoverage(client, routes, trafficProof, costingOptions);

      return {
        waypoints,
        routes,
        activeRouteIndex: 0,
      };
    },

    async optimizeRoute(
      waypoints: [number, number][],
      mode: TravelMode,
      options: RoutingOptions = {},
    ): Promise<DirectionsResult> {
      const current = settings();
      const client = valhallaClient(http, current);
      const sourceIds = valhallaSourceIds(current.url);
      const { costingOptions, usesCurrentClosures } = buildClosureSafeCostingOptions(
        options,
        mode,
        client.hostedByStadia,
      );

      const locations = waypoints.map((wp) => ({
        lon: wp[0],
        lat: wp[1],
        type: "break" as const,
      }));

      const body: Record<string, unknown> = {
        locations,
        costing: costingFor(mode),
        costing_options: { [costingFor(mode)]: costingOptions },
        directions_options: {
          units: options.units === "imperial" ? "miles" : "km",
          language: options.lang ?? "en",
        },
        turn_lanes: true,
        // The countries along the route, for the side traffic keeps to.
        admin_crossings: true,
        date_time: buildDateTime(options),
        elevation_interval: ELEVATION_INTERVAL,
        ...buildExclusions(options),
      };

      const requestId = randomUUID();
      const startedAt = Date.now();
      if (usesCurrentClosures) body.openmapx_request_id = requestId;
      // Preserve the optimizer's error fallback for unknown coverage.
      const regional = this?.getCoverage?.()?.length;
      const data = await client
        .post<ValhallaResponse>("/optimized_route", body, 15_000, "Valhalla optimized_route error")
        .catch((error: unknown) => {
          if (regional && isUnroutable(error)) return null;
          throw error;
        });
      if (data === null) return { waypoints, routes: [], activeRouteIndex: 0 };
      const optimizedOrder = data.trip.locations?.map((loc) => loc.original_index);
      if (!isValidWaypointOrder(optimizedOrder, waypoints.length)) {
        throw new Error("Valhalla returned an invalid trip order");
      }
      const travelMode = mode as TravelMode;
      const trafficProof =
        usesCurrentClosures && !client.hostedByStadia
          ? readTrafficProof(
              data.openmapx_traffic_proof,
              requestId,
              "optimized_route",
              costingFor(mode),
              startedAt,
            )
          : undefined;

      const routes: Route[] = [transformTrip(data.trip, travelMode, options.units, options.lang)];
      if (mode === "walking") await refineWalkingRoutes(client, routes, [data.trip], options.lang);
      summarizeRoutes(routes, options.lang);

      for (const route of routes) {
        route.sourceIds = sourceIds;
        if (trafficProof) route.trafficProof = trafficProof;
      }
      if (trafficProof) await attachTrafficCoverage(client, routes, trafficProof, costingOptions);

      return {
        waypoints,
        routes,
        activeRouteIndex: 0,
        optimizedOrder,
      };
    },

    /**
     * Snap a recorded GPS trace to the road network via Valhalla's `trace_attributes`
     * endpoint. Backed by Meili (HMM map matcher) which handles noisy GPS far better
     * than OSRM's `match` service and returns per-edge OSM way ids and surface tags.
     */
    async getMatch(
      trace: MatchTracePoint[],
      mode: TravelMode,
      options: MatchOptions = {},
    ): Promise<MatchResult> {
      if (trace.length < 2) {
        throw new Error("trace requires at least 2 points");
      }

      const shape = trace.map((p) => {
        const point: { lat: number; lon: number; time?: number } = { lat: p.lat, lon: p.lng };
        if (p.time) {
          // Valhalla expects unix epoch seconds; ISO inputs get converted here.
          const ms = Date.parse(p.time);
          if (!Number.isNaN(ms)) point.time = Math.round(ms / 1000);
        }
        return point;
      });

      const costing = costingFor(mode);
      const client = valhallaClient(http, settings());
      const body = {
        shape,
        shape_match: options.shapeMatch ?? "walk_or_snap",
        costing,
        ...(!client.hostedByStadia && {
          costing_options: { [costing]: { speed_types: ["current"] } },
        }),
        filters: { attributes: TRACE_ATTRIBUTE_FILTER, action: "include" },
      };

      const data = await client.post<ValhallaTraceAttributesResponse>(
        "/trace_attributes",
        body,
        15_000,
        "Valhalla trace_attributes error",
      );

      return {
        geometry: data.shape ? decodePolyline(data.shape, 6) : [],
        edges: (data.edges ?? []).map((edge) => transformTraceEdge(edge, data.admins)),
        points: (data.matched_points ?? []).flatMap((point, index) => {
          const recorded = trace[index];
          return recorded ? [transformMatchedPoint(point, recorded)] : [];
        }),
        mode,
      };
    },

    /**
     * Many-to-many time/distance matrix via Valhalla's `sources_to_targets`
     * endpoint. Used by EV charge-planning to score charger detours without
     * requesting a full route per candidate.
     */
    async getMatrix(
      sources: [number, number][],
      targets: [number, number][],
      opts: { mode?: TravelMode } = {},
    ): Promise<({ seconds: number; km: number } | null)[][]> {
      const costing = COSTING_MAP[opts.mode ?? "driving"] ?? "auto";

      const client = valhallaClient(http, settings());
      const body = {
        sources: sources.map(([lon, lat]) => ({ lat, lon })),
        targets: targets.map(([lon, lat]) => ({ lat, lon })),
        costing,
        ...(!client.hostedByStadia && {
          costing_options: { [costing]: { speed_types: ["current"] } },
        }),
        units: "kilometers",
      };

      const data = await client.post<ValhallaMatrixResponse>(
        "/sources_to_targets",
        body,
        15_000,
        "Valhalla sources_to_targets error",
      );

      return data.sources_to_targets.map((row) =>
        row.map((cell) =>
          cell.time == null || cell.distance == null
            ? null
            : { seconds: cell.time, km: cell.distance },
        ),
      );
    },

    getIsochrone(
      origin: [number, number],
      mode: IsochroneTravelMode,
      contourMinutes: number[],
    ): Promise<IsochroneResult> {
      return requestValhallaIsochrone(
        valhallaClient(http, settings()),
        costingFor(mode),
        origin,
        mode,
        contourMinutes,
      );
    },
  };
}
