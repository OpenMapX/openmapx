import { routeFingerprint } from "@openmapx/core";
import type { HostIntegrationContext } from "@openmapx/integration-framework";
import { createMockIntegrationContext } from "@openmapx/integration-framework/testing";
import { describe, expect, it } from "vitest";
import { MAX_EVENTS_PER_REPLY, parseBbox, setup } from "../index.js";
import type {
  RoadConditionEvent,
  RoadConditionsProvider,
  RoadConditionsQuery,
  RoadFlowSegment,
} from "../types.js";
import { effect, situation } from "./fixtures.js";

type Handler = (
  req: { query: Record<string, string | undefined>; body: unknown },
  reply: {
    status: (code: number) => { send: (body: unknown) => void };
    header: (k: string, v: string) => void;
    send: (body: unknown) => void;
  },
) => Promise<void>;

/** The handler `setup` registered for `path`, failing loudly when it registered none. */
function handlerFor(routes: Map<string, Handler>, path: string): Handler {
  const handler = routes.get(path);
  if (!handler) throw new Error(`no route registered for ${path}`);
  return handler;
}

/**
 * Drives the `/events` route with a stub host: records the cache key each call
 * derives and the query options the aggregation would run under. Defaults to
 * one provider with nothing to report and a pass-through cache; both can be
 * overridden to exercise no-source, partial-provider-failure and
 * total-aggregation-failure paths.
 */
function eventsHarness(opts?: {
  disallowed?: Set<string>;
  displayExclusions?: string[];
  providers?: RoadConditionsProvider[];
  withCache?: <T>(key: string, ttl: number, fn: () => Promise<T>) => Promise<T>;
}) {
  const cacheKeys: string[] = [];
  const providers = opts?.providers ?? [eventsProvider("road-conditions-empty", async () => [])];
  const integrations = providers.map((p) => ({
    id: p.id,
    providers: new Map<string, RoadConditionsProvider[]>([["road-conditions", [p]]]),
  }));
  const routes = new Map<string, Handler>();
  const ctx = {
    registerHealthCheck: () => {},
    registerRoute(_method: string, path: string, handler: Handler) {
      routes.set(path, handler);
    },
    cache: {
      del: async () => undefined,
      async withCache<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
        cacheKeys.push(key);
        return opts?.withCache ? opts.withCache(key, ttl, fn) : fn();
      },
    },
    getRoadConditionsPolicySnapshot: async () => ({
      revision: JSON.stringify([...(opts?.disallowed ?? [])]),
      disallowedSourceIds: [...(opts?.disallowed ?? [])],
      disallowedDataSourceIds: opts?.displayExclusions,
    }),
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => integrations,
    log: { warn() {}, error() {}, info() {}, debug() {} },
  } as unknown as HostIntegrationContext;

  setup(ctx);

  return {
    cacheKeys,
    async get(query: Record<string, string | undefined>) {
      let status = 200;
      let body: unknown;
      const headers: Record<string, string> = {};
      await handlerFor(routes, "/events")(
        { query, body: undefined },
        {
          status: (code) => {
            status = code;
            return { send: (b: unknown) => (body = b) };
          },
          header: (k: string, v: string) => {
            headers[k] = v;
          },
          send: (b: unknown) => (body = b),
        },
      );
      return { status, body, headers };
    },
  };
}

/** A minimal events-capable provider, mirroring the orchestrator's own test fixtures. */
function eventsProvider(
  id: string,
  getEvents: RoadConditionsProvider["getEvents"],
): RoadConditionsProvider {
  return { id, getEvents };
}

/** A minimal situation fixture, mirroring the orchestrator's own test fixtures. */
function event(
  over: Partial<RoadConditionEvent> & Pick<RoadConditionEvent, "id">,
): RoadConditionEvent {
  return situation({
    source: "s",
    provider: "",
    geometry: { type: "Point", coordinates: [13.4, 52.5] },
    ...over,
  });
}

/** A minimal flow-capable provider, mirroring the orchestrator's own test fixtures. */
function flowProvider(
  id: string,
  getFlow: NonNullable<RoadConditionsProvider["getFlow"]>,
): RoadConditionsProvider {
  return { id, getEvents: async () => [], getFlow };
}

/** A flow segment along the `[8,50] → [8,50.01]` line used by the tests below. */
function flowSegment(
  over: Partial<RoadFlowSegment> & Pick<RoadFlowSegment, "id">,
): RoadFlowSegment {
  return {
    geometry: {
      type: "LineString",
      coordinates: [
        [8, 50],
        [8, 50.01],
      ],
    },
    los: "heavy",
    confidence: "measured",
    direction: "f",
    ...over,
  };
}

