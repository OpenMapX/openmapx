import {
  ProviderDeclinedError,
  type QuotaDecision,
  RouteTooFarError,
  type UpstreamRuntime,
} from "@openmapx/integration-framework";
import { describe, expect, it, vi } from "vitest";
import {
  createDirectionsResult,
  createRoutingHandlerEnvironment,
  createRoutingTestReply,
} from "./support/routing-handler-contract.js";

const WAYPOINTS = "0.1,51.1;0.2,51.2";

function fakeRuntime(limitPerBucket: number, options: { unavailable?: boolean } = {}) {
  const used = new Map<string, number>();
  const consumeQuota = vi.fn(
    async (input: { bucket: string; cost: number }): Promise<QuotaDecision> => {
      if (options.unavailable) {
        return { allowed: false, remaining: {}, retryAt: null, diagnostic: "store_unavailable" };
      }
      const current = used.get(input.bucket) ?? 0;
      if (current + input.cost > limitPerBucket) {
        return { allowed: false, remaining: {}, retryAt: Date.now() + 42_000 };
      }
      used.set(input.bucket, current + input.cost);
      return { allowed: true, remaining: {}, retryAt: null };
    },
  );
  return {
    consumeQuota,
    runtime: { consumeQuota } as unknown as UpstreamRuntime,
  };
}

function provider(integrationId: string, priority: number) {
  const getRoute = vi.fn(async () => createDirectionsResult());
  const optimizeRoute = vi.fn(async () => createDirectionsResult());
  return {
    getRoute,
    optimizeRoute,
    fixture: { integrationId, providerId: integrationId, priority, getRoute, optimizeRoute },
  };
}

