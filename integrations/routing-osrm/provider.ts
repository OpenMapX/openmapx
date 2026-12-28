/**
 * OSRM routing service client (car routing).
 * Requires an applied service or an operator-controlled endpoint.
 */

import type { DirectionsResult, Route, RouteLeg, RouteStep, TravelMode } from "@openmapx/core";
import {
  configuredJsonMaxBytes,
  FetchJsonHttpError,
  parseEngineJson,
  USER_AGENT,
} from "@openmapx/core";
import { parseRetryAfterMs } from "@openmapx/core/retry-after";
import { isDemoEngineUrl } from "@openmapx/core/utils/platform-endpoints";
// biome-ignore lint/style/noRestrictedImports: backend routing provider; never bundled for the browser
import { createTranslator } from "@openmapx/i18n";
import type { HttpClient } from "@openmapx/integration-framework";
import { ProviderDeclinedError } from "@openmapx/integration-framework/provider-execution";
import type {
  ManeuverLane,
  ManeuverSign,
  RoutingOptions,
  RoutingProvider,
} from "@openmapx/provider-kit/routing";

/**
 * OSRM codes meaning the trip has no route: the ends are not connected, or one
 * of them is too far from any road to snap to.
 */
const OSRM_NO_ROUTE_CODES = new Set(["NoRoute", "NoSegment"]);

const OSRM_NO_TRIP_CODES = new Set(["NoTrips", "NoSegment"]);

/**
 * OSRM avoids only the combinations of road types its profile lists when the
 * graph is built; the standard car profile lists each type on its own.
 */
const OSRM_EXCLUSION_CODES = new Set(["InvalidValue", "NotImplemented"]);

/** How far from the direction of travel the street at the start may run. */
const DEPARTURE_HEADING_TOLERANCE_DEG = 60;
/** OSRM looks for such a street at any distance unless told otherwise. */
const DEPARTURE_HEADING_RADIUS_METERS = 50;

/** Only an explicit HTTP 400 with a matching code constitutes a no-route answer. */
async function fetchOsrmPath<T>(
  http: HttpClient,
  url: URL,
  label: string,
  emptyCodes?: ReadonlySet<string>,
): Promise<T | null> {
  const { status, body, headers } = await http.getText(url.toString(), {
    headers: { "User-Agent": USER_AGENT },
    maxBytes: configuredJsonMaxBytes(),
    responseHeaders: ["retry-after"],
    redirect: "error",
    contentTypes: ["application/json"],
    fallbackContentType: "application/json",
  });
  if (status >= 200 && status < 300) return parseEngineJson<T>(body);
  const code = status === 400 ? (osrmErrorCode(body) ?? "") : "";
  if (emptyCodes?.has(code)) return null;
  if (url.searchParams.has("exclude") && OSRM_EXCLUSION_CODES.has(code))
    throw new ProviderDeclinedError("unsupported", "OSRM cannot avoid these road types together");
  throw new FetchJsonHttpError(
    `${label} error ${status}`,
    status,
    parseRetryAfterMs(headers["retry-after"]) ?? undefined,
  );
}

/** The `code` of an OSRM error body, when it has one. */
export function osrmErrorCode(body: string | undefined): string | undefined {
  if (!body) return undefined;
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return typeof parsed.code === "string" ? parsed.code : undefined;
  } catch {
    return undefined;
  }
}

interface OsrmManeuver {
  type: string;
  modifier?: string;
  location: [number, number];
  exit?: number;
  bearing_before?: number;
  bearing_after?: number;
}

interface OsrmLane {
  valid?: boolean;
  indications?: string[];
  /** The specific indication to follow when this lane is valid (OSRM ≥ 5.x). */
  valid_indication?: string;
}

interface OsrmIntersection {
  lanes?: OsrmLane[];
  /** Per-intersection road classes (car profile: both `motorway` and `motorway_link` carry "motorway"). */
  classes?: string[];
}

interface OsrmMaxspeed {
  speed?: number;
  unit?: string;
  unknown?: boolean;
}

