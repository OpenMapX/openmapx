import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../utils/engine-request", () => ({
  dispatchEngineRequest: (url: string, init: RequestInit) => fetch(url, init),
}));
const inspect = vi.hoisted(() => vi.fn());
vi.mock("@openmapx/core/server", async (original) => {
  const core = await original<typeof import("@openmapx/core/server")>();
  return { ...core, services: { ...core.services, readServiceSelectionView: inspect } };
});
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
  applied: { revisionId: "current", enabledServiceIds, osmQueryEngines: [] },
});
const log = { info: vi.fn(), warn: vi.fn() };
const retry = () => vi.advanceTimersToNextTimerAsync();

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api,data-manager");
  vi.stubEnv("OVERPASS_URL", "https://overpass-api.de");
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "false");
  inspect.mockReset().mockImplementation(() => {
    throw new Error("Selection unavailable");
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it.each([true, false])(
  "waits for a verified selection before asking the entered server (enabled %s)",
  async (enabled) => {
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
    inspect.mockReturnValue(committed(enabled ? ["api", "overpass"] : ["api"]));
    await retry();
    expect(getOsmQueryEngineState().selectionVerified).toBe(true);
    await query();
    expect(urls).toEqual([
      enabled
        ? "http://openmapx-overpass:80/api/interpreter"
        : "https://overpass-api.de/api/interpreter",
    ]);
  },
);

it.each([true, false])("recovers a failed load with a missing registry %s", async (missing) => {
  const { services } = await import("@openmapx/core/server");
  const registry = await import("../service-registry");
  const load = vi.spyOn(services.ServiceRegistry.prototype, "load");
  if (missing) load.mockRejectedValueOnce(new Error("boot failure"));
  await registry.initServiceRegistryAtBoot(log);
  load.mockRejectedValueOnce(new Error("retry failure"));
  inspect.mockReturnValue(committed(["overpass"]));
  await retry();
  expect(registry.getServiceRegistryWarnings()).not.toEqual([]);
  await retry();
  expect(registry.getServiceRegistry().get("overpass")?.enabled).toBe(true);
  expect(registry.getServiceRegistryWarnings()).toEqual([]);
});
