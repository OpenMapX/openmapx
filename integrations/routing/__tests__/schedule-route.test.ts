import type { LoadedIntegration } from "@openmapx/integration-framework";
import {
  createFencedMemoryCache,
  createMockIntegrationContext,
} from "@openmapx/integration-framework/testing";
import type { LngLat } from "@openmapx/mobility-core/geometry";
import type { DirectionsResult, RoutingProvider } from "@openmapx/provider-kit/routing";
import { describe, expect, it, vi } from "vitest";
import { setup } from "../index.js";

const COLOGNE: LngLat = [6.96, 50.94];
const BONN: LngLat = [7.1, 50.73];

/** A loaded routing integration that registered exactly `provider`. */
function routingIntegration(id: string, provider: RoutingProvider): LoadedIntegration {
  return {
    id,
    manifest: { id, domains: ["routing"] },
    config: {},
    directory: `/integrations/${id}`,
    isBuiltIn: true,
    enabled: true,
    providers: new Map([["routing", [provider]]]),
    strings: {},
    loadState: "loaded",
    shutdownHandlers: [],
  };
}

type MockContext = ReturnType<typeof createMockIntegrationContext>;

function newContext(): MockContext {
  const ctx = createMockIntegrationContext();
  setup(ctx);
  return ctx;
}

async function post(ctx: MockContext, body: unknown) {
  const route = ctx.registered.routes.find(
    (entry) => entry.method === "POST" && entry.path === "/directions/schedule",
  );
  if (!route) throw new Error("POST /directions/schedule was not registered");
  const sent: { status: number; payload: unknown; headers: Record<string, string> } = {
    status: 200,
    payload: undefined,
    headers: {},
  };
  const reply = {
    status(code: number) {
      sent.status = code;
      return reply;
    },
    header(name: string, value: string) {
      sent.headers[name] = value;
      return reply;
    },
    send(payload: unknown) {
      sent.payload = payload;
      return reply;
    },
  };
  await route.handler({ body } as never, reply as never);
  return sent;
}

