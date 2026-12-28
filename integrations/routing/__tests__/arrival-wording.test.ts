import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { nth } from "@openmapx/integration-framework/testing";
import type {
  DirectionsResult,
  Route,
  RouteStep,
  RoutingProvider,
} from "@openmapx/provider-kit/routing";
import { describe, expect, it } from "vitest";
import { wordStopArrivals } from "../arrival-wording.js";
import { createRoutingOrchestrator } from "../orchestrator.js";
import { runSchedulePlan } from "../schedule-plan.js";
import { parseScheduleRequest } from "../schedule-request.js";

const WAYPOINTS: [number, number][] = [
  [6.96, 50.94],
  [7.1, 50.73],
  [6.08, 50.77],
];

const START = "Drive east on Destination Road.";
const DESTINATION: RouteStep = {
  distance: 0,
  duration: 0,
  coordinates: [],
  instruction: "You have arrived at your destination.",
  maneuver: { type: "arrive" },
  verbalAlert: "Destination",
  verbalPre: "You have arrived at your destination.",
  verbalPost: "Goodbye.",
};

/** What Valhalla says on every leg: a start that already names the arrival, and the arrival. */
function engineSteps(modifier?: string): RouteStep[] {
  return [
    {
      distance: 100,
      duration: 10,
      coordinates: [],
      instruction: START,
      maneuver: { type: "depart" },
      verbalPre: `${START} Then Destination`,
    },
    { ...DESTINATION, maneuver: { type: "arrive", ...(modifier && { modifier }) } },
  ];
}

/** An engine that joins its legs unchanged. `atEnd` follows its last arrival. */
function engine(modifier?: string, atEnd: RouteStep[] = []): RoutingProvider {
  const getRoute: RoutingProvider["getRoute"] = async (waypoints) => {
    const legs = waypoints.slice(1).map((to, index) => ({
      distance: 200,
      duration: 20,
      geometry: [nth(waypoints, index), to],
      steps: [...engineSteps(modifier), ...(index === waypoints.length - 2 ? atEnd : [])],
    }));
    const route: Route = {
      distance: 200,
      duration: 20,
      geometry: waypoints,
      legs,
      steps: legs.flatMap((leg) => leg.steps),
      mode: "driving",
    };
    return { waypoints, routes: [route], activeRouteIndex: 0 } satisfies DirectionsResult;
  };
  return { id: "engine", supportedModes: ["driving"], getRoute, optimizeRoute: getRoute };
}

const served = (provider: RoutingProvider) =>
  nth(
    createRoutingOrchestrator({
      getProviderOrder: () => [],
      getIntegrationsByDomain: () => [
        { id: "engine", providers: new Map([["routing", [provider]]]) },
      ],
    } as unknown as HostIntegrationContext).getRoutingProviders("driving"),
    0,
  );

const said = (steps: RouteStep[]) =>
  steps.map((step) => [step.instruction, step.verbalAlert, step.verbalPre, step.verbalPost]);

const atDestination = said(engineSteps());
const atStop = (text: string) => [
  [START, undefined, `${START} Then ${text}`, undefined],
  [text, undefined, undefined, undefined],
];

