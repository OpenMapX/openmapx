import type { LngLat, Route, RoutingOptions } from "@openmapx/core";
import type { IntegrationContext } from "@openmapx/integration-framework";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dataManagerTokenFile } from "./__tests__/support/data-manager-token.js";
import {
  avoidPlannedClosures,
  closuresOnRoutes,
  MAX_DIRECTED_EXCLUSIONS,
  type PlannedClosureInput,
  type PlannedClosureOutcome,
  plannedClosureImpact,
  routesBox,
  type TripClosures,
  tripClosures,
} from "./planned-closures.js";

/** A road due north along 6.8 E, sampled every ~100 m from 51.2 N. */
const northbound = (id: string, from = 51.2, count = 3, localAccess = false) => ({
  id,
  source: "fr",
  localAccess,
  validUntil: "2026-09-11T12:10:00.000Z",
  samples: Array.from({ length: count }, (_, i) => ({
    lon: 6.8,
    lat: from + i * 0.0009,
    heading: 0,
  })),
});

const route = (geometry: LngLat[]): Route => ({ geometry }) as unknown as Route;
const NORTH = route([
  [6.8, 51.199],
  [6.8, 51.21],
]);
const SOUTH = route([
  [6.8, 51.21],
  [6.8, 51.199],
]);
/** A parallel road 200 m east, clear of the closure. */
const DETOUR = route([
  [6.8, 51.199],
  [6.803, 51.199],
  [6.803, 51.21],
]);

describe("closuresOnRoutes", () => {
  it("finds a route travelling the closed direction, and only that direction", () => {
    const closure = northbound("c1");
    expect(closuresOnRoutes([NORTH], [closure]).get("c1")).toHaveLength(3);
    expect(closuresOnRoutes([SOUTH], [closure]).size).toBe(0);
    expect(closuresOnRoutes([DETOUR], [closure]).size).toBe(0);
  });

  it("collects the samples every route passed", () => {
    const hits = closuresOnRoutes(
      [
        NORTH,
        route([
          [6.8, 51.1991],
          [6.8, 51.2005],
        ]),
      ],
      [northbound("c1")],
    );
    expect(hits.get("c1")).toHaveLength(3);
  });
});

