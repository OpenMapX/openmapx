import {
  angularDifference,
  bearingBetween,
  haversineDistance,
  itemAt,
  type LngLat,
  type Route,
  type RoutingOptions,
} from "@openmapx/core";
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
  validity: { status: "active" as const },
  localAccess,
  validUntil: "2099-01-01T00:00:00.000Z",
  samples: Array.from({ length: count }, (_, i) => ({
    lon: 6.8,
    lat: from + i * 0.0009,
    heading: 0,
  })),
});

const route = (geometry: LngLat[]): Route => ({ geometry, duration: 600 }) as unknown as Route;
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
  type Closure = ReturnType<typeof northbound> & {
    validity?: { status: "active"; start?: string; end?: string };
  };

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
        through: query.get("through"),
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

  it("uses the time at the sample, including the start and excluding the end, in either time direction", async () => {
    const first = { routes: [{ ...NORTH, duration: 3600 }] };
    const sample = northbound("tunnel", 51.2045, 1);
    for (const arriveBy of [false, true]) {
      const options = arriveBy
        ? { arriveBy: "2026-09-12T08:00" }
        : { departAt: "2026-09-12T08:00" };
      const crossing = new Date(AT.getTime() + (arriveBy ? -1 : 1) * 1800000).toISOString();
      for (const field of ["start", "end"]) {
        const plan = vi.fn(async () => ({ routes: [DETOUR] }));
        await weigh({
          first,
          options,
          closures: [{ ...sample, validity: { status: "active", [field]: crossing } }],
          plan,
        });
        expect(plan).toHaveBeenCalledTimes(field === "start" ? 1 : 0);
      }
    }
  });

  it("uses maneuver time on a slow approach and rechecks the longer detour", async () => {
    const geometry: LngLat[] = [
      [6.8, 51.19],
      [6.8, 51.2],
      [6.8, 51.21],
    ];
    const approach = {
      ...NORTH,
      geometry,
      duration: 3600,
      steps: [
        { duration: 2700, coordinates: geometry.slice(0, 2) },
        { duration: 900, coordinates: geometry.slice(1) },
      ],
    } as Route;
    const plan = vi.fn(async () => ({ routes: [{ ...DETOUR, duration: 4000 }] }));
    const checked = weigh({
      first: { routes: [approach] },
      closures: [
        {
          ...northbound("tunnel", 51.2, 1),
          validity: { status: "active", start: "2026-09-12T06:40:00Z" },
        },
      ],
      plan,
    });
    await checked;
    expect(plan).toHaveBeenCalledOnce();
    expect(checked.get).toHaveBeenCalledTimes(2);
  });

  it("detects a later crossing of the same road, even after an open pass", async () => {
    const loop = {
      ...route([...NORTH.geometry, ...SOUTH.geometry, ...NORTH.geometry]),
      duration: 3600,
    };
    const plan = vi.fn(async () => ({ routes: [DETOUR] }));
    await weigh({
      first: { routes: [loop] },
      closures: [
        {
          ...northbound("loop", 51.2045, 1),
          validity: { status: "active", start: "2026-09-12T06:40:00Z" },
        },
      ],
      plan,
    });
    expect(plan).toHaveBeenCalledOnce();
  });

  it("checks each alternative against the same deadline at its own passage time", async () => {
    const sample = {
      ...northbound("bridge", 51.2045, 1),
      validity: { status: "active" as const, start: "2026-09-12T06:20:00Z" },
    };
    const slow = { ...NORTH, duration: 3600 };
    const anchor = { at: AT, arriveBy: false };
    expect(closuresOnRoutes([NORTH], [sample], anchor).size).toBe(0);
    expect(closuresOnRoutes([NORTH, slow], [sample], anchor).size).toBe(1);
    expect(closuresOnRoutes([SOUTH], [sample], anchor).size).toBe(0);
  });

  it("evaluates recurring periods and exceptions in local time at the crossing", () => {
    const route = { ...NORTH, duration: 3600 };
    const period = {
      repeatFrequency: "P1D",
      startTime: "08:15",
      duration: "PT1H",
      scheduleTimezone: "Europe/Amsterdam",
    };
    const closure = {
      ...northbound("recurring", 51.2045, 1),
      validity: { status: "active" as const, periods: [period] },
    };
    const anchor = { at: AT, arriveBy: false };
    expect(closuresOnRoutes([route], [closure], anchor).size).toBe(1);
    expect(
      closuresOnRoutes(
        [route],
        [{ ...closure, validity: { ...closure.validity, exceptions: [period] } }],
        anchor,
      ).size,
    ).toBe(0);
  });

  it("does not exclude using a lapsed response or a missing duration", async () => {
    for (const invalid of [true, false]) {
      const plan = vi.fn();
      const { outcome } = await weigh(
        {
          first: { routes: [invalid ? { ...NORTH, duration: NaN } : NORTH] },
          closures: [northbound("bad")],
          plan,
        },
        { validUntil: invalid ? FAR : new Date(Date.now() - 1).toISOString() },
      );
      expect(plan).not.toHaveBeenCalled();
      expect(outcome.complete).toBe(false);
    }
  });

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

