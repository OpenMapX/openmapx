import { afterEach, beforeEach, expect, it, vi } from "vitest";

const inspect = vi.hoisted(() => vi.fn());
vi.mock("../ops-client", () => ({ createApiOpsClient: () => ({ execute: inspect }) }));
vi.mock("../community-service-inventory", () => ({
  readCommunityServices: async () => ({ services: [], problems: [] }),
}));
vi.mock("../settings", () => ({
  resolveSettingValues: async () => ({
    "osmQuery.primaryEngine": "auto",
    "osmQuery.publicFallback": process.env.OSM_QUERY_PUBLIC_FALLBACK === "true",
  }),
}));

const query = "[out:json];node(1);out;";
const local = "http://openmapx-overpass:80/api/interpreter";
const publicUrl = "https://overpass-api.de/api/interpreter";
const dispatch = vi.fn(async (_url: string) => Response.json({ elements: [] }));

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubGlobal("fetch", dispatch);
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPS_AGENT_URL", "http://openmapx-ops-agent:4300");
  vi.stubEnv("OVERPASS_URL", "https://overpass-api.de");
  vi.stubEnv("OSM_QUERY_PUBLIC_FALLBACK", "false");
  inspect.mockReset().mockRejectedValue(new Error("Agent unavailable"));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  dispatch.mockClear();
});

it.each([true, false])(
  "blocks an empty seed through failed inspections until the agent confirms Overpass enabled=%s",
  async (enabled) => {
    const { initServiceRegistryAtBoot } = await import("../service-registry");
    const { overpassQuery, OverpassUnavailableError, resolvePlatformEndpoint } = await import(
      "@openmapx/core"
    );
    await initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
    await expect(overpassQuery(query)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(resolvePlatformEndpoint("overpass")).toBeNull();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inspect).toHaveBeenCalledTimes(2);
    await expect(overpassQuery(query)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(dispatch).not.toHaveBeenCalled();

    inspect.mockResolvedValue({
      execution: "sync",
      value: {
        revisionId: "committed",
        serviceSelection: {
          enabledServiceIds: enabled ? ["api", "overpass"] : ["api"],
          osmQueryEngines: enabled ? [{ serviceId: "overpass", port: 80 }] : [],
        },
      },
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(inspect).toHaveBeenCalledTimes(3);
    await overpassQuery(query);
    expect(dispatch.mock.calls).toEqual([[enabled ? local : publicUrl, expect.anything()]]);
  },
);

it("allows only seeded local queries despite opt-in until a committed apply verifies the selection", async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
  vi.stubEnv("OSM_QUERY_PUBLIC_FALLBACK", "true");
  const { getServiceRegistry, initServiceRegistryAtBoot } = await import("../service-registry");
  const { overpassQuery, OverpassUnavailableError } = await import("@openmapx/core");
  await initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  dispatch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await expect(overpassQuery(query)).rejects.toBeInstanceOf(OverpassUnavailableError);
  expect(dispatch.mock.calls.map(([url]) => url)).toEqual([local]);
  getServiceRegistry().applyEnabledIds(new Set(["api"]));
  await vi.advanceTimersByTimeAsync(60_000);
  await overpassQuery(query);
  expect(dispatch.mock.calls.map(([url]) => url)).toEqual([local, publicUrl]);
  expect(inspect).toHaveBeenCalledTimes(1);
});
