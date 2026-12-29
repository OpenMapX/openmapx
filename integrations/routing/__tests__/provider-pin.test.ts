import type { CoveragePolygon } from "@openmapx/core/coverage";
import { describe, expect, it, vi } from "vitest";
import {
  createDirectionsCacheIdentity,
  DIRECTIONS_REQUEST_POLICY,
  parseDirectionsRequest,
} from "../directions-request";
import {
  createDirectionsResult,
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract";

vi.mock("../closures.js", async (importOriginal) => {
  const { withStubbedClosureExclusions } = await import("./support/closure-exclusion-stub.js");
  return withStubbedClosureExclusions(await importOriginal<typeof import("../closures.js")>());
});

const query = { waypoints: "0,0;0.002,0", mode: "driving", provider: "routing-second" };

describe("pinned directions provider", () => {
  it("routes with the requested compatible provider instead of the default", async () => {
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-first",
          providerId: "first",
          getRoute: async () => createDirectionsResult(),
        },
        {
          integrationId: "routing-second",
          providerId: "second",
          getRoute: async () => createDirectionsResult(),
        },
      ],
    });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query }, reply);
    expect(reply.code).toBe(200);
    expect(reply.body).toMatchObject({ provider: "routing-second" });
  });

  it.each([
    ["departAt", "approximate", 200],
    ["arriveBy", "approximate", 200],
    ["arriveBy", "unsupported", 503],
  ] as const)(
    "checks the declared %s anchor for optimization (%s)",
    async (anchor, arrival, status) => {
      const optimizeRoute = vi.fn(async () => createDirectionsResult());
      const environment = createRoutingHandlerEnvironment({
        routingProviders: [
          {
            integrationId: query.provider,
            providerId: "scheduled",
            getRoute: async () => createDirectionsResult(),
            optimizeRoute,
            temporal: {
              tripDepartAt: "approximate",
              tripArriveBy: arrival,
              dwell: "approximate",
              waypointDepartAfter: "approximate",
              waypointArriveBy: "approximate",
              timeDependentTravel: "unsupported",
            },
          },
        ],
      });
      const options = {
        ...query,
        waypoints: "0,0;0.002,0;0.003,0;0.004,0",
        [anchor]: "2027-03-04T17:15",
      };
      const reply = createRoutingTestReply();
      await environment.getHandler("/directions/optimize")({ query: options }, reply);
      expect(reply.code).toBe(status);
      expect(optimizeRoute).toHaveBeenCalledTimes(status === 200 ? 1 : 0);

      const ordinary = createRoutingTestReply();
      await environment.getHandler("/directions")({ query: options }, ordinary);
      expect(ordinary.code).toBe(503);
    },
  );

  it("does not fall back when the requested provider fails", async () => {
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-first",
          providerId: "first",
          getRoute: async () => createDirectionsResult(),
        },
        {
          integrationId: "routing-second",
          providerId: "second",
          getRoute: async () => {
            throw new Error("offline");
          },
        },
      ],
    });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query }, reply);
    expect(reply.code).toBe(502);
  });

  it("does not bypass required exclusion capabilities", async () => {
    const environment = createRoutingHandlerEnvironment({
      closurePoints: [[0.001, 0]],
      routingProviders: [
        {
          integrationId: "routing-second",
          providerId: "second",
          supportsExclusions: false,
          getRoute: async () => createDirectionsResult(),
        },
        {
          integrationId: "routing-aware",
          providerId: "aware",
          supportsExclusions: true,
          getRoute: async () => createDirectionsResult(),
        },
      ],
    });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query: { ...query, avoidClosures: "1" } }, reply);
    expect(reply.code).toBe(503);
  });

  it("rejects malformed pins and separates pinned cache identities", () => {
    expect(() =>
      parseDirectionsRequest({ ...query, provider: "https://host" }, DIRECTIONS_REQUEST_POLICY),
    ).toThrow();
    const a = parseDirectionsRequest(query, DIRECTIONS_REQUEST_POLICY);
    const b = parseDirectionsRequest(
      { ...query, provider: "routing-first" },
      DIRECTIONS_REQUEST_POLICY,
    );
    expect(createDirectionsCacheIdentity(a, null, "order")).not.toEqual(
      createDirectionsCacheIdentity(b, null, "order"),
    );
  });
});