// Unmodified origin/main reference implementation for differential parity tests.
function closuresOnRoutesReference(
  routes: readonly Pick<Route, "geometry">[],
  closures: readonly Omit<ReturnType<typeof northbound>, "validity">[],
) {
  const CELL_DEG = 0.005;
  const ON_ROUTE_DISTANCE_M = 12;
  const ON_ROUTE_HEADING_DEG = 45;

  const segmentIndex = (geometry: readonly LngLat[]): Map<string, number[]> => {
    const cells = new Map<string, number[]>();
    for (let i = 0; i + 1 < geometry.length; i++) {
      const a = itemAt(geometry, i, "route vertex");
      const b = itemAt(geometry, i + 1, "route vertex");
      const x0 = Math.floor(Math.min(a[0], b[0]) / CELL_DEG);
      const x1 = Math.floor(Math.max(a[0], b[0]) / CELL_DEG);
      const y0 = Math.floor(Math.min(a[1], b[1]) / CELL_DEG);
      const y1 = Math.floor(Math.max(a[1], b[1]) / CELL_DEG);
      for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
          const key = `${x}:${y}`;
          const list = cells.get(key);
          if (list) list.push(i);
          else cells.set(key, [i]);
        }
      }
    }
    return cells;
  };
  const distanceToSegment = (p: LngLat, a: LngLat, b: LngLat): number => {
    const k = Math.cos((p[1] * Math.PI) / 180);
    const dx = (b[0] - a[0]) * k;
    const dy = b[1] - a[1];
    const len2 = dx * dx + dy * dy;
    const t =
      len2 === 0
        ? 0
        : Math.max(0, Math.min(1, ((p[0] - a[0]) * k * dx + (p[1] - a[1]) * dy) / len2));
    return haversineDistance(p, [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]);
  };
  const travels = (
    geometry: readonly LngLat[],
    cells: Map<string, number[]>,
    sample: { lon: number; lat: number; heading: number },
  ): boolean => {
    const p: LngLat = [sample.lon, sample.lat];
    const cx = Math.floor(sample.lon / CELL_DEG);
    const cy = Math.floor(sample.lat / CELL_DEG);
    for (let x = cx - 1; x <= cx + 1; x++) {
      for (let y = cy - 1; y <= cy + 1; y++) {
        for (const i of cells.get(`${x}:${y}`) ?? []) {
          const a = itemAt(geometry, i, "route vertex");
          const b = itemAt(geometry, i + 1, "route vertex");
          if (a[0] === b[0] && a[1] === b[1]) continue;
          if (distanceToSegment(p, a, b) > ON_ROUTE_DISTANCE_M) continue;
          if (angularDifference(bearingBetween(a, b), sample.heading) <= ON_ROUTE_HEADING_DEG) {
            return true;
          }
        }
      }
    }
    return false;
  };

  const hits = new Map<string, ReturnType<typeof northbound>["samples"]>();
  if (closures.length === 0) return hits;
  for (const r of routes) {
    const cells = segmentIndex(r.geometry);
    for (const closure of closures) {
      const passed = closure.samples.filter((s) => travels(r.geometry, cells, s));
      if (passed.length === 0) continue;
      const known = hits.get(closure.id) ?? [];
      for (const s of passed) if (!known.includes(s)) known.push(s);
      hits.set(closure.id, known);
    }
  }
  return hits;
}