describe("POST /directions/schedule", () => {
  it.each([false, true])(
    "serializes accuracy for the actual serving provider (fallback: %s)",
    async (fallback) => {
      const native = {
        tripDepartAt: "native",
        tripArriveBy: "native",
        dwell: "native",
        waypointDepartAfter: "emulated",
        waypointArriveBy: "emulated",
        timeDependentTravel: "native",
      } as const;
      const approximate = {
        tripDepartAt: "approximate",
        tripArriveBy: "approximate",
        dwell: "approximate",
        waypointDepartAfter: "approximate",
        waypointArriveBy: "approximate",
        timeDependentTravel: "unsupported",
      } as const;
      const route = {
        distance: 1000,
        duration: 60,
        geometry: [COLOGNE, BONN],
        legs: [{ distance: 1000, duration: 60, geometry: [COLOGNE, BONN], steps: [] }],
        steps: [],
        mode: "driving" as const,
      };
      const primary: RoutingProvider = {
        id: "valhalla",
        supportedModes: ["driving"],
        temporal: native,
        getRoute: vi.fn(async (waypoints): Promise<DirectionsResult> => {
          if (fallback) throw new Error("primary unavailable");
          return { waypoints, routes: [route], activeRouteIndex: 0 };
        }),
      };
      const backup: RoutingProvider = {
        id: "osrm",
        supportedModes: ["driving"],
        temporal: approximate,
        getRoute: vi.fn(
          async (waypoints): Promise<DirectionsResult> => ({
            waypoints,
            routes: [route],
            activeRouteIndex: 0,
          }),
        ),
      };
      const ctx = createMockIntegrationContext();
      ctx.getIntegrationsByDomain = (domain) =>
        domain === "routing"
          ? [primary, backup].map((provider) =>
              routingIntegration(`routing-${provider.id}`, provider),
            )
          : [];
      setup(ctx);
      const sent = await post(ctx, { waypoints: [COLOGNE, BONN], departAt: "2026-09-01T09:00" });
      expect(sent.status).toBe(200);
      const body = JSON.parse(JSON.stringify(sent.payload));
      expect(body.provider).toBe(fallback ? "routing-osrm" : "routing-valhalla");
      expect(body.fidelity).toBe(fallback ? "approximate" : "exact");
      expect(body.temporal).toEqual(fallback ? approximate : native);
      expect(
        body.warnings.filter(
          (warning: { kind: string }) => warning.kind === "approximate-travel-times",
        ),
      ).toEqual(fallback ? [{ kind: "approximate-travel-times", providerId: "routing-osrm" }] : []);
    },
  );

  it.each([
    { anchor: { departAt: "" }, status: 422 },
    { anchor: { arriveBy: "" }, status: 422 },
    { anchor: { departAt: 42 }, status: 400 },
    { anchor: { arriveBy: 42 }, status: 400 },
  ])("refuses the trip time $anchor instead of leaving now", async ({ anchor, status }) => {
    const sent = await post(newContext(), { waypoints: [COLOGNE, BONN], ...anchor });
    expect(sent.status).toBe(status);
  });

  it("rejects a malformed body with 400 and the reason", async () => {
    const sent = await post(newContext(), { waypoints: [COLOGNE] });
    expect(sent.status).toBe(400);
    expect(sent.payload).toMatchObject({ error: expect.stringContaining("2-25") });
  });

  it("rejects optimize on a windowed trip with 422 and a machine reason", async () => {
    const sent = await post(newContext(), {
      waypoints: [COLOGNE, BONN, COLOGNE],
      schedules: [null, { arriveBy: "2026-09-01T14:00" }, null],
      optimize: true,
    });
    expect(sent.status).toBe(422);
    expect(sent.payload).toMatchObject({ reason: "window-constraints-not-optimizable" });
  });

  it("returns 503 when no routing provider is registered", async () => {
    const sent = await post(newContext(), { waypoints: [COLOGNE, BONN] });
    expect(sent.status).toBe(503);
  });

  it("answers an engine outage as unavailable and does not keep it", async () => {
    let down = true;
    const provider: RoutingProvider = {
      id: "valhalla",
      supportedModes: ["driving"],
      supportsTimeAware: true,
      getRoute: vi.fn(async (waypoints): Promise<DirectionsResult> => {
        if (down) throw new Error("engine down");
        const [from, to] = waypoints as [[number, number], [number, number]];
        return {
          waypoints,
          activeRouteIndex: 0,
          routes: [
            {
              distance: 1_000,
              duration: 60,
              geometry: [from, to],
              legs: [{ distance: 1_000, duration: 60, geometry: [from, to], steps: [] }],
              steps: [],
              mode: "driving",
            },
          ],
        };
      }),
    };
    // A cache that keeps values, as the host's does.
    const ctx = createMockIntegrationContext({ cache: createFencedMemoryCache() });
    ctx.getIntegrationsByDomain = (domain) =>
      domain === "routing" ? [routingIntegration("routing-valhalla", provider)] : [];
    setup(ctx);
    const body = {
      waypoints: [COLOGNE, BONN, COLOGNE],
      schedules: [null, { departAfter: "2026-09-01T12:00" }, null],
      departAt: "2026-09-01T09:00",
    };
    const failed = await post(ctx, body);
    expect(failed.status).toBe(502);
    expect(failed.payload).toEqual({ error: "Routing unavailable" });

    // Once the engine is back, the same request is planned, not served an
    // unreachable stop kept from the outage.
    down = false;
    const planned = await post(ctx, body);
    expect(planned.status).toBe(200);
    const result = planned.payload as { schedule: { violations: { kind: string }[] } };
    expect(result.schedule.violations.map((violation) => violation.kind)).not.toContain(
      "unreachable",
    );
  });

  /** A context with one engine and a cache that keeps values, as the host's does. */
  function plannedContext(): MockContext {
    const provider: RoutingProvider = {
      id: "valhalla",
      supportedModes: ["driving", "walking"],
      supportsTimeAware: true,
      getRoute: async (waypoints, mode): Promise<DirectionsResult> => ({
        waypoints,
        activeRouteIndex: 0,
        routes: [{ distance: 1_000, duration: 60, geometry: waypoints, legs: [], steps: [], mode }],
      }),
    };
    const ctx = createMockIntegrationContext({ cache: createFencedMemoryCache() });
    ctx.getIntegrationsByDomain = (domain) =>
      domain === "routing" ? [routingIntegration("routing-valhalla", provider)] : [];
    setup(ctx);
    return ctx;
  }

  it("answers times no trip can meet with the route and the reason, and malformed ones with 422", async () => {
    const ctx = plannedContext();
    const trip = (fixedAt: string) => ({
      waypoints: [COLOGNE, BONN],
      schedules: [null, { fixedAt }],
      departAt: "2026-09-01T14:00",
    });

    const contradictory = await post(ctx, trip("2026-09-01T13:00"));
    expect(contradictory.status).toBe(200);
    expect(contradictory.payload).toMatchObject({
      routes: [{ duration: 60 }],
      schedule: { violations: [{ kind: "anchor-conflict" }, { kind: "late-arrival" }] },
    });

    const malformed = await post(ctx, trip("2026-02-30T13:00"));
    expect(malformed.status).toBe(422);
    expect(malformed.payload).toMatchObject({ violations: [{ kind: "invalid-time" }] });
  });

  it.each([
    [["plain", "conflicting", "visit"] as const],
    [["conflicting", "visit", "plain"] as const],
    [["visit", "plain", "conflicting"] as const],
  ])("answers trips whose times come to the same instants on their own: %s", async (order) => {
    const appointment = { fixedAt: "2026-09-01T13:00" };
    const schedules = {
      plain: appointment,
      conflicting: { ...appointment, departAfter: "2026-09-01T12:00" },
      visit: { ...appointment, dwellSeconds: 1_800 },
    };
    const ctx = plannedContext();
    const answers: Record<string, unknown> = {};
    for (const name of order) {
      const { status, payload } = await post(ctx, {
        waypoints: [COLOGNE, BONN],
        schedules: [null, schedules[name]],
        departAt: "2026-09-01T09:00",
        mode: "walking",
      });
      const { warnings } = payload as { warnings?: { kind: string }[] };
      answers[name] = [status, warnings?.map((warning) => warning.kind)];
    }
    expect(answers).toEqual({
      plain: [200, []],
      conflicting: [422, undefined],
      visit: [200, ["dwell-ignored-at-endpoint"]],
    });
  });

  it("returns an explicit unsupported assessment and disables HTTP caching", async () => {
    const route = {
      distance: 1_000,
      duration: 60,
      geometry: [COLOGNE, BONN],
      legs: [{ distance: 1_000, duration: 60, geometry: [COLOGNE, BONN], steps: [] }],
      steps: [],
      mode: "driving" as const,
    };
    const provider: RoutingProvider = {
      id: "valhalla",
      supportedModes: ["driving"],
      supportsTimeAware: true,
      getRoute: vi.fn(
        async (waypoints): Promise<DirectionsResult> => ({
          waypoints,
          routes: [route],
          activeRouteIndex: 0,
        }),
      ),
    };
    const ctx = createMockIntegrationContext();
    ctx.getIntegrationsByDomain = (domain) =>
      domain === "routing" ? [routingIntegration("routing-valhalla", provider)] : [];
    setup(ctx);

    const sent = await post(ctx, { waypoints: [COLOGNE, BONN] });

    expect(sent.status).toBe(200);
    expect(sent.headers["Cache-Control"]).toBe("no-store");
    expect(sent.payload).toMatchObject({
      roadConditionImpact: {
        availability: "unsupported",
        evaluatedAt: expect.any(String),
        validUntil: null,
        reasons: ["unverified_engine_application"],
      },
    });
  });
});