/**
 * Drives the `/flow-along-route` route with a stub host. Defaults to no
 * providers registered (every route resolves to an empty span list) and a
 * pass-through cache; both can be overridden to exercise provider matching
 * and per-route failure isolation.
 */
function flowRouteHarness(opts?: {
  disallowed?: Set<string>;
  providers?: RoadConditionsProvider[];
  withCache?: <T>(key: string, ttl: number, fn: () => Promise<T>) => Promise<T>;
}) {
  const integrations = (opts?.providers ?? []).map((p) => ({
    id: p.id,
    providers: new Map<string, RoadConditionsProvider[]>([["road-conditions", [p]]]),
  }));
  const routes = new Map<string, Handler>();
  const ctx = {
    registerHealthCheck: () => {},
    registerRoute(_method: string, path: string, handler: Handler) {
      routes.set(path, handler);
    },
    getDisallowedSourceIds: async () => opts?.disallowed ?? new Set(),
    cache: {
      withCache:
        opts?.withCache ?? (async <T>(_key: string, _ttl: number, fn: () => Promise<T>) => fn()),
    },
    getProviderOrder: () => [],
    getIntegrationsByDomain: () => integrations,
    log: { warn() {}, error() {}, info() {}, debug() {} },
  } as unknown as HostIntegrationContext;

  setup(ctx);

  return {
    async post(body: unknown, path = "/flow-along-route") {
      let status = 200;
      let resBody: unknown;
      const headers: Record<string, string> = {};
      await handlerFor(routes, path)(
        { query: { bbox: "7,49,9,51" }, body },
        {
          status: (code) => {
            status = code;
            return { send: (b: unknown) => (resBody = b) };
          },
          header: (key, value) => {
            headers[key] = value;
          },
          send: (b: unknown) => (resBody = b),
        },
      );
      return { status, body: resBody, headers };
    },
  };
}

describe("parseBbox", () => {
  it("parses a valid bbox", () => {
    expect(parseBbox("-1,51,1,52")).toEqual([-1, 51, 1, 52]);
  });

  it("returns null for missing input", () => {
    expect(parseBbox(undefined)).toBeNull();
  });

  it("returns null for a repeated parameter, which the query parser hands over as an array", () => {
    expect(parseBbox(["-1,51,1,52", "0,0,1,1"] as unknown as string)).toBeNull();
  });

  it("rejects a blank segment instead of silently substituting 0", () => {
    expect(parseBbox("1,,3,4")).toBeNull();
  });

  it("rejects non-finite segments", () => {
    expect(parseBbox("1,NaN,3,4")).toBeNull();
    expect(parseBbox("1,2,3")).toBeNull();
  });

  it("rejects out-of-range longitude", () => {
    expect(parseBbox("-181,51,1,52")).toBeNull();
    expect(parseBbox("-1,51,181,52")).toBeNull();
  });

  it("rejects out-of-range latitude", () => {
    expect(parseBbox("-1,-91,1,52")).toBeNull();
    expect(parseBbox("-1,51,1,91")).toBeNull();
  });

  it("rejects an inverted box where south > north", () => {
    expect(parseBbox("-1,52,1,51")).toBeNull();
  });

  it("rejects an inverted box where west > east (antimeridian boxes unsupported)", () => {
    expect(parseBbox("170,10,-170,20")).toBeNull();
  });
});

describe("GET /events horizonDays", () => {
  const BBOX = "13.39,52.49,13.41,52.51";

  it("gives each horizon its own cache key", async () => {
    const h = eventsHarness();
    await h.get({ bbox: BBOX });
    await h.get({ bbox: BBOX, horizonDays: "0" });
    await h.get({ bbox: BBOX, horizonDays: "7" });
    expect(new Set(h.cacheKeys).size).toBe(3);
  });

  it("treats a non-integer or negative horizon as absent, not as 0", async () => {
    const h = eventsHarness();
    await h.get({ bbox: BBOX });
    const noParam = h.cacheKeys[0];
    await h.get({ bbox: BBOX, horizonDays: "abc" });
    await h.get({ bbox: BBOX, horizonDays: "-1" });
    await h.get({ bbox: BBOX, horizonDays: "1.5" });
    expect(h.cacheKeys).toEqual([noParam, noParam, noParam, noParam]);
  });

  it("still rejects a malformed bbox", async () => {
    const h = eventsHarness();
    const res = await h.get({ bbox: "1,,3,4", horizonDays: "0" });
    expect(res.status).toBe(400);
  });
});