describe("closuresOnRoutes differential parity", () => {
  it("matches reference on multi-route, boundary, long-segment, duplicate-vertex, polar, and antimeridian cases", () => {
    const longRoute = route([
      [6.8, 51.0],
      [6.8, 51.0], // Duplicate zero-length vertex.
      ...Array.from(
        { length: 500 },
        (_, i) => [6.8 + i * 0.001, 51.0 + i * 0.0012 + Math.sin(i / 15) * 0.004] as LngLat,
      ),
      [7.7, 51.8], // Long segment spanning > 64 cells (overflow).
    ]);
    const polarRoute = route([
      [10.0, 87.5],
      [10.01, 87.5],
      [10.02, 87.5],
    ]);
    const antimeridianRoute = route([
      [179.995, 10.0],
      [179.998, 10.0],
    ]);
    const degenerateRoutes = [route([]), route([[6.8, 51.0]])];

    const closures = [
      northbound("far-away", 49.0, 5),
      {
        id: "on-long-route-mixed",
        source: "de",
        localAccess: false,
        validUntil: "2026-09-11T12:10:00.000Z",
        samples: [
          // Right on a segment mid-route with matching and opposite headings.
          {
            lon: itemAt(longRoute.geometry, 100)[0],
            lat: itemAt(longRoute.geometry, 100)[1],
            heading: bearingBetween(
              itemAt(longRoute.geometry, 100),
              itemAt(longRoute.geometry, 101),
            ),
          },
          {
            lon: itemAt(longRoute.geometry, 100)[0],
            lat: itemAt(longRoute.geometry, 100)[1] + 11.5 / 111_195,
            heading: bearingBetween(
              itemAt(longRoute.geometry, 100),
              itemAt(longRoute.geometry, 101),
            ),
          },
          {
            lon: itemAt(longRoute.geometry, 100)[0],
            lat: itemAt(longRoute.geometry, 100)[1] + 12.5 / 111_195,
            heading: bearingBetween(
              itemAt(longRoute.geometry, 100),
              itemAt(longRoute.geometry, 101),
            ),
          },
          // Midpoint of the long overflow segment.
          {
            lon: (itemAt(longRoute.geometry, longRoute.geometry.length - 2)[0] + 7.7) / 2,
            lat: (itemAt(longRoute.geometry, longRoute.geometry.length - 2)[1] + 51.8) / 2,
            heading: bearingBetween(
              itemAt(longRoute.geometry, longRoute.geometry.length - 2),
              [7.7, 51.8],
            ),
          },
          // Non-finite sample.
          { lon: Number.NaN, lat: 51.0, heading: 0 },
        ],
      },
      {
        id: "polar-and-dateline",
        source: "no",
        localAccess: false,
        validUntil: "2026-09-11T12:10:00.000Z",
        samples: [
          { lon: 10.005, lat: 87.5, heading: 90 },
          { lon: 10.005, lat: 87.5, heading: 270 },
          { lon: 179.9965, lat: 10.0, heading: 90 },
          { lon: -179.999, lat: 10.0, heading: 90 },
        ],
      },
    ];

    const routes = [longRoute, longRoute, polarRoute, antimeridianRoute, ...degenerateRoutes];
    const expected = closuresOnRoutesReference(routes, closures);
    const actual = closuresOnRoutes(routes, closures);
    expect([...actual.entries()]).toEqual([...expected.entries()]);
  });

  it("matches reference on heavy 3 x 5,000-vertex routes with 400 closures x 10 samples", () => {
    const routes = Array.from({ length: 3 }, (_, rIdx) =>
      route(
        Array.from(
          { length: 5000 },
          (_, i) =>
            [6.0 + rIdx * 0.05 + i * 0.0004, 49.0 + i * 0.0005 + Math.sin(i / 50) * 0.01] as LngLat,
        ),
      ),
    );
    const closures = Array.from({ length: 400 }, (_, cIdx) => {
      const onRoute = cIdx % 10 === 0;
      const targetRoute = itemAt(routes, cIdx % routes.length);
      const baseIdx = 100 + ((cIdx * 37) % 4800);
      const a = itemAt(targetRoute.geometry, baseIdx);
      const b = itemAt(targetRoute.geometry, baseIdx + 1);
      const heading = bearingBetween(a, b);
      return {
        id: `c-${cIdx}`,
        source: "de",
        localAccess: false,
        validUntil: "2026-09-11T12:10:00.000Z",
        samples: Array.from({ length: 10 }, (_, sIdx) =>
          onRoute
            ? {
                lon: a[0] + (b[0] - a[0]) * (sIdx / 9),
                lat: a[1] + (b[1] - a[1]) * (sIdx / 9) + (sIdx % 3) * (5 / 111_195),
                heading: sIdx % 4 === 0 ? (heading + 180) % 360 : heading,
              }
            : {
                lon: 10.5 + (cIdx % 25) * 0.1 + sIdx * 0.001,
                lat: 47.0 + Math.floor(cIdx / 25) * 0.1,
                heading: (cIdx * 17) % 360,
              },
        ),
      };
    });

    const expected = closuresOnRoutesReference(routes, closures);
    const actual = closuresOnRoutes(routes, closures);
    expect([...actual.entries()]).toEqual([...expected.entries()]);
  });
});
