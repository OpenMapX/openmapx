import type { RoutingOptions } from "@openmapx/core";
import { RoutingProviderError } from "@openmapx/integration-framework";
import type { DirectionsResult, RoutingProvider } from "@openmapx/provider-kit/routing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { boundEvent, effect, roadConditionEvent } from "./support/road-condition.js";
import {
  closureRoutingContract,
  createDirectionsResult,
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract.js";

vi.mock("../closures.js", async (importOriginal) => {
  const { withStubbedClosureExclusions } = await import("./support/closure-exclusion-stub.js");
  return withStubbedClosureExclusions(await importOriginal<typeof import("../closures.js")>());
});

const WAYPOINTS_QUERY = "0.1,51.1;0.2,51.2";

describe("/directions handler — avoidClosures=true with active closures", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("filters the chain to exclusion-capable providers", async () => {
    const fallbackSpy = vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult());
    const capableSpy = vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult());
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-fallback",
          providerId: "engine-a",
          priority: 20,
          getRoute: fallbackSpy,
        },
        {
          integrationId: "routing-closure-aware",
          providerId: "engine-b",
          priority: 10,
          supportsExclusions: true,
          getRoute: capableSpy,
        },
      ],
      closurePoints: [[0.15, 51.15]],
    });

    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS_QUERY, avoidClosures: "true" } },
      reply,
    );

    expect(capableSpy).toHaveBeenCalledOnce();
    expect(fallbackSpy).not.toHaveBeenCalled();
  });

  it("maps a provider capability failure to 503 without naming an engine", async () => {
    const providerSpy = vi.fn(async () => {
      throw new RoutingProviderError(
        "unsupported-exclusions",
        "provider cannot represent this exclusion geometry",
      );
    });
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-closure-aware",
          providerId: "engine-b",
          supportsExclusions: true,
          getRoute: providerSpy,
        },
      ],
      closurePoints: [[0.15, 51.15]],
    });

    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS_QUERY, avoidClosures: "true" } },
      reply,
    );

    expect(reply.code).toBe(503);
    expect(reply.body).toEqual({
      code: "ROUTING_UNAVAILABLE",
      error: "Closure avoidance unavailable for this route",
    });
  });

  it("reports routing evidence as unsupported without engine proof and disables HTTP caching", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-12T12:00:00Z") });
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-closure-aware",
          providerId: "engine-b",
          supportsExclusions: true,
          getRoute: vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult()),
        },
      ],
      closureEvents: [boundEvent()],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS_QUERY, avoidClosures: "true" } },
      reply,
    );

    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.body).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        evaluatedAt: expect.any(String),
        reasons: expect.arrayContaining(["unverified_engine_application"]),
      },
    });
  });

  it("never turns a situation without routing evidence into an exclusion", async () => {
    const getRoute = vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult());
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-closure-aware",
          providerId: "engine-b",
          supportsExclusions: true,
          getRoute,
        },
      ],
      closureEvents: [roadConditionEvent()],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS_QUERY, avoidClosures: "true" } },
      reply,
    );

    expect(getRoute.mock.calls[0]?.[2]).not.toHaveProperty("excludeLocations");
    expect(reply.body).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        reasons: expect.arrayContaining(["missing_routing_evidence"]),
      },
    });
  });

  it("does not claim current shared traffic without pinned-engine proof", async () => {
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-valhalla",
          providerId: "valhalla",
          getRoute: vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult()),
        },
      ],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")({ query: { waypoints: WAYPOINTS_QUERY } }, reply);

    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.body).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        evaluatedAt: expect.any(String),
        validUntil: null,
        reasons: ["unverified_engine_application"],
      },
    });
  });

  it("disables current traffic for a future route and reports that limitation", async () => {
    const provider = vi.fn<RoutingProvider["getRoute"]>(async () => createDirectionsResult());
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-time-aware",
          providerId: "engine-b",
          supportsTimeAware: true,
          getRoute: provider,
        },
      ],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      {
        query: {
          waypoints: WAYPOINTS_QUERY,
          departAt: "2026-09-12T10:00",
        },
      },
      reply,
    );

    expect(provider.mock.calls[0]?.[2]).toMatchObject({ useLiveTraffic: false });
    expect(reply.header).toHaveBeenCalledWith("Cache-Control", "no-store");
    expect(reply.body).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        reasons: ["unsupported_future_shared_traffic"],
      },
    });
  });
});