describe("GET /events failure semantics", () => {
  const BBOX = "13.39,52.49,13.41,52.51";

  it("responds 503 with no-store when the whole aggregation throws, never a 200 empty collection", async () => {
    // Nothing about this is a per-provider failure: `Promise.allSettled` never
    // runs because the failure is in the cache layer wrapping it, so this
    // exercises the "everything failed" path navigation must not mistake for
    // "the road ahead is clear".
    const h = eventsHarness({
      withCache: async () => {
        throw new Error("cache backend down");
      },
    });
    const res = await h.get({ bbox: BBOX });
    expect(res.status).toBe(503);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.body).toEqual({ error: "road-conditions aggregation failed" });
  });

  it("allows retained observations while external reads are off and marks a filtered answer incomplete", async () => {
    const h = eventsHarness({
      disallowed: new Set(["local", "restricted"]),
      displayExclusions: ["restricted"],
      providers: [
        eventsProvider("retained", async (_, opts) => {
          expect(opts?.excludedSourceIds).toEqual(["restricted"]);
          return [event({ id: "a", source: "local" }), event({ id: "b", source: "restricted" })];
        }),
      ],
    });
    expect(await h.get({ bbox: BBOX })).toMatchObject({
      status: 200,
      body: { partial: true, features: [{ id: "a" }] },
    });
  });
  it("cannot return an authoritative negative after losing a provider", async () => {
    const h = eventsHarness({
      providers: [
        eventsProvider("empty", async () => []),
        eventsProvider("failed", async () => {
          throw Error("offline");
        }),
      ],
    });
    expect((await h.get({ bbox: BBOX })).status).toBe(503);
  });
  it("responds 200 for a genuine empty result", async () => {
    const h = eventsHarness();
    const res = await h.get({ bbox: BBOX });
    expect(res.status).toBe(200);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.body).toEqual({ type: "FeatureCollection", features: [] });
  });

  it("responds 503 with no-store when no provider is configured: no source is not no incidents", async () => {
    const h = eventsHarness({ providers: [] });
    const res = await h.get({ bbox: BBOX });
    expect(res.status).toBe(503);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(res.body).toEqual({
      error: "no road-conditions source is configured",
      code: "NO_SOURCE",
    });
    expect(h.cacheKeys).toEqual([]);
  });

  it("reports unavailable outside every configured provider’s coverage", async () => {
    let asked = false;
    const h = eventsHarness({
      providers: [
        {
          ...eventsProvider("road-conditions-elsewhere", async () => {
            asked = true;
            return [event({ id: "elsewhere:1" })];
          }),
          coverage: { bbox: [5, 47, 15, 55] },
        },
      ],
    });
    const res = await h.get({ bbox: "-74.1,40.6,-73.9,40.8" });
    expect(res.status).toBe(503);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    expect(asked).toBe(false);
  });

  it("responds 200 with the surviving providers' events when only some providers fail", async () => {
    const h = eventsHarness({
      providers: [
        eventsProvider("road-conditions-ok", async () => [event({ id: "ok:1" })]),
        eventsProvider("road-conditions-broken", async () => {
          throw new Error("upstream down");
        }),
      ],
    });
    const res = await h.get({ bbox: BBOX });
    expect(res.status).toBe(200);
    expect(res.headers["Cache-Control"]).toBe("no-store");
    const body = res.body as { type: string; features: Array<{ properties: { id: string } }> };
    expect(body).toMatchObject({ type: "FeatureCollection", partial: true });
    expect(body.features.map((f) => f.properties.id)).toEqual(["ok:1"]);
  });
});