describe("an engine that finds no route", () => {
  const unpinned = { waypoints: "0,0;0.002,0", mode: "driving" };
  const engines = (secondRoutes: boolean) => [
    {
      integrationId: "routing-first",
      providerId: "first",
      getRoute: async () => createDirectionsResult([]),
    },
    {
      integrationId: "routing-second",
      providerId: "second",
      getRoute: async () =>
        createDirectionsResult(
          secondRoutes
            ? [
                {
                  geometry: [
                    [0, 0],
                    [0.002, 0],
                  ],
                  distance: 222,
                  duration: 30,
                  legs: [],
                  steps: [],
                  mode: "driving",
                } as never,
              ]
            : [],
        ),
    },
  ];

  it("honors no-route even with unknown coverage", async () => {
    const environment = createRoutingHandlerEnvironment({ routingProviders: engines(true) });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query: unpinned }, reply);
    expect(reply.code).toBe(200);
    expect(reply.body).toMatchObject({ provider: "routing-first", routes: [] });
  });

  it("answers no routes, not an outage, when no engine finds one", async () => {
    const environment = createRoutingHandlerEnvironment({ routingProviders: engines(false) });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query: unpinned }, reply);
    expect(reply.code).toBe(200);
    expect(reply.body).toMatchObject({ routes: [], provider: "routing-first" });
  });
});

