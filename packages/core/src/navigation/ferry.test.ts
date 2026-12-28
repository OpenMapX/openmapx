import { describe, expect, it } from "vitest";
import type { LngLat } from "../types/geometry";
import type { Route, RouteStep } from "../types/routing";
import { isOnFerry } from "./ferry";
import { navOptionsForMode } from "./options";
import { processFix } from "./processFix";
import type { NavProgress, NavTickState } from "./types";

const METERS_PER_DEGREE = 111_195;
/** `along` metres east of the start, `north` metres beside the line. */
const at = (along: number, north = 0): LngLat => [
  along / METERS_PER_DEGREE,
  north / METERS_PER_DEGREE,
];

/** Roads and ferries one after the other, each up to so many metres from the start. */
function routeVia(...parts: [endMeters: number, kind: "road" | "ferry"][]): Route {
  let start = 0;
  const steps = parts.map(([end, kind]): RouteStep => {
    const from = start;
    start = end;
    return {
      instruction: kind === "ferry" ? "Take the ferry." : "Drive east.",
      distance: end - from,
      duration: (end - from) / 10,
      coordinates: [at(from), at(end)],
      ferry: kind === "ferry" || undefined,
    };
  });
  const geometry = [at(0), ...parts.map(([end]) => at(end))];
  steps.push({ instruction: "Arrive.", distance: 0, duration: 0, coordinates: [at(start)] });
  return { distance: start, duration: start / 10, geometry, legs: [], steps, mode: "driving" };
}

/** Follows positions a second apart and says when the trip asked for another route. */
function follow(route: Route, positions: LngLat[], startOffsetMeters = 0, offRouteScore = 0) {
  const options = { ...navOptionsForMode("driving"), startOffsetMeters };
  let state: NavTickState = {
    offRouteScore,
    lastRerouteAtMs: null,
    rerouteBackoffMs: 0,
    spokenCues: [],
  };
  let offRoute = 0;
  let reroutes = 0;
  let stillOff = false;
  let progress: NavProgress | null = null;
  const prompts: string[] = [];
  for (const [i, coords] of positions.entries()) {
    const fix = { coords, accuracy: 8, speed: 10, timestampMs: i * 1_000 };
    const result = processFix(route, fix, state, options);
    state = result.nextState;
    if (result.offRoute) offRoute++;
    if (result.needsReroute) reroutes++;
    if (result.voiceCue) prompts.push(result.voiceCue.step.instruction);
    stillOff = result.offRoute;
    progress = result.progress;
  }
  const visitedMeters = Math.round(state.visitedMeters ?? 0);
  const { onFerry, strayed } = progress ?? {};
  return { offRoute, reroutes, stillOff, onFerry, strayed, prompts, visitedMeters };
}

const metres = (from: number, to: number) =>
  Array.from({ length: Math.abs(to - from) / 10 }, (_, i) => from + Math.sign(to - from) * 10 * i);