describe("routing provider admission", () => {
  it("answers 429 and never calls the engine once its shared budget is spent", async () => {
    const engine = provider("routing-valhalla", 1);
    const { runtime, consumeQuota } = fakeRuntime(2);
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [engine.fixture],
      contextOverrides: { upstreamRuntime: runtime },
    });
    const directions = environment.getHandler("/directions");

    const replies = [];
    for (let index = 0; index < 3; index += 1) {
      const reply = createRoutingTestReply();
      await directions({ query: { waypoints: WAYPOINTS, mode: "driving" } }, reply);
      replies.push(reply);
    }

    expect(replies.map((reply) => reply.code)).toEqual([200, 200, 429]);
    expect(engine.getRoute).toHaveBeenCalledTimes(2);
    expect(replies[2]?.header).toHaveBeenCalledWith("Retry-After", "42");
    expect(consumeQuota).toHaveBeenLastCalledWith({
      bucket: "routing-provider:routing-valhalla",
      cost: 1,
      windows: [
        { id: "minute", limit: 3_000, durationMs: 60_000 },
        { id: "day", limit: 500_000, durationMs: 86_400_000 },
      ],
    });
  });

  it("meters the engine in process when the shared store is unavailable", async () => {
    const engine = provider("routing-valhalla", 1);
    const { runtime } = fakeRuntime(10, { unavailable: true });
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [engine.fixture],
      contextOverrides: {
        upstreamRuntime: runtime,
        config: { providerRequestsPerMinute: 2 },
      },
    });
    const directions = environment.getHandler("/directions");
    const codes: number[] = [];
    for (let index = 0; index < 3; index += 1) {
      const reply = createRoutingTestReply();
      await directions({ query: { waypoints: WAYPOINTS, mode: "driving" } }, reply);
      codes.push(reply.code);
    }

    expect(codes).toEqual([200, 200, 429]);
    expect(engine.getRoute).toHaveBeenCalledTimes(2);
  });

  it("reports the preferred engine's upstream failure, not the fallback's refusal", async () => {
    const preferred = provider("routing-valhalla", 1);
    preferred.getRoute.mockRejectedValue(new Error("upstream 500"));
    const fallback = provider("routing-osrm", 2);
    const consumeQuota = vi.fn(async (input: { bucket: string }) =>
      input.bucket === "routing-provider:routing-osrm"
        ? { allowed: false, remaining: {}, retryAt: Date.now() + 10_000 }
        : { allowed: true, remaining: {}, retryAt: null },
    );
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [preferred.fixture, fallback.fixture],
      contextOverrides: { upstreamRuntime: { consumeQuota } as unknown as UpstreamRuntime },
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS, mode: "driving" } },
      reply,
    );

    expect(reply.code).toBe(502);
    expect(preferred.getRoute).toHaveBeenCalledOnce();
    expect(fallback.getRoute).not.toHaveBeenCalled();
  });

  it.each([
    ["the next engine's route", new RouteTooFarError(), undefined, 200, undefined],
    [
      "a trip too far for every engine",
      new RouteTooFarError(),
      new RouteTooFarError(),
      422,
      "ROUTE_TOO_FAR",
    ],
    [
      "options no engine supports",
      new RouteTooFarError(),
      new ProviderDeclinedError("unsupported"),
      422,
      "ROUTE_OPTIONS_UNSUPPORTED",
    ],
    [
      "options one engine turns down before one without coverage",
      new ProviderDeclinedError("unsupported"),
      new ProviderDeclinedError("no-coverage"),
      422,
      "ROUTE_OPTIONS_UNSUPPORTED",
    ],
    [
      "options one engine turns down after one without data",
      new ProviderDeclinedError("no-data"),
      new ProviderDeclinedError("unsupported"),
      422,
      "ROUTE_OPTIONS_UNSUPPORTED",
    ],
    [
      "a place without coverage or data",
      new ProviderDeclinedError("no-coverage"),
      new ProviderDeclinedError("no-data"),
      502,
      "ROUTING_UNAVAILABLE",
    ],
    [
      "an outage before the refusal",
      new Error("upstream 500"),
      new ProviderDeclinedError("unsupported"),
      502,
      "ROUTING_UNAVAILABLE",
    ],
  ])("answers %s when an engine turns the trip down", async (_, first, second, status, code) => {
    const preferred = provider("routing-valhalla", 1);
    preferred.getRoute.mockRejectedValue(first);
    const fallback = provider("routing-osrm", 2);
    if (second) fallback.getRoute.mockRejectedValue(second);
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [preferred.fixture, fallback.fixture],
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS, mode: "driving" } },
      reply,
    );

    expect(reply.code).toBe(status);
    expect((reply.body as { code?: string }).code).toBe(code);
  });

  it("never evades an exhausted budget by switching engines", async () => {
    const preferred = provider("routing-valhalla", 1);
    const fallback = provider("routing-osrm", 2);
    const { runtime } = fakeRuntime(0);
    const consumeQuota = vi.fn(async (input: { bucket: string }) =>
      input.bucket === "routing-provider:routing-osrm"
        ? { allowed: true, remaining: {}, retryAt: null }
        : runtime.consumeQuota({ bucket: input.bucket, cost: 1, windows: [] }),
    );
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [preferred.fixture, fallback.fixture],
      contextOverrides: { upstreamRuntime: { consumeQuota } as unknown as UpstreamRuntime },
    });
    const reply = createRoutingTestReply();

    await environment.getHandler("/directions")(
      { query: { waypoints: WAYPOINTS, mode: "driving" } },
      reply,
    );

    expect(reply.code).toBe(429);
    expect(preferred.getRoute).not.toHaveBeenCalled();
    expect(fallback.getRoute).not.toHaveBeenCalled();
  });

  it("applies operator limits and admits optimize calls too", async () => {
    const engine = provider("routing-valhalla", 1);
    const { runtime, consumeQuota } = fakeRuntime(1);
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [engine.fixture],
      contextOverrides: {
        upstreamRuntime: runtime,
        config: { providerRequestsPerMinute: 5, providerRequestsPerDay: 50 },
      },
    });
    const optimize = environment.getHandler("/directions/optimize");
    const first = createRoutingTestReply();
    const second = createRoutingTestReply();

    await optimize({ query: { waypoints: `${WAYPOINTS};0.3,51.3`, mode: "driving" } }, first);
    await optimize({ query: { waypoints: `${WAYPOINTS};0.4,51.4`, mode: "driving" } }, second);

    expect([first.code, second.code]).toEqual([200, 429]);
    expect(engine.optimizeRoute).toHaveBeenCalledOnce();
    expect(consumeQuota.mock.calls[0]?.[0]).toMatchObject({
      windows: [
        { id: "minute", limit: 5 },
        { id: "day", limit: 50 },
      ],
    });
  });

  it("charges the lower of the deployment budget and the engine's own ceiling", async () => {
    const engine = provider("routing-osrm", 1);
    const { runtime, consumeQuota } = fakeRuntime(1);
    const environment = createRoutingHandlerEnvironment({
      routingProviders: [
        { ...engine.fixture, admissionCeiling: () => ({ perMinute: 60, perDay: 10_000 }) },
      ],
      contextOverrides: { upstreamRuntime: runtime },
    });
    const directions = environment.getHandler("/directions");
    const first = createRoutingTestReply();
    const second = createRoutingTestReply();

    await directions({ query: { waypoints: WAYPOINTS, mode: "driving" } }, first);
    await directions({ query: { waypoints: WAYPOINTS, mode: "driving" } }, second);

    expect(consumeQuota.mock.calls[0]?.[0]).toMatchObject({
      windows: [
        { id: "minute", limit: 60 },
        { id: "day", limit: 10_000 },
      ],
    });
    expect([first.code, second.code]).toEqual([200, 429]);
    expect(engine.getRoute).toHaveBeenCalledOnce();
  });
});