describe("GET /events for a use", () => {
  const BBOX = "13.39,52.49,13.41,52.51";
  const shown = event({ id: "shown" });
  const warned = event({ id: "warned" });

  /** A provider whose sources permit one situation to be shown and another to be warned of. */
  function byUse(
    answer: NonNullable<RoadConditionsProvider["getEventsFor"]>,
    getEvents: RoadConditionsProvider["getEvents"] = async () => {
      throw new Error("asked without a use");
    },
  ): RoadConditionsProvider {
    return { ...eventsProvider("by-use", getEvents), getEventsFor: answer };
  }
  const ids = (body: unknown) =>
    (body as { features: { id: string }[] }).features.map((feature) => feature.id);

  it("asks the provider for that use and never caches one use's answer for another", async () => {
    const h = eventsHarness({
      providers: [
        byUse(async (use) => ({
          events: use === "display" ? [shown] : use === "alerts" ? [warned] : [],
        })),
      ],
    });
    expect(ids((await h.get({ bbox: BBOX })).body)).toEqual(["shown"]);
    expect(ids((await h.get({ bbox: BBOX, use: "display" })).body)).toEqual(["shown"]);
    expect(ids((await h.get({ bbox: BBOX, use: "alerts" })).body)).toEqual(["warned"]);
    const [unnamed, display, alerts] = h.cacheKeys;
    expect(display).toBe(unnamed);
    expect(alerts).not.toBe(display);
  });

  it("refuses a use it does not know rather than answer for display", async () => {
    const h = eventsHarness({ providers: [byUse(async () => ({ events: [shown] }))] });
    for (const use of ["navigation", "", "ALERTS"]) {
      expect((await h.get({ bbox: BBOX, use })).status, use).toBe(400);
    }
    expect(h.cacheKeys).toEqual([]);
  });

  it("takes every situation of a provider that tells no uses apart", async () => {
    const h = eventsHarness({ providers: [eventsProvider("direct", async () => [shown])] });
    expect(ids((await h.get({ bbox: BBOX, use: "alerts" })).body)).toEqual(["shown"]);
  });

  it("says that an answer is partial, also when nothing but the gap is known", async () => {
    const some = eventsHarness({
      providers: [byUse(async () => ({ events: [shown], partial: "unavailable" }))],
    });
    expect(await some.get({ bbox: BBOX })).toMatchObject({
      status: 200,
      body: { partial: true, features: [{ id: "shown" }] },
    });
    const none = eventsHarness({
      providers: [byUse(async () => ({ events: [], partial: "unavailable" }))],
    });
    // Nobody failed to answer: a trip may take what appears from now on for new.
    expect(await none.get({ bbox: BBOX })).toMatchObject({
      status: 200,
      body: { features: [], partial: true },
    });
    const empty = eventsHarness({ providers: [byUse(async () => ({ events: [] }))] });
    expect(await empty.get({ bbox: BBOX })).toMatchObject({
      status: 200,
      body: { type: "FeatureCollection", features: [] },
    });
  });
});

describe("GET /events of an area with more than an answer holds", () => {
  const BBOX = "13.39,52.49,13.41,52.51";
  const by = (
    answer: Awaited<ReturnType<NonNullable<RoadConditionsProvider["getEventsFor"]>>>,
  ) => ({
    ...eventsProvider("p", async () => []),
    getEventsFor: async () => answer,
  });

  it("says that a provider stopped early as it says that it stopped itself", async () => {
    const h = eventsHarness({
      providers: [by({ events: [event({ id: "a" })], partial: "area" })],
    });
    const { body } = await h.get({ bbox: BBOX });
    expect(body).toMatchObject({ truncated: true, features: [{ id: "a" }] });
    expect(body).not.toHaveProperty("partial");
  });

  it("leaves out no closure before anything else, however severe", async () => {
    const at = (i: number) =>
      ({ type: "Point", coordinates: [-170 + (i % 340), -80 + Math.floor(i / 340)] }) as const;
    const critical = Array.from({ length: MAX_EVENTS_PER_REPLY }, (_, i) =>
      event({ id: `c:${i}`, severity: { label: "critical" }, geometry: at(i) as never }),
    );
    const shut = event({
      id: "shut",
      severity: { label: "unknown" },
      geometry: { type: "Point", coordinates: [175, 85] },
      effects: [effect("x", "closure")],
    });
    const h = eventsHarness({ providers: [by({ events: [...critical, shut] })] });
    const { body } = await h.get({ bbox: BBOX });
    const ids = (body as { features: { id: string }[] }).features.map(({ id }) => id);
    expect(ids).toHaveLength(MAX_EVENTS_PER_REPLY);
    expect(ids).toContain("shut");
    expect(body).toMatchObject({ truncated: true });
  });
});

describe("GET /events when every provider fails", () => {
  it("answers 503 uncached, not an empty 200 that reads as a clear road", async () => {
    const h = eventsHarness({
      providers: [
        eventsProvider("road-conditions-broken", async () => {
          throw new Error("upstream down");
        }),
      ],
    });
    const res = await h.get({ bbox: "13.39,52.49,13.41,52.51" });
    expect(res.status).toBe(503);
    expect(res.headers["Cache-Control"]).toBe("no-store");
  });
});