describe("the arrival at a stop on the way", () => {
  it.each([
    ["en", undefined, "Arrive at your stop"],
    ["en-US", "right", "Your stop is on the right"],
    ["de", undefined, "Ankunft am Zwischenstopp"],
    ["de", "slight left", "Zwischenstopp auf der linken Seite"],
    [undefined, "left", "Your stop is on the left"],
  ])("is worded as such for %s, side %s", async (lang, modifier, text) => {
    const { provider } = served(engine(modifier));
    for (const plan of [provider.getRoute, provider.optimizeRoute]) {
      const { routes } = (await plan?.(WAYPOINTS, "driving", { lang })) as DirectionsResult;
      const route = nth(routes, 0);
      expect(said(route.steps)).toEqual([...atStop(text), ...atDestination]);
      expect(route.legs.map((leg) => said(leg.steps))).toEqual([atStop(text), atDestination]);
    }
  });

  it.each(["fr", "enm"])("stays as the engine wrote it in %s, without texts here", async (lang) => {
    const { provider } = served(engine());
    const { routes } = await provider.getRoute(WAYPOINTS, "driving", { lang });
    expect(said(nth(routes, 0).steps)).toEqual([...atDestination, ...atDestination]);
  });

  it("is not the one at the destination, also where the engine goes on after it", async () => {
    const note: RouteStep = {
      ...DESTINATION,
      instruction: "Mind the steps.",
      maneuver: { type: "notification" },
    };
    const { provider } = served(engine(undefined, [note]));
    const last = [...atDestination, ...said([note])];
    const trip = nth((await provider.getRoute(WAYPOINTS, "driving")).routes, 0);
    expect(said(trip.steps)).toEqual([...atStop("Arrive at your stop"), ...last]);
    expect(said(nth(trip.legs, 1).steps)).toEqual(last);
    const direct = await provider.getRoute(WAYPOINTS.slice(0, 2), "driving");
    expect(said(nth(direct.routes, 0).steps)).toEqual(last);
  });

  it("is found among steps that the engine lists differently for the route and its legs", () => {
    const [start, end] = engineSteps() as [RouteStep, RouteStep];
    const note: RouteStep = { ...DESTINATION, maneuver: { type: "notification" } };
    const leg = (steps: RouteStep[]) => ({ distance: 1, duration: 1, geometry: [], steps });
    const legs = [leg([start, note, end]), leg([start, end])];
    const route = { distance: 2, duration: 2, geometry: [], mode: "driving", legs } as unknown;
    const arrivals = (steps: RouteStep[]) =>
      wordStopArrivals({ ...(route as Route), steps })
        .steps.filter((step) => step.maneuver?.type === "arrive")
        .map((step) => step.instruction);
    expect(arrivals([start, end, end])).toEqual(["Arrive at your stop", end.instruction]);
    // Without the arrival at the stop, the one left is at the destination.
    expect(arrivals([start, end])).toEqual([end.instruction]);
  });

  it.each([
    ["Turn right. Then Destination", "Turn right. Then Arrive at your stop"],
    ["Turn right. Then You are there.", "Turn right. Then Arrive at your stop"],
    [
      "Links abbiegen. Dann, in 1,5 Kilometern, Destination",
      "Links abbiegen. Dann, in 1,5 Kilometern, Arrive at your stop",
    ],
    ["Turn right onto Destination", "Turn right onto Destination"],
  ])("replaces its phrase in the step before only where the engine joined it: %s", (text, want) => {
    const [start, end] = engineSteps() as [RouteStep, RouteStep];
    const leg = (steps: RouteStep[]) => ({ distance: 1, duration: 1, geometry: [], steps });
    const joined = [
      { ...start, verbalSuccinct: text },
      { ...end, verbalPre: "You are there." },
    ];
    const legs = [leg(joined), leg(joined)];
    const steps = [...joined, ...joined];
    const route = { distance: 2, duration: 2, geometry: [], mode: "driving", legs, steps } as Route;
    expect(nth(wordStopArrivals(route).steps, 0).verbalSuccinct).toBe(want);
  });

  it("is worded as such on a timed trip, whose legs are planned one by one", async () => {
    const request = parseScheduleRequest({
      waypoints: WAYPOINTS,
      schedules: [null, { departAfter: "2026-09-01T12:00" }, null],
      departAt: "2026-09-01T09:00",
      lang: "de",
    });
    const { routes } = await runSchedulePlan(request, [
      { ...served(engine("right")), coverage: "covered" },
    ]);
    expect(said(nth(routes, 0).steps)).toEqual([
      ...atStop("Zwischenstopp auf der rechten Seite"),
      ...atDestination,
    ]);
  });
});
