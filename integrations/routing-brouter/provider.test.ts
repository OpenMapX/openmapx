import type { IntegrationContext } from "@openmapx/integration-framework";
import { describe, expect, it, vi } from "vitest";
import fixture from "./__fixtures__/aachen.json";
import { setup } from "./index";
import { createBrouterProvider } from "./provider";

const points: [number, number][] = [
  [6.08, 50.775],
  [6.09, 50.777],
  [6.1, 50.78],
];
const ok = (body: unknown) => ({
  status: 200,
  headers: { "content-type": "application/vnd.geo+json" },
  body: JSON.stringify(body),
});
const refused = (status: number, reason: string) => ({
  status,
  headers: { "content-type": "text/plain" },
  body: `${reason}\n`,
});
function context() {
  return {
    config: {},
    getRequiredService: vi.fn(() => null),
    registerHealthCheck: vi.fn(),
    registerRoutingProvider: vi.fn(),
    http: { getText: vi.fn().mockResolvedValue(ok(fixture)) },
  } as unknown as IntegrationContext;
}
describe("optional BRouter provider", () => {
  it("refuses redirects on the readiness probe", async () => {
    const ctx = context();
    Object.assign(ctx.config, {
      endpoint: "https://router.example",
      controlledEndpoint: "https://router.example",
    });
    setup(ctx);
    const check = vi.mocked(ctx.registerHealthCheck).mock.calls[0]?.[0];
    expect(await check?.()).toEqual({ status: "up" });
    expect(ctx.http.getText).toHaveBeenCalledWith(
      "https://router.example/brouter",
      expect.objectContaining({ redirect: "error" }),
    );
  });
  it("registers only when an operator endpoint or service is configured", () => {
    const ctx = context();
    setup(ctx);
    expect(ctx.registerRoutingProvider).not.toHaveBeenCalled();
    Object.assign(ctx.config, {
      endpoint: "http://brouter:17777",
      controlledEndpoint: "http://brouter:17777",
    });
    setup(ctx);
    expect(ctx.registerRoutingProvider).toHaveBeenCalledOnce();
  });
  it("serves only cycling and leaves timed/optimized routing to capable engines", async () => {
    const p = createBrouterProvider(context(), "http://brouter:17777");
    expect(p.supportedModes).toEqual(["cycling"]);
    expect(p.priority).toBeLessThan(10);
    expect(p.supportsTimeAware).not.toBe(true);
    expect(p.optimizeRoute).toBeUndefined();
    await expect(p.getRoute(points, "walking")).rejects.toThrow();
    await expect(p.getRoute(points, "cycling", { departAt: "2026-10-17T09:00" })).rejects.toThrow();
  });
  it.each([
    ["trekking", "trekking"],
    ["road", "fastbike"],
    ["gravel", "gravel"],
    ["mountain", "mtb"],
  ] as const)("maps %s to %s", async (bikeProfile, profile) => {
    const ctx = context();
    await createBrouterProvider(ctx, "http://brouter:17777/").getRoute(points, "cycling", {
      bikeProfile,
      alternatives: false,
    });
    expect(ctx.http.getText).toHaveBeenCalledWith(
      "http://brouter:17777/brouter",
      expect.objectContaining({
        params: expect.objectContaining({ profile, timode: 2 }),
        timeoutMs: 35000,
      }),
    );
  });
  it("honors quiet roads, hills, ferry avoidance and closure geometry", async () => {
    const ctx = context();
    await createBrouterProvider(ctx, "http://brouter:17777").getRoute(points, "cycling", {
      bikeProfile: "road",
      bikeHillPreference: "strongly-avoid",
      bikePreferQuietRoads: true,
      avoidFerries: true,
      excludeLocations: [[6.2, 50.8]],
      excludePolygons: [
        [
          [6, 50],
          [6.1, 50],
          [6, 50.1],
          [6, 50],
        ],
      ],
      alternatives: false,
    });
    expect(ctx.http.getText).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        params: expect.objectContaining({
          profile: "fastbike-verylowtraffic",
          "profile:allow_ferries": 0,
          "profile:uphillcost": 160,
          nogos: "6.2,50.8,30,-1",
          polygons: "6,50,6.1,50,6,50.1,6,50,-1",
        }),
      }),
    );
  });
  it("fails unsupported ferry avoidance so the orchestrator can use Valhalla", async () => {
    await expect(
      createBrouterProvider(context(), "http://brouter:17777").getRoute(points, "cycling", {
        bikeProfile: "gravel",
        avoidFerries: true,
      }),
    ).rejects.toThrow(/ferr/);
  });
  it("keeps the main route when an alternative fails", async () => {
    const ctx = context();
    vi.mocked(ctx.http.getText)
      .mockResolvedValueOnce(ok(fixture))
      .mockRejectedValueOnce(new Error("timeout"));
    const result = await createBrouterProvider(ctx, "http://brouter:17777").getRoute(
      points,
      "cycling",
    );
    expect(result.routes).toHaveLength(1);
    expect(ctx.http.getText).toHaveBeenCalledTimes(2);
  });
  it("propagates a primary timeout and an unreadable answer", async () => {
    const ctx = context();
    vi.mocked(ctx.http.getText).mockRejectedValueOnce(new Error("timeout"));
    const p = createBrouterProvider(ctx, "http://brouter:17777");
    await expect(p.getRoute(points, "cycling")).rejects.toThrow("timeout");
    vi.mocked(ctx.http.getText).mockResolvedValue(ok({ features: [] }));
    await expect(p.getRoute(points, "cycling")).rejects.toThrow(/route/);
  });
  it.each([
    "target island detected for section 0",
    "start island detected for section 2",
    "from-position not mapped in existing datafile",
    "via1-position not mapped in existing datafile",
    "no track found",
    "no track found at pass=1",
  ])("answers no routes when BRouter says %j", async (reason) => {
    const ctx = context();
    vi.mocked(ctx.http.getText).mockResolvedValue(refused(400, reason));
    const result = await createBrouterProvider(ctx, "http://brouter:17777").getRoute(
      points,
      "cycling",
    );
    expect(result).toEqual({ waypoints: points, routes: [], activeRouteIndex: 0 });
    expect(ctx.http.getText).toHaveBeenCalledOnce();
  });
  it.each([
    [400, "datafile E5_N45.rd5 not found"],
    [400, "operation killed by thread-priority-watchdog after 31 seconds"],
    [500, "no track found"],
    [503, "Service Unavailable"],
  ])("fails for a %i answer saying %j", async (status, reason) => {
    const ctx = context();
    vi.mocked(ctx.http.getText).mockResolvedValue(refused(status, reason));
    await expect(
      createBrouterProvider(ctx, "http://brouter:17777").getRoute(points, "cycling"),
    ).rejects.toThrow(`BRouter error ${status}`);
  });
});

it("falls through for unsupported strong gravel hill avoidance before any HTTP request", async () => {
  const ctx = context();
  await expect(
    createBrouterProvider(ctx, "http://brouter:17777").getRoute(points, "cycling", {
      bikeProfile: "gravel",
      bikeHillPreference: "strongly-avoid",
    }),
  ).rejects.toThrow(/hill/);
  expect(ctx.http.getText).not.toHaveBeenCalled();
});

it.each([{ bikePreferSmoothSurfaces: true }, { bikeSpeedKmh: 19.5 }])(
  "defers unsupported explicit preferences %j before acquisition",
  async (options) => {
    const ctx = context();
    await expect(
      createBrouterProvider(ctx, "http://brouter:17777").getRoute(points, "cycling", options),
    ).rejects.toThrow(/preference/);
    expect(ctx.http.getText).not.toHaveBeenCalled();
  },
);