describe("GET /events reply cap", () => {
  it("keeps the most severe situations, in their order, when providers return more than the cap", async () => {
    // A degree apart, so deduplication keeps every one.
    const minor = Array.from({ length: MAX_EVENTS_PER_REPLY }, (_, i) =>
      event({
        id: `minor:${i}`,
        severity: { label: "minor", level: 2 },
        geometry: { type: "Point", coordinates: [-170 + (i % 340), -80 + Math.floor(i / 340)] },
      }),
    );
    const critical = event({ id: "critical:1", severity: { label: "critical", level: 5 } });
    const major = event({
      id: "major:1",
      severity: { label: "major", level: 4 },
      geometry: { type: "Point", coordinates: [175, 85] },
    });
    const h = eventsHarness({
      providers: [
        eventsProvider("road-conditions-many", async () => [...minor.slice(0, 10), critical]),
        eventsProvider("road-conditions-more", async () => [major, ...minor.slice(10)]),
      ],
    });
    const res = await h.get({ bbox: "5,47,15,55" });
    expect(res.status).toBe(200);
    const ids = (res.body as { features: Array<{ properties: { id: string } }> }).features.map(
      (f) => f.properties.id,
    );
    expect(ids).toHaveLength(MAX_EVENTS_PER_REPLY);
    expect(ids.slice(0, 12)).toEqual([
      ...minor.slice(0, 10).map((e) => e.id),
      "critical:1",
      "major:1",
    ]);
    expect(ids).not.toContain(`minor:${MAX_EVENTS_PER_REPLY - 1}`);
    expect(ids).not.toContain(`minor:${MAX_EVENTS_PER_REPLY - 2}`);
    expect((res.body as { truncated?: unknown }).truncated).toBe(true);
  });

  it("does not mark a reply at the cap as truncated", async () => {
    const atCap = Array.from({ length: MAX_EVENTS_PER_REPLY }, (_, i) =>
      event({
        id: `minor:${i}`,
        severity: { label: "minor", level: 2 },
        geometry: { type: "Point", coordinates: [-170 + (i % 340), -80 + Math.floor(i / 340)] },
      }),
    );
    const h = eventsHarness({
      providers: [eventsProvider("road-conditions-many", async () => atCap)],
    });
    const res = await h.get({ bbox: "5,47,15,55" });
    expect(res.status).toBe(200);
    const body = res.body as { features: unknown[]; truncated?: unknown };
    expect(body.features).toHaveLength(MAX_EVENTS_PER_REPLY);
    expect(body).not.toHaveProperty("truncated");
  });
});

it.each(["/flow", "/flow-along-route"])(
  "applies changed contributor exclusions to cached %s",
  async (path) => {
    const disallowed = new Set<string>();
    const cache = new Map<string, unknown>();
    const source = "road-conditions-openconditions";
    const harness = flowRouteHarness({
      disallowed,
      providers: [
        flowProvider(source, async () => [
          flowSegment({
            id: "jam",
            source,
            currentSpeedKph: 35,
            fieldContributors: {
              currentSpeedKph: [{ sourceId: "de-bw-autobahn-flow", name: "Autobahn" }],
            },
          }),
        ]),
      ],
      async withCache<T>(key: string, _ttl: number, fn: () => Promise<T>) {
        if (!cache.has(key)) cache.set(key, await fn());
        return cache.get(key) as T;
      },
    });
    const request = {
      routes: [
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
      ],
    };
    const empty =
      path === "/flow"
        ? { type: "FeatureCollection", features: [] }
        : { routes: [{ id: "r0", spans: [] }] };
    const first = await harness.post(request, path);
    expect(first.status).toBe(200);
    if (path === "/flow") expect(first.headers["Cache-Control"]).toBe("no-store");
    expect(first.body).not.toEqual(empty);
    disallowed.add("de-bw-autobahn-flow");
    if (path === "/flow") expect((await harness.post(request, path)).status).toBe(503);
    else expect((await harness.post(request, path)).body).toEqual(empty);
  },
);

