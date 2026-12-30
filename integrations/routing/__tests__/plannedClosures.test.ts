import type { LngLat, RoadConditionEvent, Route, RoutingOptions } from "@openmapx/core";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_TRIP_CLOSURE_PLANS } from "../planned-closures.js";
import { dataManagerTokenFile } from "./support/data-manager-token.js";
import { boundEvent, effect } from "./support/road-condition.js";
import {
  createDirectionsResult,
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
  type RoutingProviderFixture,
} from "./support/routing-handler-contract.js";

const route = (geometry: LngLat[]): Route =>
  ({ geometry, duration: 600, mode: "driving" }) as unknown as Route;
/** Straight north through the closed carriageway. */
const THROUGH = route([
  [6.8, 51.19],
  [6.8, 51.22],
]);
/** Around it, 200 m east. */
const AROUND = route([
  [6.8, 51.19],
  [6.803, 51.19],
  [6.803, 51.22],
  [6.8, 51.22],
]);

function planned(mode: "active" | "shadow", url: string) {
  const query = new URL(url).searchParams;
  return {
    schemaVersion: 1,
    mode,
    evaluatedAt: "2026-09-11T12:00:00.000Z",
    at: query.get("at"),
    through: query.get("through"),
    policyRevision: "p1",
    validUntil: "2099-01-01T00:00:00.000Z",
    closures: [
      {
        id: "oc:situation:fr:1#fr1/closure",
        source: "fr",
        localAccess: false,
        validity: { status: "active" as const },
        validUntil: "2099-01-01T00:00:00.000Z",
        samples: [
          { lon: 6.8, lat: 51.2, heading: 0 },
          { lon: 6.8, lat: 51.2009, heading: 0 },
        ],
      },
    ],
    unrepresentable: 0,
  };
}

/** A road closed now to all but local access. */
function localAccessRoad(...coordinates: LngLat[]) {
  const applicability = { kind: "all" as const, except: [{ usage: "local_access" as const }] };
  return boundEvent(
    { id: "local:1", geometry: { type: "LineString", coordinates } },
    effect("local:1/closure", "closure", { applicability }),
    { applicability },
  );
}

/** One fast charger half way along the long EV trip. */
const CHARGER = {
  id: "oc:feature:nl-ndw-charging:NL-ABC-1",
  name: "Charger",
  coordinates: [1.35, 50],
  payment: [],
  authentication: [],
  closed: false,
  planned: false,
  evses: [
    {
      key: "e1",
      quantity: 1,
      capabilities: [],
      parkingRestrictions: [],
      connectors: [
        {
          key: "e1/1",
          standard: "IEC_62196_T2_COMBO",
          current: "dc",
          maxPowerKw: 150,
          tariffIds: [],
          stale: false,
        },
      ],
    },
  ],
  tariffs: [],
  sources: [],
  attributions: [],
};

function environment(
  mode: "active" | "shadow" | "down",
  provider: Partial<RoutingProviderFixture> = {},
  closureEvents: RoadConditionEvent[] = [],
) {
  const getRoute = vi.fn(async (_w: LngLat[], _m: string, options: RoutingOptions) =>
    createDirectionsResult([options.directedExclusions?.length ? AROUND : THROUGH]),
  );
  const httpGet = vi.fn(async (url: string) => {
    if (mode === "down") throw new Error("data-manager unreachable");
    expect(url).toContain("/traffic/conditions/closures?");
    return planned(mode, url);
  });
  const env = createRoutingHandlerEnvironment({
    routingProviders: [
      {
        integrationId: "routing-valhalla",
        providerId: "valhalla",
        supportsExclusions: true,
        supportsDirectedExclusions: true,
        supportsTimeAware: true,
        ...provider,
        getRoute,
      },
    ],
    closureEvents,
    additionalIntegrations: {
      "charging-sites": [
        {
          id: "openconditions",
          providers: new Map([
            [
              "charging-sites",
              [
                {
                  id: "openconditions",
                  searchSites: async () => ({ sites: [CHARGER] }),
                  getSite: async () => null,
                },
              ],
            ],
          ]),
        },
      ],
    },
    contextOverrides: {
      http: { get: httpGet } as never,
      getRequiredService: () => ({ url: "http://openmapx-data-manager:4000" }) as never,
    },
  });
  return { env, getRoute, httpGet };
}