describe("regional directions", () => {
  // Synthetic border with a narrow notch just east of Aachen.
  const region = {
    outer: [
      [
        [6, 47],
        [15, 47],
        [15, 55],
        [6.095, 55],
        [6.095, 50.7],
        [6.094, 50.7],
        [6.094, 55],
        [6, 55],
        [6, 47],
      ],
    ],
    exclusions: [],
  } as const;
  const berlin = "13.4,52.5;13.5,52.5";
  function environment() {
    let boundaries = [region] as readonly CoveragePolygon[];
    const order = ["routing-local", "routing-hosted"];
    const local = vi.fn(async () => createDirectionsResult([]));
    const hosted = vi.fn(async () =>
      createDirectionsResult([
        {
          geometry: [
            [1, 1],
            [2, 2],
          ],
          contributors: [{ sourceId: "hosted", name: "Hosted" }],
          duration: 3,
          distance: 4,
          legs: [],
          steps: [],
          mode: "driving",
        } as never,
      ]),
    );
    const withCache = vi.fn(async (_key: string, _ttl: number, run: () => Promise<unknown>) =>
      run(),
    );
    const api = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-local",
          providerId: "local",
          getCoverage: () => boundaries,
          getRoute: local,
          optimizeRoute: local,
        },
        {
          integrationId: "routing-hosted",
          providerId: "hosted",
          getRoute: hosted,
          optimizeRoute: hosted,
        },
      ],
      contextOverrides: { getProviderOrder: () => order, cache: { withCache } as never },
    });
    async function request(waypoints: string, provider?: string, path = "/directions") {
      const reply = createRoutingTestReply();
      await api.getHandler(path)(
        { query: { waypoints, mode: "driving", ...(provider && { provider }) } },
        reply,
      );
      expect(reply.code).toBe(200);
      expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
      return reply.body;
    }
    return {
      local,
      hosted,
      request,
      order,
      withCache,
      moveBoundary: () => {
        boundaries = [
          {
            ...region,
            exclusions: [
              [
                [13, 52],
                [14, 52],
                [14, 53],
                [13, 53],
                [13, 52],
              ],
            ],
          },
        ];
      },
    };
  }
  it.each([
    ["Tokyo", "139.7,35.6;139.8,35.7"],
    ["Aachen to Liège", "6.08,50.775;5.57,50.63"],
    ["both ends inside across the notch", "6.08,50.775;6.11,50.775"],
    ["intermediate stop outside", "6.08,50.775;5.57,50.63;6.09,50.78"],
  ])("asks only the next provider for %s", async (_, points) => {
    const { request, local, hosted } = environment();
    expect(await request(points)).toMatchObject({
      provider: "routing-hosted",
      routes: [{ duration: 3, contributors: [{ sourceId: "hosted" }] }],
    });
    expect(local).not.toHaveBeenCalled();
    expect(hosted).toHaveBeenCalledOnce();
  });
  it("skips a throwing coverage getter, records the failure and bypasses cache", async () => {
    const recordProviderCall = vi.fn(),
      local = vi.fn(),
      withCache = vi.fn();
    const service = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-local",
          providerId: "local",
          getCoverage() {
            throw new Error("boundary unavailable");
          },
          getRoute: local,
        },
        {
          integrationId: "routing-hosted",
          providerId: "hosted",
          getRoute: async () => createDirectionsResult([]),
        },
      ],
      metricsRecorder: { recordProviderCall } as never,
      contextOverrides: {
        getProviderOrder: () => ["routing-local", "routing-hosted"],
        cache: { withCache } as never,
      },
    });
    const reply = createRoutingTestReply();
    await service.getHandler("/directions")(
      { query: { waypoints: berlin, mode: "driving" } },
      reply,
    );
    expect(reply.body).toMatchObject({ provider: "routing-hosted" });
    expect(recordProviderCall).toHaveBeenCalledWith(
      { providerId: "routing-local", method: "getCoverage", outcome: "error" },
      expect.any(Number),
    );
    expect(local).not.toHaveBeenCalled();
    expect(withCache).not.toHaveBeenCalled();
  });
  it("stops on a covered empty, then re-evaluates order and coverage", async () => {
    const { request, local, hosted, order, withCache, moveBoundary } = environment();
    expect(await request(berlin)).toMatchObject({ provider: "routing-local", routes: [] });
    expect(hosted).not.toHaveBeenCalled();
    order.reverse();
    expect(await request(berlin)).toMatchObject({ provider: "routing-hosted" });
    order.reverse();
    moveBoundary();
    expect(await request(berlin)).toMatchObject({ provider: "routing-hosted" });
    expect(local).toHaveBeenCalledOnce();
    expect(withCache).not.toHaveBeenCalled();
  });
  it("tries the next provider after failure and marks a last-resort answer even when empty", async () => {
    const { request, local, hosted } = environment();
    local.mockRejectedValueOnce(new Error("down"));
    expect(await request(berlin)).toMatchObject({ provider: "routing-hosted" });
    hosted.mockRejectedValueOnce(new Error("down"));
    const crossing = "6.08,50.775;5.57,50.63";
    expect(await request(crossing)).toMatchObject({
      provider: "routing-local",
      partial: "area",
      routes: [],
    });
    expect(await request(crossing, "routing-local")).toMatchObject({
      provider: "routing-local",
      partial: "area",
    });
    expect(hosted).toHaveBeenCalledTimes(2);
  });
  it("stops on an empty optimization within the extract", async () => {
    const { request, hosted } = environment();
    expect(
      await request("13.4,52.5;13.5,52.5;13.6,52.5", undefined, "/directions/optimize"),
    ).toMatchObject({ provider: "routing-local", routes: [] });
    expect(hosted).not.toHaveBeenCalled();
  });

  it("orders optimized directions before contacting an engine", async () => {
    const { request, local } = environment();
    expect(
      await request("6.08,50.775;6.11,50.775;6.12,50.775", undefined, "/directions/optimize"),
    ).toMatchObject({ provider: "routing-hosted" });
    expect(local).not.toHaveBeenCalled();
  });
});