describe("POST /flow-along-route", () => {
  it("rejects a malformed body with 400", async () => {
    const harness = flowRouteHarness();
    const { status } = await harness.post({ routes: [] });
    expect(status).toBe(400);
  });

  it("returns one entry per submitted route when no provider has flow", async () => {
    let cacheReads = 0;
    const harness = flowRouteHarness({
      providers: [eventsProvider("events", async () => [])],
      withCache: async (_key, _ttl, fn) => {
        cacheReads++;
        return fn();
      },
    });
    const { body } = await harness.post({
      routes: [
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
        {
          id: "r1",
          geometry: [
            [8, 50],
            [8.01, 50],
          ],
        },
      ],
    });
    expect(body).toEqual({
      routes: [
        { id: "r0", spans: [] },
        { id: "r1", spans: [] },
      ],
    });
    expect(cacheReads).toBe(0);
  });

  it("drops a free-flow span and an unknown span, keeping neither on the wire", async () => {
    const harness = flowRouteHarness({
      providers: [
        flowProvider("congestion", async () => [
          flowSegment({ id: "free", los: "free_flow" }),
          flowSegment({ id: "dunno", los: "unknown" }),
        ]),
      ],
    });
    const { body } = await harness.post({
      routes: [
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
      ],
    });
    expect(body).toEqual({ routes: [{ id: "r0", spans: [] }] });
  });

  it("keeps a degraded span matched onto the route", async () => {
    const harness = flowRouteHarness({
      providers: [
        flowProvider("congestion", async () => [flowSegment({ id: "jam", los: "heavy" })]),
      ],
    });
    const { body } = (await harness.post({
      routes: [
        {
          id: "r0",
          geometry: [
            [8, 50],
            [8, 50.01],
          ],
        },
      ],
    })) as { body: { routes: Array<{ id: string; spans: Array<{ los: string }> }> } };
    const spans = body.routes[0]?.spans;
    expect(spans?.length).toBeGreaterThan(0);
    expect(spans?.[0]?.los).toBe("heavy");
  });

  it("degrades only the route whose own processing fails, leaving a healthy route in the same request intact", async () => {
    const r0Geometry: [number, number][] = [
      [8, 50],
      [8, 50.01],
    ];
    const r1Geometry: [number, number][] = [
      [9, 50],
      [9, 50.01],
    ];
    // Simulate a failure that has nothing to do with any provider (e.g. a
    // cache backend error) for r0's cache key specifically, so a pass on r1
    // in the same request proves the failure is scoped to one route.
    const failingKey = `conditions:query:flowroute:v3:[]:${routeFingerprint(r0Geometry)}`;
    let failuresInjected = 0;
    const harness = flowRouteHarness({
      providers: [
        flowProvider("congestion", async (bbox) => {
          const [west, , east] = bbox;
          if (west <= 9 && 9 <= east) {
            return [
              flowSegment({
                id: "jam-r1",
                geometry: { type: "LineString", coordinates: r1Geometry },
              }),
            ];
          }
          return [];
        }),
      ],
      withCache: async (key, _ttl, fn) => {
        if (key === failingKey) {
          failuresInjected += 1;
          throw new Error("cache backend down");
        }
        return fn();
      },
    });

    const { status, body } = (await harness.post({
      routes: [
        { id: "r0", geometry: r0Geometry },
        { id: "r1", geometry: r1Geometry },
      ],
    })) as {
      status: number;
      body: { routes: Array<{ id: string; spans: Array<{ los: string }> }> };
    };

    expect(status).toBe(200);
    expect(failuresInjected).toBe(1);
    expect(body.routes.find((r) => r.id === "r0")).toEqual({ id: "r0", spans: [] });
    const r1 = body.routes.find((r) => r.id === "r1");
    expect(r1).toBeDefined();
    if (!r1) throw new Error("expected route r1 in the response");
    expect(r1.spans.length).toBeGreaterThan(0);
  });
});

