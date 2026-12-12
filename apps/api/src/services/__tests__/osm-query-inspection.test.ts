import { afterEach, beforeEach, expect, it, vi } from "vitest";

const inspect = vi.hoisted(() => vi.fn());
vi.mock("../ops-client", () => ({ createApiOpsClient: () => ({ execute: inspect }) }));
vi.mock("../community-service-inventory", () => ({
  readCommunityServices: async () => ({ services: [], problems: [] }),
}));
vi.mock("../settings", () => ({
  resolveSettingValues: async () => ({
    "osmQuery.primaryEngine": "auto",
    "osmQuery.allowPublicOverpass": process.env.OSM_QUERY_ALLOW_PUBLIC_OVERPASS === "true",
  }),
}));

const committed = (enabledServiceIds: string[]) => ({
  execution: "sync",
  value: { revisionId: "current", serviceSelection: { enabledServiceIds, osmQueryEngines: [] } },
});
const log = { info: vi.fn(), warn: vi.fn() };
const retry = () => vi.advanceTimersToNextTimerAsync();

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPS_AGENT_URL", "http://openmapx-ops-agent:4300");
  vi.stubEnv("OVERPASS_URL", "https://overpass-api.de");
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "false");
  inspect.mockReset().mockRejectedValue(new Error("Agent unavailable"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([true, false])("keeps public access off through recovery (enabled %s)", async (enabled) => {
  const registry = await import("../service-registry");
  const { getOsmQueryEngineState, overpassQuery, OverpassUnavailableError } = await import(
    "@openmapx/core"
  );
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return Response.json({ elements: [] });
  });
  const query = () => overpassQuery("[out:json];node(1);out;");
  await registry.initServiceRegistryAtBoot(log);
  await expect(query()).rejects.toBeInstanceOf(OverpassUnavailableError);
  await retry();
  expect(getOsmQueryEngineState().selectionVerified).toBe(false);
  await expect(query()).rejects.toBeInstanceOf(OverpassUnavailableError);
  inspect.mockResolvedValue(committed(enabled ? ["api", "overpass"] : ["api"]));
  await retry();
  expect(getOsmQueryEngineState().selectionVerified).toBe(true);
  if (enabled) await query();
  else await expect(query()).rejects.toBeInstanceOf(OverpassUnavailableError);
  expect(urls).toEqual(enabled ? ["http://openmapx-overpass:80/api/interpreter"] : []);
});

it("keeps a newer apply when inspection finishes late", async () => {
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "true");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
  const registry = await import("../service-registry");
  const { resolvePlatformEndpoint } = await import("@openmapx/core");
  await registry.initServiceRegistryAtBoot(log);
  expect(resolvePlatformEndpoint("overpass")?.source).toBe("service");
  inspect.mockImplementationOnce(async () => {
    registry.getServiceRegistry().applyEnabledIds(new Set(["api"]));
    return committed(["overpass"]);
  });
  await retry();
  expect(resolvePlatformEndpoint("overpass")?.url).toBe("https://overpass-api.de");
});

it.each([true, false])("recovers a failed load with a missing registry %s", async (missing) => {
  const { services } = await import("@openmapx/core/server");
  const registry = await import("../service-registry");
  const load = vi.spyOn(services.ServiceRegistry.prototype, "load");
  if (missing) load.mockRejectedValueOnce(new Error("boot failure"));
  await registry.initServiceRegistryAtBoot(log);
  load.mockRejectedValueOnce(new Error("retry failure"));
  inspect.mockResolvedValue(committed(["overpass"]));
  await retry();
  expect(registry.getServiceRegistryWarnings()).not.toEqual([]);
  await retry();
  expect(registry.getServiceRegistry().get("overpass")?.enabled).toBe(true);
  expect(registry.getServiceRegistryWarnings()).toEqual([]);
});