describe("routing provider cooldown", () => {
  const germany = [
    {
      outer: [
        [
          [5, 47],
          [16, 47],
          [16, 56],
          [5, 56],
          [5, 47],
        ] as [number, number][],
      ],
      exclusions: [],
    },
  ];
  function chain() {
    const local = provider("routing-local", 1);
    const hosted = provider("routing-hosted", 2);
    const { runtime, consumeQuota } = fakeRuntime(50);
    const health = {
      isHealthy: vi.fn(async (_id: string) => true),
      recordSuccess: vi.fn(async () => {}),
      recordFailure: vi.fn(async () => {}),
      getSnapshot: vi.fn(),
    };
    const directions = createRoutingHandlerEnvironment({
      routingProviders: [{ ...local.fixture, getCoverage: () => germany }, hosted.fixture],
      contextOverrides: { providerHealth: health, upstreamRuntime: runtime },
    }).getHandler("/directions");
    async function route(waypoints = "13.3,52.5;13.4,52.5") {
      const reply = createRoutingTestReply();
      await directions({ query: { waypoints, mode: "driving" } }, reply);
      return reply;
    }
    return { local, hosted, health, route, consumeQuota };
  }

  it("skips a timed-out covered engine before admission until it can answer no route", async () => {
    const { local, hosted, health, route, consumeQuota } = chain();
    local.getRoute.mockRejectedValueOnce(new DOMException("deadline", "TimeoutError"));
    expect((await route()).body).toMatchObject({ provider: "routing-hosted" });
    expect(health.recordFailure).toHaveBeenCalledWith(
      "routing-local",
      expect.any(Number),
      "timeout",
      undefined,
      true,
    );
    health.isHealthy.mockResolvedValueOnce(false);
    expect((await route()).body).toMatchObject({ provider: "routing-hosted" });
    expect(local.getRoute).toHaveBeenCalledOnce();
    expect(consumeQuota).toHaveBeenCalledTimes(3);
    expect((await route()).body).toMatchObject({ provider: "routing-local", routes: [] });
    expect(hosted.getRoute).toHaveBeenCalledTimes(2);
    expect(health.isHealthy.mock.calls.flat()).toEqual([
      "routing-local",
      "routing-hosted",
      "routing-local",
      "routing-hosted",
      "routing-local",
    ]);
  });

  it("never takes a deferred probe ahead of a complete answer or uses a down last resort", async () => {
    const { local, hosted, health, route } = chain();
    const outside = "139.7,35.6;139.8,35.6";
    expect((await route(outside)).body).toMatchObject({ provider: "routing-hosted" });
    expect(health.isHealthy.mock.calls).toEqual([["routing-hosted"]]);
    hosted.getRoute.mockRejectedValueOnce(new Error("down"));
    health.isHealthy.mockImplementation(async (id) => id !== "routing-local");
    expect((await route(outside)).code).toBe(502);
    expect(local.getRoute).not.toHaveBeenCalled();
  });
});