describe("avoidPlannedClosures", () => {
  const options: RoutingOptions = { departAt: "2026-09-12T08:00" };
  const AT = new Date("2026-09-12T06:00:00.000Z");
  const FAR = "2099-01-01T00:00:00.000Z";
  type Closure = ReturnType<typeof northbound>;

  beforeEach(() => vi.stubEnv("DATA_MANAGER_TOKEN_FILE", dataManagerTokenFile("token")));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  /** Weighs `closures`, of which a read returns those with a sample in its box; only `reads` of them answer. */
  function weigh(
    input: Partial<PlannedClosureInput<{ routes: Route[] }>> & { closures: Closure[] },
    {
      trip,
      validUntil = FAR,
      reads = Infinity,
    }: { trip?: TripClosures; validUntil?: string; reads?: number } = {},
  ) {
    const get = vi.fn(async (url: string, _options: { timeoutMs: number }) => {
      if (get.mock.calls.length > reads) throw new Error("data-manager unreachable");
      const query = new URL(url).searchParams;
      const [west, south, east, north] = ["west", "south", "east", "north"].map((side) =>
        Number(query.get(side)),
      ) as [number, number, number, number];
      return {
        schemaVersion: 1,
        mode: "active",
        evaluatedAt: "2026-09-11T12:00:00.000Z",
        at: query.get("at"),
        policyRevision: "p1",
        validUntil,
        closures: input.closures.filter((c) =>
          c.samples.some((s) => s.lon > west && s.lon < east && s.lat > south && s.lat < north),
        ),
        unrepresentable: 0,
      };
    });
    const ctx = {
      http: { get },
      log: { info: vi.fn(), warn: vi.fn() },
      getRequiredService: () => ({ url: "http://openmapx-data-manager:4000" }),
    } as unknown as IntegrationContext;
    const outcome = avoidPlannedClosures(
      ctx,
      {
        first: { routes: [NORTH] },
        waypoints: [],
        parts: ({ routes }) => [{ paths: routes, at: AT }],
        options,
        plan: vi.fn(),
        ...input,
      },
      trip,
    );
    return Object.assign(outcome, { get });
  }

  it("plans again with the passed samples as directed exclusions", async () => {
    const plan = vi.fn(async (_: RoutingOptions) => ({ routes: [DETOUR] }));
    const { result, outcome } = await weigh({
      closures: [northbound("c1")],
      waypoints: [
        [6.8, 51.19],
        [6.8, 51.22],
      ],
      plan,
    });
    expect(plan).toHaveBeenCalledTimes(1);
    const directed = plan.mock.calls[0]?.[0].directedExclusions ?? [];
    expect(directed.map((d) => d.heading)).toEqual([0, 0, 0]);
    expect(directed.map((d) => d.point[1])).toEqual([
      expect.closeTo(51.2, 7),
      expect.closeTo(51.2009, 7),
      expect.closeTo(51.2018, 7),
    ]);
    expect(plan.mock.calls[0]?.[0].departAt).toBe("2026-09-12T08:00");
    expect(outcome).toMatchObject({ avoided: 1, onRoute: 0, complete: true });
    expect(result.routes[0]).toBe(DETOUR);
  });

  it("does not plan again when no route travels a closure", async () => {
    const plan = vi.fn();
    const { outcome } = await weigh({
      first: { routes: [SOUTH] },
      closures: [northbound("c1")],
      plan,
    });
    expect(plan).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ avoided: 0, onRoute: 0 });
  });

  it("reports a closure still on the route after planning again", async () => {
    const plan = vi.fn(async () => ({ routes: [NORTH] }));
    const { outcome } = await weigh({ closures: [northbound("c1")], plan });
    // The same samples come back, so nothing new is excluded after the first plan.
    expect(plan).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({ avoided: 0, onRoute: 1 });
  });

  it("checks a detour that leaves the area of the first route", async () => {
    const far = route([
      [6.8, 51.199],
      [6.9, 51.199],
      [6.9, 51.21],
    ]);
    const closed = northbound("c2", 51.201);
    const onDetour = { ...closed, samples: closed.samples.map((s) => ({ ...s, lon: 6.9 })) };
    const plan = vi
      .fn(async (_: RoutingOptions) => ({ routes: [DETOUR] }))
      .mockResolvedValueOnce({ routes: [far] });
    const { result, outcome } = await weigh({ closures: [northbound("c1"), onDetour], plan });
    expect(result.routes[0]).toBe(DETOUR);
    expect(plan.mock.calls.map(([{ directedExclusions }]) => directedExclusions?.length)).toEqual([
      3, 6,
    ]);
    expect(outcome).toMatchObject({ avoided: 2, onRoute: 0, complete: true });
  });

  it("does not call a closure avoided when the new route could not be checked", async () => {
    const elsewhere = route([
      [6.8, 51.199],
      [6.9, 51.199],
      [6.9, 51.21],
    ]);
    const weighed = weigh(
      { closures: [northbound("c1")], plan: vi.fn(async () => ({ routes: [elsewhere] })) },
      { reads: 1 },
    );
    const { result, outcome } = await weighed;
    expect(weighed.get).toHaveBeenCalledTimes(2);
    expect(result.routes[0]).toBe(elsewhere);
    expect(outcome).toMatchObject({ onRoute: 0, complete: false });
    expect(plannedClosureImpact(undefined, outcome).reasons).toEqual([
      "planned_closures_unavailable",
    ]);
  });

  it("excludes both directions of a closed road driven out and back", async () => {
    const there = northbound("c1");
    const both = {
      ...there,
      samples: [...there.samples, ...there.samples.map((s) => ({ ...s, heading: 180 }))],
    };
    const plan = vi.fn(async (_: RoutingOptions) => ({ routes: [DETOUR] }));
    await weigh({
      first: { routes: [route([...NORTH.geometry, ...SOUTH.geometry])] },
      closures: [both],
      plan,
    });
    expect(plan.mock.calls[0]?.[0].directedExclusions?.map((d) => d.heading)).toEqual([
      0, 0, 0, 180, 180, 180,
    ]);
  });

  it("does not ask again about an area and time it knows", async () => {
    const plan = vi.fn(async () => ({ routes: [DETOUR] }));
    const weighed = weigh({ closures: [northbound("c1")], plan });
    await weighed;
    // The detour lies within the margin around the first route.
    expect(plan).toHaveBeenCalledOnce();
    expect(weighed.get).toHaveBeenCalledOnce();
  });

  it("leaves only the part unchecked that is too wide to ask about", async () => {
    const wide = route([
      [-9, 40],
      [12, 40],
    ]);
    const plan = vi.fn(async () => ({ routes: [DETOUR] }));
    const weighed = weigh({
      closures: [northbound("c1")],
      parts: ({ routes }) => [
        { paths: [wide], at: AT },
        { paths: routes, at: AT },
      ],
      plan,
    });
    const { result, outcome } = await weighed;
    expect(weighed.get).toHaveBeenCalledOnce();
    expect(result.routes[0]).toBe(DETOUR);
    expect(outcome).toMatchObject({ onRoute: 0, complete: false });
  });

  it("shares the time for closures over the trip", async () => {
    const trip = tripClosures();
    trip.budgetMs = 500;
    const first = weigh({ closures: [] }, { trip });
    await first;
    expect(first.get.mock.calls[0]?.[1].timeoutMs).toBe(500);
    expect(trip.budgetMs).toBeLessThan(500);

    trip.budgetMs = 0;
    const later = weigh({ first: { routes: [route([[7, 52]])] }, closures: [] }, { trip });
    expect((await later).outcome.complete).toBe(false);
    expect(later.get).not.toHaveBeenCalled();
  });

  it("starts no further plan once the time for closures is spent", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const beside = northbound("c2");
    const onDetour = { ...beside, samples: beside.samples.map((s) => ({ ...s, lon: 6.803 })) };
    const plan = vi.fn(async () => {
      vi.advanceTimersByTime(10_000);
      return { routes: [DETOUR] };
    });
    const { result, outcome } = await weigh({ closures: [northbound("c1"), onDetour], plan });
    expect(plan).toHaveBeenCalledOnce();
    expect(result.routes[0]).toBe(DETOUR);
    expect(outcome.onRoute).toBe(1);
  });

  it("says when its evidence has lapsed", async () => {
    const { outcome } = await weigh(
      { closures: [] },
      { validUntil: new Date(Date.now() - 1).toISOString() },
    );
    expect(plannedClosureImpact(undefined, outcome).reasons).toContain(
      "planned_closures_unavailable",
    );
  });

  it("stops at the directed-exclusion budget rather than dropping points", async () => {
    const plan = vi.fn();
    const long = route([
      [6.8, 51.199],
      [6.8, 51.3],
    ]);
    const { outcome } = await weigh({
      first: { routes: [long] },
      closures: [northbound("big", 51.2, MAX_DIRECTED_EXCLUSIONS + 1)],
      plan,
    });
    expect(plan).not.toHaveBeenCalled();
    expect(outcome.onRoute).toBe(1);
  });

  it("keeps the previous route when the exclusions leave no path", async () => {
    const plan = vi.fn(async () => {
      throw new Error("No path could be found for input");
    });
    const { result, outcome } = await weigh({ closures: [northbound("c1")], plan });
    expect(plan).toHaveBeenCalledOnce();
    expect(result.routes[0]).toBe(NORTH);
    expect(outcome).toMatchObject({ avoided: 0, onRoute: 1 });
  });

  it("never excludes a sample at the trip's own start or destination", async () => {
    const plan = vi.fn(async (_: RoutingOptions) => ({ routes: [DETOUR] }));
    await weigh({
      closures: [northbound("c1")],
      waypoints: [
        [6.8, 51.2],
        [6.8, 51.22],
      ],
      plan,
    });
    const points = plan.mock.calls[0]?.[0].directedExclusions?.map((d) => d.point[1]);
    expect(points).toEqual([expect.closeTo(51.2018, 7)]);
  });

  it("leaves a local-access road open where the trip starts or ends on it", async () => {
    const plan = vi.fn();
    const { outcome } = await weigh({
      closures: [northbound("local", 51.2, 3, true)],
      waypoints: [
        [6.8, 51.199],
        [6.8, 51.2012],
      ],
      plan,
    });
    expect(plan).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ avoided: 0, onRoute: 0 });
  });
});