describe("GET /events filters", () => {
  const BBOX = "13.39,52.49,13.41,52.51";

  function capturing() {
    const seen: Array<RoadConditionsQuery | undefined> = [];
    const h = eventsHarness({
      providers: [
        eventsProvider("p", async (_bbox, query) => {
          seen.push(query);
          return [];
        }),
      ],
    });
    return { h, seen };
  }

  it("forwards kinds, excluded kinds, types and a severity label to the providers", async () => {
    const { h, seen } = capturing();
    await h.get({
      bbox: BBOX,
      kinds: "roadworks, closure",
      excludeKinds: "public_event,incident",
      types: "works",
      minSeverity: "major",
      horizonDays: "7",
    });
    expect(seen[0]).toEqual({
      kinds: ["closure", "roadworks"],
      excludeKinds: ["incident", "public_event"],
      types: ["works"],
      minSeverity: "major",
      horizonDays: 7,
    });
  });

  it("reads an unknown severity label and empty lists as no filter", async () => {
    const { h, seen } = capturing();
    await h.get({ bbox: BBOX, kinds: " , ", minSeverity: "high" });
    expect(seen[0]).toEqual({});
  });

  it("keys the cache by the normalized filters", async () => {
    const h = eventsHarness();
    await h.get({ bbox: BBOX, kinds: "roadworks,closure" });
    await h.get({ bbox: BBOX, kinds: "closure,roadworks,closure" });
    await h.get({ bbox: BBOX, kinds: "closure" });
    await h.get({ bbox: BBOX, minSeverity: "major" });
    await h.get({ bbox: BBOX, excludeKinds: "closure" });
    await h.get({ bbox: BBOX });
    expect(h.cacheKeys[0]).toBe(h.cacheKeys[1]);
    expect(new Set(h.cacheKeys).size).toBe(5);
  });

  it("serves each situation whole, effects included", async () => {
    const served = event({ id: "oc:1", kind: "closure", type: "closure" });
    const h = eventsHarness({ providers: [eventsProvider("p", async () => [served])] });
    const res = await h.get({ bbox: BBOX });
    const { geometry, ...properties } = {
      ...served,
      contributors: [
        {
          sourceId: "s",
          name: "NDW",
          licensing: {
            version: 1,
            declarations: [{ text: "CC0-1.0" }],
            bindings: [
              { scope: "data", subject: "Data", license: { kind: "spdx", expression: "CC0-1.0" } },
            ],
          } as const,
        },
      ],
    };
    expect(res.body).toEqual({
      type: "FeatureCollection",
      features: [
        { type: "Feature", id: "oc:1", geometry, properties: { ...properties, provider: "p" } },
      ],
    });
  });
});

describe("GET /bindings", () => {
  /**
   * Drives `/bindings` with a stub host whose cache keeps each entry as JSON,
   * as a shared cache does, so what the route caches is what it reads back.
   */
  function bindingsHarness(providers: RoadConditionsProvider[], disallowed: string[] = []) {
    const routes = new Map<string, Handler>();
    const stored = new Map<string, string>();
    const ctx = {
      registerHealthCheck: () => {},
      registerRoute(_method: string, path: string, handler: Handler) {
        routes.set(path, handler);
      },
      cache: {
        async withCache<T>(key: string, _ttl: number, fn: () => Promise<T>): Promise<T> {
          const hit = stored.get(key);
          if (hit !== undefined) return JSON.parse(hit) as T;
          const value = await fn();
          stored.set(key, JSON.stringify(value));
          return value;
        },
      },
      getProviderOrder: () => [],
      getIntegrationsByDomain: () =>
        providers.map((p) => ({
          id: p.id,
          providers: new Map<string, RoadConditionsProvider[]>([["road-conditions", [p]]]),
        })),
      getDisallowedSourceIds: async () => new Set(disallowed),
      log: { warn() {}, error() {}, info() {}, debug() {} },
    } as unknown as HostIntegrationContext;
    setup(ctx);
    return async (query: Record<string, string | undefined>) => {
      let status = 200;
      let body: unknown;
      await handlerFor(routes, "/bindings")(
        { query, body: undefined },
        {
          status: (code) => {
            status = code;
            return { send: (b: unknown) => (body = b) };
          },
          header: () => {},
          send: (b: unknown) => (body = b),
        },
      );
      return { status, body };
    };
  }

  const detail = {
    situation: { status: "ambiguous", reason: "direction_undecided" },
    effects: {},
  };

  it("asks the named provider for the situation's bindings, excluding disallowed sources", async () => {
    const asked: Array<[string, unknown]> = [];
    const get = bindingsHarness(
      [
        {
          id: "oc",
          getEvents: async () => [],
          getBindings: async (id, opts) => {
            asked.push([id, opts]);
            return detail;
          },
        },
      ],
      ["grey"],
    );
    expect(await get({ provider: "oc", id: "oc:situation:a" })).toEqual({
      status: 200,
      body: detail,
    });
    expect(asked).toEqual([["oc:situation:a", { excludedSourceIds: ["grey"] }]]);
  });

  it("accepts a non-oc provider-prefixed situation id", async () => {
    const asked: Array<[string, unknown]> = [];
    const get = bindingsHarness(
      [
        {
          id: "acme-roads",
          getEvents: async () => [],
          getBindings: async (id, opts) => {
            asked.push([id, opts]);
            return detail;
          },
        },
      ],
      ["grey"],
    );
    expect(await get({ provider: "acme-roads", id: "acme-roads:situation:feed-1:42" })).toEqual({
      status: 200,
      body: detail,
    });
    expect(asked).toEqual([["acme-roads:situation:feed-1:42", { excludedSourceIds: ["grey"] }]]);
  });

  it("refuses malformed situation ids and path, query or fragment separators before asking anyone", async () => {
    let asked = 0;
    const get = bindingsHarness([
      {
        id: "acme-roads",
        getEvents: async () => [],
        getBindings: async () => {
          asked += 1;
          return detail;
        },
      },
    ]);
    for (const id of [
      "x",
      "..",
      ".",
      ":situation:a",
      "-acme:situation:a",
      "ACME:situation:a",
      "acme:situation:",
      "acme:feature:a",
      "acme:situation:a/../../feeds",
      "acme:situation:a\\b",
      "acme:situation:a?x=1",
      "acme:situation:a#frag",
      undefined,
    ]) {
      expect((await get({ provider: "acme-roads", id })).status).toBe(400);
    }
    expect(asked).toBe(0);
  });

  it("answers 404 for an unknown provider, one without bindings or an unknown situation", async () => {
    const get = bindingsHarness([
      { id: "plain", getEvents: async () => [] },
      { id: "oc", getEvents: async () => [], getBindings: async () => null },
    ]);
    expect((await get({ provider: "nope", id: "oc:situation:x" })).status).toBe(404);
    expect((await get({ provider: "plain", id: "oc:situation:x" })).status).toBe(404);
    expect((await get({ provider: "oc", id: "oc:situation:x" })).status).toBe(404);
  });

  it("caches a situation without bindings, so asking again reads no provider", async () => {
    let asked = 0;
    const get = bindingsHarness([
      {
        id: "oc",
        getEvents: async () => [],
        getBindings: async () => {
          asked += 1;
          return null;
        },
      },
    ]);
    expect((await get({ provider: "oc", id: "oc:situation:gone" })).status).toBe(404);
    expect((await get({ provider: "oc", id: "oc:situation:gone" })).status).toBe(404);
    expect(asked).toBe(1);
  });

  it("answers 503 when the provider cannot answer yet, and asks again next time", async () => {
    let asked = 0;
    const get = bindingsHarness([
      {
        id: "oc",
        getEvents: async () => [],
        getBindings: async () => {
          asked += 1;
          if (asked === 1) throw new Error("OpenConditions source list not read yet");
          return detail;
        },
      },
    ]);
    expect((await get({ provider: "oc", id: "oc:situation:a" })).status).toBe(503);
    expect(await get({ provider: "oc", id: "oc:situation:a" })).toEqual({
      status: 200,
      body: detail,
    });
  });
});