interface OsrmAnnotation {
  maxspeed?: OsrmMaxspeed[];
}

interface OsrmStep {
  distance: number;
  duration: number;
  name: string;
  ref?: string;
  /** Exit/interchange signage, comma- and semicolon-separated. */
  destinations?: string;
  /** Exit number(s), e.g. "21". */
  exits?: string;
  /** Roundabout name, when this is a rotary maneuver. */
  rotary_name?: string;
  maneuver: OsrmManeuver;
  geometry: { type: "LineString"; coordinates: [number, number][] };
  intersections?: OsrmIntersection[];
  annotation?: OsrmAnnotation;
  driving_side?: "left" | "right";
  /** How the step is travelled: that of the profile, or "ferry". */
  mode?: string;
}

interface OsrmLeg {
  summary: string;
  distance: number;
  duration: number;
  steps: OsrmStep[];
  // Optional maxspeed extension from compatible servers, one entry per
  // overview-geometry segment. Standard OSRM does not expose posted limits.
  annotation?: OsrmAnnotation;
}

interface OsrmRoute {
  distance: number;
  duration: number;
  geometry: { type: "LineString"; coordinates: [number, number][] };
  legs: OsrmLeg[];
}

interface OsrmResponse {
  code: string;
  routes: OsrmRoute[];
}

interface OsrmTripWaypoint {
  waypoint_index: number;
  trips_index: number;
  location: [number, number];
}

interface OsrmTripResponse {
  code: string;
  trips: OsrmRoute[];
  waypoints: OsrmTripWaypoint[];
}

/** OSRM's steps that enter a roundabout; `exit` on them counts the exits to it. */
const ROUNDABOUT_ENTRIES = new Set(["roundabout", "rotary", "roundabout turn"]);

type Translate = ReturnType<typeof createTranslator>;

const instructionTexts = (lang?: string) => createTranslator(lang, "directions.driveManeuvers");

/** The catalogue's text for each way OSRM says a turn can go. */
const TURN_TEXTS: Record<string, string> = {
  left: "left",
  "slight left": "slightLeft",
  "sharp left": "sharpLeft",
  right: "right",
  "slight right": "slightRight",
  "sharp right": "sharpRight",
  uturn: "uturn",
};

/** The side a maneuver goes to, for places where its angle says nothing more. */
function side(modifier: string | undefined): "Left" | "Right" | "Straight" {
  if (modifier?.includes("left")) return "Left";
  return modifier?.includes("right") ? "Right" : "Straight";
}

/**
 * What to do at a roundabout. A rotary is named by its own name when OSRM has
 * one, and the road out is left out when it carries that name too. Without an
 * exit number the route ends on the roundabout.
 */
function roundaboutInstruction(step: OsrmStep, road: string, t: Translate): string {
  const rotary = step.rotary_name?.trim();
  const place = rotary ? "rotary" : "roundabout";
  const exit = step.maneuver.exit;
  if (!exit) return t(`${place}Enter`, { rotary: rotary ?? "" });
  const named = road !== "" && step.name.trim() !== rotary;
  return t(`${place}Exit`, { rotary: rotary ?? "", exit, named, road });
}

function generateInstruction(step: OsrmStep, t: Translate): string {
  const { modifier, type } = step.maneuver;
  const name = step.name.trim();
  const ref = step.ref?.trim();
  const road = name && ref ? `${name} (${ref})` : name || ref || "";
  const say = (key: string) => t(key, { named: road !== "", road });
  switch (type) {
    case "depart":
    case "arrive":
    case "merge":
      return say(type);
    // "continue" is a turn that stays on the same road.
    case "turn":
    case "continue":
      return say(TURN_TEXTS[modifier ?? ""] ?? "continue");
    case "on ramp":
      return say("ramp");
    case "off ramp":
      return say("exit");
    case "fork":
      return say(`fork${side(modifier)}`);
    case "roundabout":
    case "rotary":
      return roundaboutInstruction(step, road, t);
    // A small roundabout OSRM says to take as a plain turn.
    case "roundabout turn":
      return say(modifier === "uturn" ? "roundaboutUturn" : `roundabout${side(modifier)}`);
    case "exit roundabout":
    case "exit rotary":
      return say("roundaboutLeave");
    case "end of road":
      return say(side(modifier) === "Left" ? "endOfRoadLeft" : "endOfRoadRight");
    default:
      return say("continue");
  }
}