describe("plannedClosureImpact", () => {
  const base = {
    availability: "unsupported" as const,
    evaluatedAt: "2026-09-11T12:00:00.000Z",
    validUntil: null,
    reasons: ["unsupported_future_shared_traffic"],
  };
  const clear: PlannedClosureOutcome = {
    shadow: false,
    avoided: 0,
    onRoute: 0,
    unrepresentable: 0,
    complete: true,
    validUntil: null,
  };

  it("records avoided closures without claiming more", () => {
    expect(plannedClosureImpact(base, { ...clear, avoided: 2 })).toEqual({
      ...base,
      reasons: ["unsupported_future_shared_traffic", "planned_closures_avoided"],
    });
  });

  it("records no avoided closure while a part of the trip is unknown", () => {
    const lapsed = { ...clear, validUntil: "2020-01-01T00:00:00Z" };
    for (const other of [lapsed, { ...clear, complete: false }])
      expect(plannedClosureImpact(base, { ...clear, avoided: 1 }, other).reasons).toEqual([
        "unsupported_future_shared_traffic",
        "planned_closures_unavailable",
      ]);
  });

  it("limits a route still on a closure", () => {
    expect(plannedClosureImpact(base, { ...clear, onRoute: 1, unrepresentable: 1 })).toMatchObject({
      availability: "limited",
      reasons: expect.arrayContaining([
        "planned_closure_on_route",
        "planned_closures_unrepresentable",
      ]),
    });
  });

  it("names an unavailable or shadow evaluation", () => {
    expect(plannedClosureImpact(base, { ...clear, complete: false }).reasons).toContain(
      "planned_closures_unavailable",
    );
    expect(plannedClosureImpact(base, { ...clear, shadow: true, onRoute: 1 }).reasons).toContain(
      "planned_closures_shadow",
    );
    expect(plannedClosureImpact(base, { ...clear, shadow: true })).toEqual(base);
  });

  it("claims to be current no longer than its evidence holds", () => {
    const current = {
      ...base,
      availability: "current" as const,
      validUntil: "2099-01-02T00:00:00Z",
    };
    const validUntil = "2099-01-01T00:00:00Z";
    expect(plannedClosureImpact(current, { ...clear, validUntil }).validUntil).toBe(validUntil);
  });
});

describe("routesBox", () => {
  it("bounds every route with a margin, and is null without geometry", () => {
    expect(routesBox([NORTH, DETOUR])).toEqual([
      expect.closeTo(6.78, 9),
      expect.closeTo(51.179, 9),
      expect.closeTo(6.823, 9),
      expect.closeTo(51.23, 9),
    ]);
    expect(routesBox([route([])])).toBeNull();
  });
});
