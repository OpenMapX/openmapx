import type { DirectionsResult, TravelMode } from "@openmapx/provider-kit/routing";
import { describe, expect, it, vi } from "vitest";
import {
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract.js";

function makeDirectionsResult(): DirectionsResult {
  const route = {
    distance: 300_000,
    duration: 12_000,
    geometry: Array.from({ length: 7 }, (_, i) => [i * 0.45, 50]) as [number, number][],
    legs: [],
    steps: [],
    mode: "driving" as TravelMode,
  };
  return { waypoints: [], routes: [route], activeRouteIndex: 0 };
}

function createEvRoutingEnvironment() {
  const getRoute = vi.fn(async () => makeDirectionsResult());
  const getMatrix = vi.fn(async (s: unknown[], t: unknown[]) =>
    s.map(() => t.map(() => ({ seconds: 120, km: 2 }))),
  );
  const chargingSites = {
    id: "openconditions",
    searchSites: vi.fn().mockResolvedValue({ sites: [] }),
    getSite: vi.fn().mockResolvedValue(null),
  };
  return createRoutingHandlerEnvironment({
    routingProviders: [
      {
        integrationId: "valhalla",
        providerId: "valhalla",
        getRoute,
        getMatrix,
      },
    ],
    additionalIntegrations: {
      "charging-sites": [
        {
          id: "openconditions",
          providers: new Map<string, unknown[]>([["charging-sites", [chargingSites]]]),
        },
      ],
    },
  });
}

const VALID_BODY = {
  waypoints: [
    [0, 50],
    [2.7, 50],
  ],
  vehicleId: "volkswagen:id_4:2024:id_4",
  socStartPct: 80,
};

const VALID_VEHICLE = {
  batteryKwh: 77,
  baseWhPerKm: 170,
  maxDcKw: 150,
  maxAcKw: 11,
  connectors: ["ccs2", "type2"],
};

async function invokeEvRoute(body: Record<string, unknown>) {
  const environment = createEvRoutingEnvironment();
  const reply = createRoutingTestReply();
  await environment.getHandler("/directions/ev")({ body }, reply);
  return reply;
}

describe("POST /directions/ev — input hardening", () => {
  it.each([
    ["waypoints are missing", {}],
    ["socStartPct is out of range", { ...VALID_BODY, socStartPct: 150 }],
    ["socArrivalMinPct is non-numeric", { ...VALID_BODY, socArrivalMinPct: "abc" }],
    ["departAt is not a date", { ...VALID_BODY, departAt: "tomorrow morning" }],
    ["departAt is not a real calendar date", { ...VALID_BODY, departAt: "2026-02-30T08:00" }],
    [
      "the inline vehicle spec is malformed",
      { ...VALID_BODY, vehicleId: undefined, vehicle: { batteryKwh: 0 } },
    ],
    [
      "a vehicle figure is far outside any real vehicle",
      { ...VALID_BODY, vehicle: { ...VALID_VEHICLE, batteryKwh: 1e-322 } },
    ],
    ["a network name is not text", { ...VALID_BODY, preferredNetworks: [{}] }],
    ["too many networks are listed", { ...VALID_BODY, avoidedNetworks: Array(101).fill("Ionity") }],
  ])("400s when %s", async (_caseName, body) => {
    const reply = await invokeEvRoute(body);
    expect(reply.code).toBe(400);
  });

  it("refuses a stop on the way instead of leaving it out", async () => {
    const [origin, destination] = VALID_BODY.waypoints;
    const reply = await invokeEvRoute({
      ...VALID_BODY,
      waypoints: [origin, [1.3, 50], destination],
    });
    expect(reply.code).toBe(400);
    expect(reply.body).toEqual({ error: expect.stringContaining("one start and one destination") });
  });

  it("plans for a caller's own vehicle and networks", async () => {
    const reply = await invokeEvRoute({
      ...VALID_BODY,
      vehicleId: undefined,
      vehicle: VALID_VEHICLE,
      preferredNetworks: ["Ionity"],
    });
    expect(reply.code).toBeLessThan(400);
  });

  it("does not 400 on a valid body", async () => {
    const reply = await invokeEvRoute(VALID_BODY);
    expect(reply.code).toBeLessThan(400);
    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.body).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        evaluatedAt: expect.any(String),
        validUntil: null,
        reasons: expect.arrayContaining(["unverified_engine_application"]),
      },
    });
  });

  it("rebuilds the guarded plan with the next driving provider after failure", async () => {
    const failing = vi.fn(async () => {
      throw new Error("primary route provider unavailable");
    });
    const succeeding = vi.fn(async () => makeDirectionsResult());
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-first",
          providerId: "engine-a",
          priority: 10,
          getRoute: failing,
        },
        {
          integrationId: "routing-second",
          providerId: "engine-b",
          priority: 20,
          getRoute: succeeding,
        },
      ],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions/ev")({ body: VALID_BODY }, reply);

    expect(reply.code).toBe(200);
    expect(failing).toHaveBeenCalledOnce();
    expect(succeeding).toHaveBeenCalledOnce();
    expect(reply.body).toMatchObject({ provider: "routing-second" });
  });

  const noRoute = (): DirectionsResult => ({ waypoints: [], routes: [], activeRouteIndex: 0 });
  const twoEngines = (
    first: () => Promise<DirectionsResult>,
    second: () => Promise<DirectionsResult>,
  ) =>
    createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-first",
          providerId: "engine-a",
          priority: 10,
          getRoute: vi.fn(first),
        },
        {
          integrationId: "routing-second",
          providerId: "engine-b",
          priority: 20,
          getRoute: vi.fn(second),
        },
      ],
    });

  it("stops an EV plan after a covered no-route answer", async () => {
    const second = vi.fn(async () => makeDirectionsResult());
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-first",
          providerId: "first",
          priority: 1,
          getRoute: async () => noRoute(),
          getCoverage: () => [
            {
              outer: [
                [
                  [-1, 49],
                  [3, 49],
                  [3, 51],
                  [-1, 51],
                  [-1, 49],
                ],
              ],
              exclusions: [],
            },
          ],
        },
        { integrationId: "routing-second", providerId: "second", priority: 2, getRoute: second },
      ],
    });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions/ev")({ body: VALID_BODY }, reply);
    expect(reply.body).toMatchObject({ provider: "routing-first", routes: [] });
    expect(second).not.toHaveBeenCalled();
  });

  it("asks the next engine when the first finds no route", async () => {
    const environment = twoEngines(
      async () => noRoute(),
      async () => makeDirectionsResult(),
    );
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions/ev")({ body: VALID_BODY }, reply);

    expect(reply.code).toBe(200);
    expect(reply.body).toMatchObject({ provider: "routing-second" });
    expect((reply.body as DirectionsResult).routes).toHaveLength(1);
  });

  it("answers no routes, not an outage, when no engine finds one", async () => {
    const environment = twoEngines(
      async () => noRoute(),
      async () => {
        throw new Error("second engine unavailable");
      },
    );
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions/ev")({ body: VALID_BODY }, reply);

    expect(reply.code).toBe(200);
    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.body).toMatchObject({
      routes: [],
      provider: "routing-first",
      stops: [],
      totals: { driveSeconds: 0, chargeSeconds: 0, energyKwh: 0 },
      warnings: [],
    });
  });
});