const query = {
  waypoints: "6.8,51.19;6.8,51.22",
  avoidClosures: "true",
  departAt: "2026-09-12T08:00",
};

describe("/directions: a planned car trip and the closures in force then", () => {
  beforeEach(() => vi.stubEnv("DATA_MANAGER_TOKEN_FILE", dataManagerTokenFile("token")));
  afterEach(() => vi.unstubAllEnvs());

  it("plans again around a closure the first route travels", async () => {
    const { env, getRoute, httpGet } = environment("active");
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")({ query }, reply);

    expect(httpGet).toHaveBeenCalledOnce();
    expect(getRoute).toHaveBeenCalledTimes(2);
    expect(getRoute.mock.calls[1]?.[2].directedExclusions).toEqual([
      { point: [6.8, 51.2], heading: 0 },
      { point: [6.8, 51.2009], heading: 0 },
    ]);
    const body = reply.body as { routes: Route[]; roadConditionImpact: { reasons: string[] } };
    expect(body.routes[0]?.geometry).toEqual(AROUND.geometry);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
  });

  it("keeps the first route, reporting the closure, when no route avoids it", async () => {
    const { env, getRoute } = environment("active");
    getRoute.mockImplementation(async (_w: LngLat[], _m: string, options: RoutingOptions) =>
      createDirectionsResult(options.directedExclusions?.length ? [] : [THROUGH]),
    );
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")({ query }, reply);

    expect(getRoute).toHaveBeenCalledTimes(2);
    const body = reply.body as { routes: Route[]; roadConditionImpact: { reasons: string[] } };
    expect(body.routes[0]?.geometry).toEqual(THROUGH.geometry);
    expect(body.roadConditionImpact.reasons).not.toContain("planned_closures_avoided");
  });

  it("reads an arrival time in the zone of the destination, as the engine does", async () => {
    const { env, httpGet } = environment("active");
    // Paris to London, which is an hour behind.
    const waypoints = "2.35,48.86;-0.12,51.5";
    await env.getHandler("/directions")(
      { query: { waypoints, avoidClosures: "true", arriveBy: "2026-09-12T00:05" } },
      createRoutingTestReply(),
    );
    expect(httpGet).toHaveBeenCalledOnce();
    expect(httpGet.mock.calls[0]?.[0]).toContain("through=2026-09-11T23%3A05");
  });

  it("only evaluates closures in shadow mode", async () => {
    const { env, getRoute } = environment("shadow");
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")({ query }, reply);

    expect(getRoute).toHaveBeenCalledOnce();
    const body = reply.body as { routes: Route[]; roadConditionImpact: { reasons: string[] } };
    expect(body.routes[0]?.geometry).toEqual(THROUGH.geometry);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_shadow");
  });

  it("answers with the first route and says the closures were unavailable", async () => {
    const { env, getRoute } = environment("down");
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")({ query }, reply);

    expect(getRoute).toHaveBeenCalledOnce();
    const body = reply.body as { roadConditionImpact: { reasons: string[] } };
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
  });

  it("checks an upcoming closure even when leaving now", async () => {
    const { env, getRoute, httpGet } = environment("active");
    httpGet.mockImplementation(async (url) => {
      const response = planned("active", url);
      const start = new Date(Date.parse(response.at ?? "") + 60000).toISOString();
      return {
        ...response,
        closures: response.closures.map((c) => ({ ...c, validity: { ...c.validity, start } })),
      };
    });
    await env.getHandler("/directions")(
      { query: { waypoints: query.waypoints, avoidClosures: "true" } },
      createRoutingTestReply(),
    );
    expect(getRoute).toHaveBeenCalledTimes(2);
  });

  it("distinguishes an unconfigured feed from a failed read when leaving now", async () => {
    for (const status of [501, 503]) {
      const { env, httpGet } = environment("active");
      httpGet.mockRejectedValue(Object.assign(new Error("not available"), { status }));
      const reply = createRoutingTestReply();
      await env.getHandler("/directions")(
        { query: { waypoints: query.waypoints, avoidClosures: "true" } },
        reply,
      );
      const body = reply.body as { roadConditionImpact?: { reasons: string[] } };
      expect(
        body.roadConditionImpact?.reasons.includes("planned_closures_unavailable") ?? false,
      ).toBe(status === 503);
    }
  });

  it("distinguishes no feed from partial coverage on a wide depart-now trip", async () => {
    const wide = route([
      [-9.1, 38.7],
      [13.4, 52.5],
    ]);
    for (const status of [501, 503, 200]) {
      const { env, httpGet, getRoute } = environment("active");
      getRoute.mockResolvedValue(createDirectionsResult([wide]));
      if (status !== 200)
        httpGet.mockRejectedValue(Object.assign(new Error("not available"), { status }));
      const reply = createRoutingTestReply();
      await env.getHandler("/directions")(
        { query: { waypoints: "-9.1,38.7;13.4,52.5", avoidClosures: "true" } },
        reply,
      );
      expect(httpGet).toHaveBeenCalledOnce();
      const bounds = new URL(httpGet.mock.calls[0]?.[0] ?? "").searchParams;
      expect(Number(bounds.get("east")) - Number(bounds.get("west"))).toBeLessThanOrEqual(20);
      expect(Number(bounds.get("west"))).toBeLessThan(-9.1);
      expect(Number(bounds.get("east"))).toBeGreaterThan(-9.1);
      const body = reply.body as { roadConditionImpact?: { reasons: string[] } };
      expect(
        body.roadConditionImpact?.reasons.includes("planned_closures_unavailable") ?? false,
      ).toBe(status !== 501);
    }
  });

  it("avoids a known closure even if the answer is incomplete", async () => {
    const { env, getRoute, httpGet } = environment("active");
    httpGet.mockImplementation(async (url) => ({ ...planned("active", url), complete: false }));
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")({ query }, reply);
    expect(getRoute).toHaveBeenCalledTimes(2);
    expect(
      (reply.body as { roadConditionImpact: { reasons: string[] } }).roadConditionImpact.reasons,
    ).toContain("planned_closures_unavailable");
  });

  it("rechecks active closures when a live route still crosses them", async () => {
    const { env, getRoute, httpGet } = environment("active");
    const reply = createRoutingTestReply();
    await env.getHandler("/directions")(
      { query: { waypoints: query.waypoints, avoidClosures: "true" } },
      reply,
    );
    expect(httpGet).toHaveBeenCalledOnce();
    expect(getRoute).toHaveBeenCalledTimes(2);
  });
});