describe("a crossing by ferry", () => {
  const crossing = routeVia([1_000, "road"], [13_000, "ferry"], [16_000, "road"]);
  /** A course that bends up to 400 m away from the line on the map. */
  const course = (along: number) =>
    at(along, 400 * Math.max(0, Math.min(1, (along - 1_000) / 1_500, (13_000 - along) / 1_500)));
  const kept = { offRoute: 0, reroutes: 0 };
  const inland = metres(0, -1_000).map((along) => at(along));

  it("goes on while the ship is beside the line on the map", () => {
    expect(follow(crossing, metres(0, 16_000).map(course))).toMatchObject({
      ...kept,
      onFerry: false,
    });
    // The same course on a road is another road.
    const road = routeVia([1_000, "road"], [13_000, "road"], [16_000, "road"]);
    expect(follow(road, metres(0, 16_000).map(course)).reroutes).toBeGreaterThan(0);
  });

  it("goes on when the ship turns round, and after a car deck without reception", () => {
    const positions = [...metres(0, 900), ...metres(3_000, 5_000), ...metres(5_000, 4_000)];
    expect(follow(crossing, positions.map(course))).toMatchObject(kept);
  });

  it("goes on with a route that was planned aboard", () => {
    const rest = routeVia([6_000, "ferry"], [9_000, "road"]);
    const positions = metres(0, 4_000).map((along) => at(along, 400));
    expect(follow(rest, positions, 400)).toMatchObject(kept);
    // Asked for at the pier, it is no route for whoever is first seen inland.
    const late = inland.slice(50).map(([lng]): LngLat => [lng * 2, 0]);
    expect(follow(rest, late).reroutes).toBeGreaterThan(0);
    // Where it was asked for says nothing about the landing.
    const landed = metres(700, 800).map((north) => at(6_000, north));
    expect(follow(rest, [...positions, ...landed], 400).stillOff).toBe(true);
  });

  it("shows the ship where it is, a kilometre beside the line", () => {
    const pier = metres(0, 1_000).map((along) => at(along));
    const north = metres(5_000, 7_000).map((along) => at(along, 1_000));
    const aboard = follow(crossing, [...pier, ...north]);
    expect(aboard).toMatchObject({ ...kept, onFerry: true, strayed: { coords: north.at(-1) } });
    // East, as the ship sails, and no prompt for the landing that the line would count down to.
    expect(aboard.strayed?.heading).toBeCloseTo(90);
    expect(aboard.prompts).toEqual(follow(crossing, pier).prompts);
    // On the line and on the road behind it, the position is the one on the route again.
    const landed = metres(13_000, 13_100).map((along) => at(along));
    expect(follow(crossing, [...pier, ...north, ...landed]).strayed).toBeUndefined();
  });

  it("takes no stop for visited by a position beside the line", () => {
    const toPier = metres(0, 300).map((along) => at(along));
    const aboard = metres(3_000, 3_500).map((along) => at(along, 400));
    // The 35 m that count as being there are included.
    expect(follow(crossing, [...toPier, ...aboard])).toMatchObject({
      ...kept,
      visitedMeters: 325,
    });
    const landed = metres(13_000, 13_100).map((along) => at(along));
    expect(follow(crossing, [...toPier, ...aboard, ...landed])).toMatchObject({
      ...kept,
      visitedMeters: 13_125,
    });
  });

  it("stays on the crossing out when the one back is nearer", () => {
    const line = [at(0), at(1_000), at(13_000), at(13_000, 600), at(1_000, 600)];
    const steps = [false, true, false, true].map((ferry, i): RouteStep => {
      const coordinates = line.slice(i, i + 2);
      const [distance = 0] = [[1_000, 12_000, 600, 12_000][i]];
      return { instruction: "Go on.", distance, duration: distance / 10, coordinates, ferry };
    });
    const round = { ...crossing, distance: 25_600, geometry: line, steps };
    const positions = [
      ...metres(0, 1_000).map((along) => at(along)),
      ...metres(2_000, 8_000).map(course),
    ];
    const { visitedMeters, ...result } = follow(round, positions);
    expect(result).toMatchObject(kept);
    expect(visitedMeters).toBeLessThan(2_000);
  });

  it("keeps a prompt until the position is on the route again", () => {
    const toQuay = routeVia([1_000, "road"], [13_000, "ferry"]);
    const pier = metres(0, 1_000).map((along) => at(along));
    const landing = (north: number) => metres(12_800, 13_000).map((along) => at(along, north));
    const beside = follow(toQuay, [...pier, ...landing(80)]);
    expect(beside).toMatchObject(kept);
    expect(beside.prompts).not.toContain("Arrive.");
    expect(follow(toQuay, [...pier, ...landing(0)]).prompts).toContain("Arrive.");
  });

  it("goes on at a berth beside the end of the line", () => {
    const pier = metres(0, 1_000).map((along) => at(along));
    expect(
      follow(crossing, [...pier, ...metres(12_900, 13_030).map((along) => at(along, 80))]),
    ).toMatchObject({ ...kept, onFerry: true });
  });

  it("does not take back who turned inland before the harbour and drives along the water", () => {
    const harbour = routeVia([4_000, "road"], [16_000, "ferry"], [19_000, "road"]);
    const drive = [
      ...metres(0, 3_200).map((along) => at(along)),
      ...metres(0, 400).map((north) => at(3_200, north)),
      ...metres(3_200, 6_000).map((along) => at(along, 400)),
    ];
    expect(follow(harbour, drive).stillOff).toBe(true);
  });

  it("asks for another route when the driver turns away at the pier", () => {
    const away = metres(0, 1_000).map((north) => at(1_000 + north / 4, north));
    expect(follow(crossing, [...metres(0, 900).map(course), ...away]).reroutes).toBeGreaterThan(0);
    const fromPier = routeVia([12_000, "ferry"], [15_000, "road"]);
    expect(follow(fromPier, inland).reroutes).toBeGreaterThan(0);
  });

  it("still knows that the driver left when no route could be asked for", () => {
    const { scoreThreshold } = navOptionsForMode("driving").reroute;
    const atSea = [at(3_000, 400)];
    const rest = routeVia([12_000, "ferry"], [15_000, "road"]);
    expect(follow(rest, atSea)).toMatchObject(kept);
    expect(follow(rest, atSea, 0, scoreThreshold).reroutes).toBe(1);
  });

  it("asks for another route along the water before the harbour", () => {
    const detour = routeVia([4_000, "road"], [16_000, "ferry"], [19_000, "road"]);
    const shore = metres(6_000, 7_000).map((along) => at(along, 400));
    expect(
      follow(detour, [...metres(0, 1_000).map((along) => at(along)), ...shore]).reroutes,
    ).toBeGreaterThan(0);
  });

  it("knows the whole crossing when it takes several steps", () => {
    const steps = routeVia([1_000, "road"], [1_030, "ferry"], [13_000, "ferry"], [16_000, "road"]);
    expect([990, 1_010, 2_000, 12_900, 14_000].map((along) => isOnFerry(steps, along))).toEqual([
      false,
      true,
      true,
      true,
      false,
    ]);
    const positions = metres(0, 3_000).map(course);
    expect(follow(steps, positions)).toMatchObject(kept);
  });
});