it("removes cached events when a routing evidence child becomes excluded", async () => {
  const disallowed = new Set<string>();
  const cache = new Map<string, unknown>();
  const exclusions: string[][] = [];
  const h = eventsHarness({
    disallowed,
    providers: [
      eventsProvider("roads", async (_, opts) => {
        exclusions.push([...(opts?.excludedSourceIds ?? [])]);
        return [
          event({
            id: "incident",
            routingEvidence: {
              e: { source_id: "s", child_source_id: "child" } as NonNullable<
                RoadConditionEvent["routingEvidence"]
              >[string],
            },
          }),
        ];
      }),
    ],
    async withCache<T>(key: string, _ttl: number, fn: () => Promise<T>) {
      if (!cache.has(key)) cache.set(key, await fn());
      return cache.get(key) as T;
    },
  });
  const query = { bbox: "13.39,52.49,13.41,52.51" };
  expect((await h.get(query)).body).toMatchObject({ features: [{ id: "incident" }] });
  disallowed.add("child");
  expect((await h.get(query)).status).toBe(503);
  expect(exclusions).toEqual([[], ["child"]]);
});

describe("health", () => {
  it("is not configured without a provider and up with one", async () => {
    const provider = eventsProvider("road-conditions-acme", async () => []);
    let installed: unknown[] = [];
    const ctx = createMockIntegrationContext({ id: "road-conditions" });
    ctx.getIntegrationsByDomain = () => installed as never;
    setup(ctx);
    const [check] = ctx.registered.healthChecks;

    await expect(check?.()).resolves.toMatchObject({ status: "unconfigured" });
    installed = [{ id: provider.id, providers: new Map([["road-conditions", [provider]]]) }];
    await expect(check?.()).resolves.toEqual({ status: "up" });
  });
});