describe("trips with several parts or with charging", () => {
  beforeEach(() => vi.stubEnv("DATA_MANAGER_TOKEN_FILE", dataManagerTokenFile("token")));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  const HOME: LngLat = [6.7, 51.1];
  const START: LngLat = [6.8, 51.19];
  const STOP: LngLat = [6.8, 51.22];
  const END: LngLat = [6.9, 51.3];
  const LEG_SECONDS = 600;

  /**
   * An engine that takes the closed road from START to STOP unless told
   * otherwise, and closures in force once `closed` says so.
   */
  function timedEnvironment(
    mode: "active" | "down",
    closed = (_at: string) => true,
    closureEvents: RoadConditionEvent[] = [],
  ) {
    const temporal = {
      tripDepartAt: "native",
      tripArriveBy: "native",
      dwell: "native",
      waypointDepartAfter: "emulated",
      waypointArriveBy: "emulated",
      timeDependentTravel: "native",
    } as const;
    const setup = environment(mode, { temporal }, closureEvents);
    setup.getRoute.mockImplementation(async (waypoints, _mode, options) => {
      const way = options.directedExclusions?.length ? AROUND : THROUGH;
      const legs = waypoints.slice(1).map((to, i) => {
        const from = waypoints[i] as LngLat;
        const closable = from[1] === START[1] && to[1] === STOP[1];
        const geometry = closable ? way.geometry : [from, to];
        return { geometry, distance: 4_000, duration: LEG_SECONDS, steps: [] };
      });
      return createDirectionsResult([
        {
          geometry: legs.flatMap((leg, i) => leg.geometry.slice(i && 1)),
          distance: 4_000 * legs.length,
          duration: LEG_SECONDS * legs.length,
          legs,
          steps: [],
          mode: "driving",
        },
      ]);
    });
    if (mode === "active")
      setup.httpGet.mockImplementation(async (url) => {
        const evidence = planned("active", url);
        return closed(instantOf(url)) ? evidence : { ...evidence, closures: [] };
      });
    return setup;
  }

  async function plan(env: ReturnType<typeof environment>["env"], path: string, body: object) {
    const reply = createRoutingTestReply();
    await env.getHandler(path)({ body: { avoidClosures: true, ...body } }, reply);
    return reply.body as {
      routes: Route[];
      stops: { chargeSeconds: number }[];
      roadConditionImpact: { availability: string; reasons: string[] };
    };
  }

  const instantOf = (url: string) => new URL(url).searchParams.get("at") ?? "";
  const askedAt = (httpGet: ReturnType<typeof environment>["httpGet"]) =>
    httpGet.mock.calls.map(([url]) => instantOf(url));

  it("plans each leg of a timed trip around the closures in force when it starts", async () => {
    const { env, getRoute, httpGet } = timedEnvironment("active");
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, END],
      schedules: [null, { departAfter: "2026-09-12T12:00" }, null],
      departAt: "2026-09-12T08:00",
    });

    expect(askedAt(httpGet)).toEqual(["2026-09-12T06:00:00.000Z", "2026-09-12T10:00:00.000Z"]);
    expect(getRoute.mock.calls.map(([, , options]) => options.departAt)).toEqual([
      "2026-09-12T08:00",
      "2026-09-12T08:00",
      "2026-09-12T12:00",
    ]);
    expect(body.routes[0]?.geometry).toEqual([...AROUND.geometry, END]);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
  });

  it("checks a first leg that starts now before planning the later leg", async () => {
    const { env, getRoute, httpGet } = timedEnvironment("active");
    await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, END],
      schedules: [null, { departAfter: "2099-06-01T12:00" }, null],
    });

    expect(getRoute).toHaveBeenCalledTimes(3);
    const [first, detour, second] = getRoute.mock.calls.map(([, , options]) => options);
    expect(first).toMatchObject({ useLiveTraffic: true });
    expect(first).not.toHaveProperty("departAt");
    expect(detour?.directedExclusions?.length).toBeGreaterThan(0);
    expect(second).toMatchObject({ departAt: "2099-06-01T12:00" });
    expect(askedAt(httpGet)).toEqual([expect.any(String), "2099-06-01T10:00:00.000Z"]);
  });

  it.each([
    { trip: "a fixed time at its stop", stop: { departAfter: "2026-09-12T20:00" }, legs: [1, 0] },
    { trip: "a visit", stop: { dwellSeconds: 3_600 }, legs: [1] },
    { trip: "a later start", start: { departAfter: "2026-09-12T20:00" }, legs: [0, 0] },
  ])("opens a local-access road only to the start of a trip now, with $trip", async (trip) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-09-12T12:00:00Z") });
    // The road leads past the stop too, and the trip ends where it began.
    const closure = localAccessRoad([6.8, 51.1895], [6.8, 51.2205]);
    const { env, getRoute } = timedEnvironment("active", () => false, [closure]);
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, START],
      schedules: [trip.start ?? null, trip.stop ?? null, null],
    });

    const origin = { origin: { snapOntoClosure: true, accessPoints: [START] } };
    expect(getRoute.mock.calls.map(([, , options]) => options.localAccess)).toEqual(
      trip.legs.map((starts) => (starts ? origin : undefined)),
    );
    expect(body.routes[0]?.usesLocalAccessRoad).toBe(trip.start ? undefined : true);
  });

  // The stop lies 67 m behind the closed road, and only an end of the trip may use it.
  it.each([
    { place: "a stop with a fixed time", stop: { departAfter: "2026-09-12T12:00" } },
    { place: "a visit", stop: { dwellSeconds: 3_600 } },
    { place: "the end of the trip", stop: { departAfter: "2026-09-12T12:00" }, end: true },
  ])("keeps a local-access road open only for the trip's ends, not for $place", async (trip) => {
    const NEAR: LngLat = [6.8, 51.2015];
    const { env, getRoute, httpGet } = timedEnvironment("active");
    httpGet.mockImplementation(async (url) => {
      const evidence = planned("active", url);
      return {
        ...evidence,
        closures: evidence.closures.map((closure) => ({ ...closure, localAccess: true })),
      };
    });
    await plan(env, "/directions/schedule", {
      waypoints: trip.end ? [HOME, START, NEAR] : [START, NEAR, END],
      schedules: [null, trip.stop, null],
      departAt: "2026-09-12T08:00",
    });

    // Not the sample next to the stop: the leg would lose its own end.
    expect(
      getRoute.mock.calls.flatMap(([, , options]) => options.directedExclusions ?? []),
    ).toEqual(trip.end ? [] : [{ point: [6.8, 51.2], heading: 0 }]);
  });

  it("does not call closures avoided when another part of the trip was not checked", async () => {
    const { env, httpGet } = timedEnvironment("active");
    httpGet
      .mockImplementationOnce(async (url) => planned("active", url))
      .mockRejectedValueOnce(new Error("data-manager unreachable"));
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, END],
      schedules: [null, { departAfter: "2026-09-12T12:00" }, null],
      departAt: "2026-09-12T08:00",
    });

    expect(httpGet).toHaveBeenCalledTimes(2);
    expect(body.routes[0]?.geometry).toEqual([...AROUND.geometry, END]);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
    expect(body.roadConditionImpact.reasons).not.toContain("planned_closures_avoided");
  });

  // An hour at the second stop: its road closes while the trip is there.
  it.each([
    {
      leaves: "at a chosen time",
      times: { departAt: "2026-09-12T08:00" },
      asked: ["2026-09-12T06:00:00.000Z", "2026-09-12T07:10:00.000Z"],
    },
    { leaves: "now", times: {}, asked: ["2026-09-12T06:00:00.000Z", "2026-09-12T07:10:00.000Z"] },
    {
      leaves: "to arrive by a chosen time",
      times: { arriveBy: "2026-09-12T09:20" },
      asked: ["2026-09-12T06:00:00.000Z", "2026-09-12T07:10:00.000Z"],
    },
  ])("avoids a road that closes before a later part when leaving $leaves", async (trip) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-09-12T06:00:00Z") });
    const { env, getRoute, httpGet } = timedEnvironment(
      "active",
      (at) => at >= "2026-09-12T07:00:00.000Z",
    );
    const body = await plan(env, "/directions/schedule", {
      waypoints: [HOME, START, STOP],
      schedules: [null, { dwellSeconds: 3_600 }, null],
      ...trip.times,
    });

    expect(askedAt(httpGet)).toEqual(trip.asked);
    // The trip stays one request to the engine, asked once more.
    expect(getRoute.mock.calls.map(([waypoints]) => waypoints.length)).toEqual([3, 3]);
    expect(body.routes[0]?.geometry).toEqual([HOME, ...AROUND.geometry]);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
  });

  it("checks the later parts again when a detour delays them", async () => {
    // Ten minutes of driving and a visit of ten: the second part leaves at 08:20
    // on a road that closes at 08:30, or at 08:40 after a detour of half an hour.
    const NEXT: LngLat = [6.8, 51.25];
    const { env, getRoute, httpGet } = timedEnvironment("active");
    getRoute.mockImplementation(async (waypoints, _mode, options) => {
      const legs = waypoints.slice(1).map((to, i) => {
        const from = waypoints[i] as LngLat;
        const around = options.directedExclusions?.some(
          ({ point: [, lat] }) => lat > from[1] && lat < to[1],
        );
        const geometry: LngLat[] = around
          ? [from, [6.803, from[1]], [6.803, to[1]], to]
          : [from, to];
        return { geometry, distance: 4_000, duration: around ? 1_800 : 600, steps: [] };
      });
      return createDirectionsResult([
        {
          geometry: legs.flatMap((leg, i) => leg.geometry.slice(i && 1)),
          distance: 8_000,
          duration: legs.reduce((sum, leg) => sum + leg.duration, 0),
          legs,
          steps: [],
          mode: "driving",
        },
      ]);
    });
    httpGet.mockImplementation(async (url) => {
      const evidence = planned("active", url);
      const [closure] = evidence.closures;
      const later = {
        ...closure,
        id: "oc:situation:fr:2#fr2/closure",
        samples: [{ lon: 6.8, lat: 51.235, heading: 0 }],
      } as (typeof evidence.closures)[number];
      if (instantOf(url) >= "2026-09-12T06:30:00.000Z") evidence.closures.push(later);
      return evidence;
    });
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, NEXT],
      schedules: [null, { dwellSeconds: 600 }, null],
      departAt: "2026-09-12T08:00",
    });

    expect(askedAt(httpGet)).toEqual([
      "2026-09-12T06:00:00.000Z",
      "2026-09-12T06:20:00.000Z",
      // Each detour extends its leg beyond the original time range.
      "2026-09-12T06:00:00.000Z",
      "2026-09-12T06:40:00.000Z",
      "2026-09-12T06:40:00.000Z",
    ]);
    expect(getRoute.mock.calls.map(([, , options]) => options.directedExclusions?.length)).toEqual([
      undefined,
      2,
      3,
    ]);
    expect(body.routes[0]?.geometry).toContainEqual([6.803, 51.25]);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
    expect(body.roadConditionImpact.reasons).not.toContain("planned_closure_on_route");
  });

  it("leaves a road that closes only after its part of the trip", async () => {
    const { env, getRoute } = timedEnvironment("active", (at) => at >= "2026-09-12T07:00:00.000Z");
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, END],
      schedules: [null, { dwellSeconds: 3_600 }, null],
      departAt: "2026-09-12T08:00",
    });

    expect(getRoute).toHaveBeenCalledOnce();
    expect(body.routes[0]?.geometry).toEqual([...THROUGH.geometry, END]);
  });

  it("stops planning again after its share for the whole trip and says so", async () => {
    const { env, getRoute } = timedEnvironment("active");
    const rounds = MAX_TRIP_CLOSURE_PLANS + 1;
    const body = await plan(env, "/directions/schedule", {
      waypoints: Array.from({ length: rounds }, () => [START, STOP]).flat(),
      schedules: [{ departAfter: "2026-09-12T08:00" }, ...Array(2 * rounds - 1).fill(null)],
      departAt: "2026-09-12T08:00",
    });

    const again = getRoute.mock.calls.filter(([, , options]) => options.directedExclusions);
    expect(again).toHaveLength(MAX_TRIP_CLOSURE_PLANS);
    expect(getRoute).toHaveBeenCalledTimes(2 * rounds - 1 + MAX_TRIP_CLOSURE_PLANS);
    expect(body.roadConditionImpact).toMatchObject({
      availability: "limited",
      reasons: expect.arrayContaining(["planned_closures_avoided", "planned_closure_on_route"]),
    });
  });

  it.each([
    { stop: "fixed time", schedule: { departAfter: "2026-09-12T12:00" }, asked: 1 },
    // The parts of one route are asked about together.
    { stop: "visit", schedule: { dwellSeconds: 3_600 }, asked: 2 },
  ])("does not wait again when the closures do not answer a trip with a $stop", async (trip) => {
    const { env, httpGet } = timedEnvironment("down");
    const body = await plan(env, "/directions/schedule", {
      waypoints: [START, STOP, END],
      schedules: [null, trip.schedule, null],
      departAt: "2026-09-12T08:00",
    });

    expect(httpGet).toHaveBeenCalledTimes(trip.asked);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
  });

  it("plans an EV trip around the closures in force at departure", async () => {
    const { env, getRoute } = timedEnvironment("active");
    const body = await plan(env, "/directions/ev", {
      waypoints: [START, STOP],
      vehicleId: "volkswagen:id_4:2024:id_4",
      socStartPct: 80,
      departAt: "2026-09-12T08:00",
    });

    expect(getRoute).toHaveBeenCalledTimes(2);
    expect(body.routes[0]?.geometry).toEqual(AROUND.geometry);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
  });

  /** 300 km east with a fast charger half way, on a road that closes behind the charger. */
  function chargingEnvironment(
    mode: "active" | "down",
    closed?: (at: string) => boolean,
    closureEvents?: RoadConditionEvent[],
  ) {
    const setup = timedEnvironment(mode, undefined, closureEvents);
    const detour: LngLat = [2.25, 50.05];
    setup.getRoute.mockImplementation(async (waypoints, _mode, options) => {
      const legs = waypoints.slice(1).map((to, i) => {
        const from = waypoints[i] as LngLat;
        const between = [0.45, 0.9, 1.35, 1.8, detour[0]]
          .filter((lng) => lng > from[0] && lng < to[0])
          .map((lng): LngLat => {
            return lng === detour[0] && options.directedExclusions?.length ? detour : [lng, 50];
          });
        const geometry = [from, ...between, to];
        return { geometry, distance: 150_000, duration: 6_000, steps: [] };
      });
      return createDirectionsResult([
        {
          geometry: legs.flatMap((leg, i) => leg.geometry.slice(i && 1)),
          distance: 300_000,
          // The engine counts the waiting in the route's own duration.
          duration:
            6_000 * legs.length +
            (options.dwellSeconds ?? []).reduce<number>((sum, s) => sum + (s ?? 0), 0),
          legs,
          steps: [],
          mode: "driving",
        },
      ]);
    });
    if (mode === "active")
      setup.httpGet.mockImplementation(async (url) => {
        const evidence = planned("active", url);
        const samples = [{ lon: 2, lat: 50, heading: 90 }];
        const inForce = closed?.(instantOf(url)) ? evidence.closures : [];
        return { ...evidence, closures: inForce.map((closure) => ({ ...closure, samples })) };
      });
    return { ...setup, detour };
  }

  const LONG_TRIP = {
    vehicleId: "tesla:model_3:2024:model_3_long_range",
    waypoints: [
      [0, 50],
      [2.7, 50],
    ],
    socStartPct: 40,
    departAt: "2026-09-12T08:00",
  };

  it("reports unchecked future legs after a visit or a charge even when leaving now", async () => {
    const timed = timedEnvironment("active");
    const ev = chargingEnvironment("active");
    const unconfigured = Object.assign(new Error("not configured"), { status: 501 });
    timed.httpGet.mockRejectedValue(unconfigured);
    ev.httpGet.mockRejectedValue(unconfigured);
    const visit = await plan(timed.env, "/directions/schedule", {
      waypoints: [HOME, START, STOP],
      schedules: [null, { dwellSeconds: 3600 }, null],
    });
    const charge = await plan(ev.env, "/directions/ev", { ...LONG_TRIP, departAt: undefined });
    expect(charge.stops).toHaveLength(1);
    expect(visit.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
    expect(charge.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
  });

  it("avoids a road that closes while the car is charging", async () => {
    // Closed from a minute after the car reaches the charger.
    let arrival: number | undefined;
    const { env, getRoute, httpGet, detour } = chargingEnvironment("active", (at) => {
      arrival ??= Date.parse(at) + 6_000_000;
      return Date.parse(at) >= arrival + 60_000;
    });
    const body = await plan(env, "/directions/ev", LONG_TRIP);

    expect(body.stops).toHaveLength(1);
    const charging = body.stops[0]?.chargeSeconds as number;
    // The way to the charger is on the road already asked about at departure.
    const [, second] = askedAt(httpGet).map((at) => Date.parse(at));
    expect((second as number) - (arrival as number)).toBeCloseTo(
      (body.stops[0]?.chargeSeconds as number) * 1_000,
      -4,
    );
    expect(getRoute.mock.calls.map(([waypoints]) => waypoints.length)).toEqual([2, 3, 3]);
    const [direct, ...dwells] = getRoute.mock.calls.map(([, , options]) => options.dwellSeconds);
    expect(direct).toBeUndefined();
    // The engine is told what the session takes as far as it is known by then.
    for (const dwell of dwells) {
      expect(dwell).toEqual([0, expect.any(Number), 0]);
      expect(dwell?.[1]).toBeCloseTo(charging, -2);
    }
    expect(body.routes[0]?.geometry).toContainEqual(detour);
    // Two legs of driving; the charging is counted apart.
    expect(body.routes[0]?.duration).toBe(12_000);
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_avoided");
  });

  /** The way through the charger as the engine answers it, with these places added to its legs. */
  function withDetours(
    { getRoute }: ReturnType<typeof chargingEnvironment>,
    detours: [LngLat[], LngLat[]],
  ) {
    const straight = getRoute.getMockImplementation();
    assert.isDefined(straight, "the engine has no answer");
    getRoute.mockImplementation(async (waypoints, mode, options) => {
      const answer = await straight(waypoints, mode, options);
      if (waypoints.length === 2) return answer;
      const routes = answer.routes.map((route) => {
        const legs = route.legs.map((leg, i) => {
          const [from, ...rest] = leg.geometry;
          return { ...leg, geometry: [from as LngLat, ...(detours[i] ?? []), ...rest] };
        });
        return { ...route, legs, geometry: legs.flatMap((leg) => leg.geometry) };
      });
      return { ...answer, routes };
    });
  }

  it.each([
    ["closes", true],
    ["opens", false],
  ])("goes by when the charging really ends for a road that %s meanwhile", async (_, closes) => {
    // The way to the charger is longer than estimated, so the car charges for longer.
    const detours: [LngLat[], LngLat[]] = [[[0, 50.3]], []];
    let changesAtMs = Number.POSITIVE_INFINITY;
    const run = async () => {
      const setup = chargingEnvironment(
        "active",
        (at) => Date.parse(at) >= changesAtMs === closes && Number.isFinite(changesAtMs),
      );
      withDetours(setup, detours);
      const body = await plan(setup.env, "/directions/ev", LONG_TRIP);
      const estimate = setup.getRoute.mock.calls[1]?.[2].dwellSeconds?.[1] ?? 0;
      return { ...setup, body, estimate, actual: body.stops[0]?.chargeSeconds ?? 0 };
    };
    const open = await run();
    expect(open.actual - open.estimate).toBeGreaterThan(60);

    const arrivalMs = Date.parse(askedAt(open.httpGet)[0] ?? "") + 6_000_000;
    changesAtMs = arrivalMs + ((open.estimate + open.actual) / 2) * 1_000;
    const { body, detour } = await run();
    const { reasons } = body.roadConditionImpact;
    if (closes) {
      expect(body.routes[0]?.geometry).toContainEqual(detour);
      expect(reasons).toContain("planned_closures_avoided");
    } else {
      expect(body.routes[0]?.geometry).not.toContainEqual(detour);
      expect(reasons).not.toContain("planned_closure_on_route");
    }
  });

  it("reports the closures of the direct route when the way through the charger is given up", async () => {
    // Direct, the car arrives with less than its reserve. By the charger it runs empty before.
    const direct = { ...LONG_TRIP, socStartPct: 45 };
    const setup = chargingEnvironment("active", () => true);
    withDetours(setup, [[[0, 51.5]], [[2, 49.9]]]);
    setup.httpGet.mockImplementation(async (url) => {
      const { closures, ...evidence } = planned("active", url);
      // On the way behind the charger, where no detour leads around it.
      const samples = [{ lon: 1.675, lat: 49.95, heading: 103 }];
      return { ...evidence, closures: closures.map((closure) => ({ ...closure, samples })) };
    });
    const body = await plan(setup.env, "/directions/ev", direct);
    expect(setup.getRoute.mock.calls.map(([waypoints]) => waypoints.length)).toContain(3);
    expect(body.stops).toEqual([]);
    expect(body.routes[0]?.legs).toHaveLength(1);
    expect(body.roadConditionImpact.reasons).not.toContain("planned_closure_on_route");
    expect(body.roadConditionImpact.availability).not.toBe("limited");
  });

  it("opens a local-access road to the start of an EV trip now, on the way to the charger too", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-09-12T12:00:00Z") });
    const { env, getRoute } = chargingEnvironment("active", undefined, [
      localAccessRoad([0, 50], [2.7, 50]),
    ]);
    const body = await plan(env, "/directions/ev", { ...LONG_TRIP, departAt: undefined });

    expect(body.stops).toHaveLength(1);
    const origin = { snapOntoClosure: true, accessPoints: [[0, 50]] };
    expect(
      getRoute.mock.calls.map(([waypoints, , options]) => [waypoints.length, options.localAccess]),
    ).toEqual([
      [2, { origin }],
      [3, { origin }],
    ]);
  });

  it("asks for the closures of an EV trip once when they do not answer", async () => {
    const { env, httpGet } = chargingEnvironment("down");
    const body = await plan(env, "/directions/ev", LONG_TRIP);

    expect(body.stops).toHaveLength(1);
    expect(httpGet).toHaveBeenCalledOnce();
    expect(body.roadConditionImpact.reasons).toContain("planned_closures_unavailable");
  });
});