describe("/directions handler — a road closed to all but local access", () => {
  const street: [number, number][] = [
    [13.485, 52.437],
    [13.487, 52.437],
  ];
  const localAccessOnly = { kind: "all" as const, except: [{ usage: "local_access" as const }] };
  const localAccessClosure = boundEvent(
    { id: "local:1", geometry: { type: "LineString", coordinates: street } },
    effect("local:1/closure", "closure", { applicability: localAccessOnly }),
    { applicability: localAccessOnly },
  );
  afterEach(() => {
    vi.useRealTimers();
  });

  const route = (geometry: [number, number][]): DirectionsResult["routes"][0] => ({
    distance: 1,
    duration: 1,
    geometry,
    legs: [],
    steps: [],
    mode: "driving",
  });

  it("plans the destination onto it and marks only the route that drives it", async () => {
    vi.useFakeTimers({ now: Date.parse("2026-09-12T12:00:00Z") });
    const getRoute = vi.fn<RoutingProvider["getRoute"]>(async () =>
      createDirectionsResult([
        route([
          [13.3, 52.5],
          [13.4855, 52.437],
          [13.4862, 52.437],
        ]),
        route([
          [13.3, 52.5],
          [13.4861, 52.4372],
        ]),
      ]),
    );
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        { integrationId: "routing-a", providerId: "a", supportsExclusions: true, getRoute },
      ],
      closureEvents: [localAccessClosure],
    });
    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")(
      { query: { waypoints: "13.3,52.5;13.486,52.43705", avoidClosures: "true" } },
      reply,
    );

    const options = getRoute.mock.calls[0]?.[2] as RoutingOptions | undefined;
    expect(options?.localAccess?.destination).toMatchObject({ snapOntoClosure: true });
    expect(options?.excludeLocations ?? []).toEqual([]);
    const routes = (reply.body as DirectionsResult).routes;
    expect(routes.map((r) => r.usesLocalAccessRoad)).toEqual([true, undefined]);
  });
});

describe("/directions handler — routing metrics", () => {
  it("records provider latency and route-level alternate/baseline values", async () => {
    const metricsRecorder = {
      recordProviderCall: vi.fn(),
      recordRoutingRequest: vi.fn(),
    };
    const valhallaSpy = vi.fn(async () =>
      createDirectionsResult([
        { duration: 600, baselineDuration: 500 } as DirectionsResult["routes"][number],
        { duration: 700, baselineDuration: 650 } as DirectionsResult["routes"][number],
        { duration: 800, baselineDuration: 750 } as DirectionsResult["routes"][number],
      ]),
    );
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        {
          integrationId: "routing-preferred",
          providerId: "engine-b",
          priority: 10,
          supportsExclusions: true,
          getRoute: valhallaSpy,
        },
      ],
      metricsRecorder,
    });

    const reply = createRoutingTestReply();
    await environment.getHandler("/directions")({ query: { waypoints: WAYPOINTS_QUERY } }, reply);

    expect(metricsRecorder.recordProviderCall).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "routing-preferred",
        method: "getRoute",
        outcome: "ok",
      }),
      expect.any(Number),
    );
    expect(metricsRecorder.recordRoutingRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "routing-preferred",
        operation: "directions",
        outcome: "ok",
        routeCount: 3,
        alternateCount: 2,
        trafficDelaySeconds: 100,
        baselineAvailable: true,
      }),
    );
  });
});

closureRoutingContract({
  name: "directions",
  path: "/directions",
  operation: "directions",
  waypointsQuery: WAYPOINTS_QUERY,
});