/**
 * Lane guidance for the maneuver itself. OSRM places the maneuver at
 * `intersections[0]` and attaches that intersection's `lanes` to it, so any
 * lanes on later intersections belong to other maneuvers and reading them
 * would silently report unrelated guidance.
 */
function osrmLanes(step: OsrmStep): ManeuverLane[] | undefined {
  const lanes = step.intersections?.[0]?.lanes;
  if (!lanes || lanes.length === 0) return undefined;
  return lanes.map((l) => {
    const lane: ManeuverLane = {
      indications: l.indications ?? [],
      ...(typeof l.valid === "boolean" ? { valid: l.valid } : {}),
    };
    if (l.valid_indication) lane.active = l.valid_indication;
    return lane;
  });
}

/**
 * Interchange signage from the OSRM step fields. `destinations` carries the
 * signed road refs before a colon ("A 57: Köln, Bonn") when OSM has
 * `destination:ref`; those become exit branches and the towns the toward
 * list. `exits` splits on the same comma/semicolon separators; `ref` becomes
 * an exit branch only for ramp/fork maneuvers (on a through road it names the
 * road itself, not the exit).
 */
export function osrmSign(step: OsrmStep): ManeuverSign | undefined {
  const splitList = (raw: string | undefined): string[] | undefined => {
    const list = raw
      ?.split(/[,;]/)
      .map((entry) => entry.trim())
      .filter(Boolean);
    return list && list.length > 0 ? list : undefined;
  };
  const out: ManeuverSign = {};
  const exitNumbers = splitList(step.exits);
  const destinationParts = step.destinations?.match(/^([^:]+):\s*(.+)$/);
  const destinationRefs = destinationParts ? splitList(destinationParts[1]) : undefined;
  const exitToward = splitList(destinationParts ? destinationParts[2] : step.destinations);
  const exitNames = splitList(step.rotary_name);
  const branchTypes = new Set(["off ramp", "on ramp", "fork"]);
  const stepRef = branchTypes.has(step.maneuver.type) ? splitList(step.ref) : undefined;
  const exitBranches = [...(destinationRefs ?? []), ...(stepRef ?? [])].filter(
    (ref, index, all) => all.indexOf(ref) === index,
  );
  if (exitNumbers) out.exitNumbers = exitNumbers;
  if (exitBranches.length > 0) out.exitBranches = exitBranches;
  if (exitToward) out.exitToward = exitToward;
  if (exitNames) out.exitNames = exitNames;
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Normalize one OSRM maxspeed entry to km/h, or null when unknown/absent. */
function normalizeMaxspeed(entry: OsrmMaxspeed | undefined): number | null {
  if (!entry || entry.unknown || typeof entry.speed !== "number") return null;
  return entry.unit === "mph" ? Math.round(entry.speed * 1.609) : entry.speed;
}

/** First known maxspeed annotation, normalized to km/h. */
function osrmSpeedLimit(step: OsrmStep): number | undefined {
  const entry = step.annotation?.maxspeed?.find((m) => typeof m.speed === "number" && !m.unknown);
  if (!entry || typeof entry.speed !== "number") return undefined;
  if (entry.unit === "mph") return Math.round(entry.speed * 1.609);
  return entry.speed; // km/h
}

/**
 * Posted speed limit (km/h) for each geometry segment of a step, aligned to the
 * step's `geometry.length - 1` segments. The optional `maxspeed` extension is
 * per-segment, so this normalizes each entry (mph→km/h, unknown→null) and pads
 * with null if the annotation is shorter than the segment count.
 */
export function osrmSegmentSpeedLimits(step: OsrmStep): (number | null)[] {
  const segments = Math.max(0, step.geometry.coordinates.length - 1);
  const maxspeed = step.annotation?.maxspeed;
  return Array.from({ length: segments }, (_, i) => normalizeMaxspeed(maxspeed?.[i]));
}

/** Normalize a maxspeed annotation array (mph→km/h, unknown→null) per segment. */
function normalizeMaxspeedArray(maxspeed: OsrmMaxspeed[] | undefined): (number | null)[] {
  return (maxspeed ?? []).map(normalizeMaxspeed);
}

/**
 * Per-segment speed limits for a whole OSRM route, aligned to the overview
 * geometry (`coords - 1`). Reads the leg-level `annotation.maxspeed` (where
 * compatible servers may put it) first, falling back to per-step annotation
 * for servers that attach it to steps. Returns undefined when neither is present or the
 * lengths don't line up (then navigation uses the per-step `speedLimit` or the
 * live map-match instead). Exported for testing.
 */
export function osrmRouteSegmentSpeedLimits(r: OsrmRoute): (number | null)[] | undefined {
  const expectedLen = r.geometry.coordinates.length - 1;
  return (
    joinSegmentSpeedLimits(
      r.legs.map((leg) => normalizeMaxspeedArray(leg.annotation?.maxspeed)),
      expectedLen,
    ) ??
    joinSegmentSpeedLimits(
      r.legs.flatMap((leg) => leg.steps).map(osrmSegmentSpeedLimits),
      expectedLen,
    )
  );
}

/**
 * Concatenate per-step segment-limit arrays into one route-aligned array. The
 * concatenation is the route's per-segment limit because consecutive OSRM steps
 * share a boundary coordinate but not a segment, so each step contributes
 * exactly `coords - 1` segments and the total equals the overview geometry's
 * segment count. Returns undefined when the total doesn't match `expectedLen`
 * (the overview diverged — fall back to per-step `speedLimit`) or when every
 * segment is unknown (a useless all-null array).
 */
export function joinSegmentSpeedLimits(
  perStep: (number | null)[][],
  expectedLen: number,
): (number | null)[] | undefined {
  const flat = perStep.flat();
  if (flat.length !== expectedLen) return undefined;
  if (flat.every((v) => v === null)) return undefined;
  return flat;
}

/**
 * Map a raw OSRM step to the unified RouteStep, carrying the normalized
 * maneuver, lane guidance, and speed limit when present. OSRM sends no
 * instructions, so they are written here. Exported for testing.
 */
export function transformOsrmStep(step: OsrmStep, t: Translate = instructionTexts()): RouteStep {
  const roadNames = [step.name, ...(step.ref?.split(/[/,;]/) ?? [])]
    .map((name) => name.trim())
    .filter(Boolean);
  return {
    instruction: generateInstruction(step, t),
    distance: step.distance,
    duration: step.duration,
    coordinates: step.geometry.coordinates,
    roadNames: roadNames.length > 0 ? [...new Set(roadNames)] : undefined,
    maneuver: { type: step.maneuver.type, modifier: step.maneuver.modifier },
    lanes: osrmLanes(step),
    speedLimit: osrmSpeedLimit(step),
    drivingSide: step.driving_side,
    sign: osrmSign(step),
    motorway: step.intersections?.[0]?.classes?.includes("motorway") === true ? true : undefined,
    ferry: step.mode === "ferry" ? true : undefined,
    bearingBefore:
      typeof step.maneuver.bearing_before === "number" ? step.maneuver.bearing_before : undefined,
    bearingAfter:
      typeof step.maneuver.bearing_after === "number" ? step.maneuver.bearing_after : undefined,
    // Counted once, on entry, as Valhalla and BRouter count it; OSRM repeats
    // it on the step that leaves the roundabout.
    roundaboutExitCount:
      ROUNDABOUT_ENTRIES.has(step.maneuver.type) &&
      Number.isInteger(step.maneuver.exit) &&
      (step.maneuver.exit as number) >= 1
        ? step.maneuver.exit
        : undefined,
  };
}

function transformLeg(leg: OsrmLeg, lang: string | undefined): RouteLeg {
  const texts = instructionTexts(lang);
  const steps: RouteStep[] = leg.steps.map((step) => transformOsrmStep(step, texts));

  const geometry: [number, number][] = leg.steps.flatMap((step) => step.geometry.coordinates);
  const summary = leg.summary
    ? createTranslator(lang, "directions")("viaRoad", { road: leg.summary })
    : undefined;

  return {
    distance: leg.distance,
    duration: leg.duration,
    geometry,
    steps,
    summary,
  };
}

function transformRoute(r: OsrmRoute, mode: TravelMode, lang: string | undefined): Route {
  const legs = r.legs.map((leg) => transformLeg(leg, lang));

  const steps: RouteStep[] = legs.flatMap((leg) => leg.steps);

  // Per-segment limits aligned to the overview geometry (leg annotation, with a
  // per-step fallback). Lets navigation read the limit for the exact segment the
  // user is on instead of one stale value per (often long) step.
  const segmentSpeedLimits = osrmRouteSegmentSpeedLimits(r);
  // OSRM's car profile tags toll roads with a "toll" class. A route without
  // one stays unknown rather than toll-free: a profile may not report classes.
  const usesToll = r.legs.some((leg) =>
    leg.steps.some((step) => step.intersections?.some((i) => i.classes?.includes("toll"))),
  );

  return {
    distance: r.distance,
    duration: r.duration,
    geometry: r.geometry.coordinates,
    legs,
    steps,
    mode,
    segmentSpeedLimits,
    summary: legs[0]?.summary,
    ...(usesToll && { hasTolls: true }),
  };
}

// OSRM lists one waypoint per input, in input order, and `waypoint_index` is that
// input's position within the trip. Callers want the inverse: input indexes in
// visit order.
function visitOrderFromTripWaypoints(
  tripWaypoints: OsrmTripWaypoint[] | undefined,
  expectedCount: number,
): number[] {
  const invalid = () => new Error("OSRM returned an invalid trip order");
  if (!Array.isArray(tripWaypoints) || tripWaypoints.length !== expectedCount) throw invalid();

  const order = new Array<number>(expectedCount);
  const filled = new Set<number>();
  tripWaypoints.forEach((waypoint, inputIndex) => {
    const position = waypoint?.waypoint_index;
    if (!Number.isInteger(position) || position < 0 || position >= expectedCount) throw invalid();
    if (waypoint.trips_index !== 0) throw invalid();
    if (filled.has(position)) throw invalid();
    filled.add(position);
    order[position] = inputIndex;
  });
  if (order[0] !== 0 || order[expectedCount - 1] !== expectedCount - 1) throw invalid();
  return order;
}

export function createOsrmService(http: HttpClient, OSRM_URL: string): RoutingProvider {
  if (!URL.parse(OSRM_URL) || isDemoEngineUrl(OSRM_URL))
    throw new Error("OSRM endpoint unavailable");
  return {
    id: "osrm",
    priority: 20,
    supportedModes: ["driving"] as TravelMode[],
    // OSRM's durations do not vary with the departure instant, so the schedule
    // arithmetic is exact but the wall clocks it produces are estimates. Declaring
    // this rather than omitting it is what lets the schedule endpoint serve an
    // OSRM-only deployment with an honest label instead of a 503.
    temporal: {
      tripDepartAt: "approximate",
      tripArriveBy: "approximate",
      dwell: "approximate",
      waypointDepartAfter: "approximate",
      waypointArriveBy: "approximate",
      timeDependentTravel: "unsupported",
    },

    async getRoute(
      waypoints: [number, number][],
      _mode: TravelMode,
      options: RoutingOptions = {},
    ): Promise<DirectionsResult> {
      const coords = waypoints.map((wp) => `${wp[0]},${wp[1]}`).join(";");

      const exclude: string[] = [];
      if (options.avoidHighways) exclude.push("motorway");
      if (options.avoidTolls) exclude.push("toll");
      if (options.avoidFerries) exclude.push("ferry");

      const url = new URL(`${OSRM_URL}/route/v1/driving/${coords}`);
      url.searchParams.set("overview", "full");
      url.searchParams.set("geometries", "geojson");
      url.searchParams.set("steps", "true");
      // OSRM only supports alternatives with exactly 2 waypoints
      if (waypoints.length === 2) {
        url.searchParams.set("alternatives", "3");
      }
      if (exclude.length > 0) url.searchParams.set("exclude", exclude.join(","));
      if (options.heading !== undefined) {
        const heading = Math.round(options.heading) % 360;
        const otherWaypoints = ";".repeat(waypoints.length - 1);
        url.searchParams.set(
          "bearings",
          `${heading},${DEPARTURE_HEADING_TOLERANCE_DEG}${otherWaypoints}`,
        );
        url.searchParams.set("radiuses", `${DEPARTURE_HEADING_RADIUS_METERS}${otherWaypoints}`);
      }

      let data = await fetchOsrmPath<OsrmResponse>(http, url, "OSRM", OSRM_NO_ROUTE_CODES);
      if (data === null && options.heading !== undefined) {
        // OSRM finds no route when no street near the start runs that way.
        url.searchParams.delete("bearings");
        url.searchParams.delete("radiuses");
        data = await fetchOsrmPath<OsrmResponse>(http, url, "OSRM", OSRM_NO_ROUTE_CODES);
      }
      if (data === null || (data.code === "Ok" && data.routes.length === 0)) {
        return { waypoints, routes: [], activeRouteIndex: 0 };
      }
      if (data.code !== "Ok") throw new Error(`OSRM answered ${data.code}`);

      return {
        waypoints,
        routes: data.routes.map((r) => ({
          ...transformRoute(r, "driving", options.lang),
          sourceIds: ["osrm"],
        })),
        activeRouteIndex: 0,
      };
    },

    async optimizeRoute(
      waypoints: [number, number][],
      _mode: TravelMode,
      options: RoutingOptions = {},
    ): Promise<DirectionsResult> {
      const coords = waypoints.map((wp) => `${wp[0]},${wp[1]}`).join(";");

      const exclude: string[] = [];
      if (options.avoidHighways) exclude.push("motorway");
      if (options.avoidTolls) exclude.push("toll");
      if (options.avoidFerries) exclude.push("ferry");

      const url = new URL(`${OSRM_URL}/trip/v1/driving/${coords}`);
      url.searchParams.set("overview", "full");
      url.searchParams.set("geometries", "geojson");
      url.searchParams.set("steps", "true");
      url.searchParams.set("source", "first");
      url.searchParams.set("destination", "last");
      url.searchParams.set("roundtrip", "false");
      if (exclude.length > 0) url.searchParams.set("exclude", exclude.join(","));

      // Keep falling through on HTTP errors for optimizers of unknown extent.
      const data = await fetchOsrmPath<OsrmTripResponse>(
        http,
        url,
        "OSRM trip",
        this?.getCoverage?.()?.length ? OSRM_NO_TRIP_CODES : undefined,
      );
      if (data === null) return { waypoints, routes: [], activeRouteIndex: 0 };
      if (data.code !== "Ok" || data.trips.length === 0) {
        throw new Error("OSRM returned no trips");
      }
      if (data.trips.length !== 1) throw new Error("OSRM returned an invalid trip order");

      const optimizedOrder = visitOrderFromTripWaypoints(data.waypoints, waypoints.length);

      return {
        waypoints,
        routes: data.trips.map((r) => ({
          ...transformRoute(r, "driving", options.lang),
          sourceIds: ["osrm"],
        })),
        activeRouteIndex: 0,
        optimizedOrder,
      };
    },
  };
}
