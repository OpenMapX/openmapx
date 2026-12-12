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
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "false");
  inspect.mockReset().mockRejectedValue(new Error("Agent unavailable"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  dispatch.mockClear();
});

it.each([true, false])(
  "keeps public access off across failed inspections and recovery (Overpass enabled=%s)",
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
    if (enabled) await overpassQuery(query);
    else await expect(overpassQuery(query)).rejects.toBeInstanceOf(OverpassUnavailableError);
    expect(dispatch.mock.calls.map(([url]) => url)).toEqual(enabled ? [local] : []);
  },
);

it("allows public dispatch with the switch on before and after a committed apply", async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "overpass:80");
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", "true");
  const { getServiceRegistry, initServiceRegistryAtBoot } = await import("../service-registry");
  const { overpassQuery } = await import("@openmapx/core");
  await initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  dispatch.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await overpassQuery(query);
  expect(dispatch.mock.calls.map(([url]) => url)).toEqual([local, publicUrl]);
  getServiceRegistry().applyEnabledIds(new Set(["api"]));
  await vi.advanceTimersByTimeAsync(60_000);
  await overpassQuery(query);
  expect(dispatch.mock.calls.map(([url]) => url)).toEqual([local, publicUrl, publicUrl]);
  expect(inspect).toHaveBeenCalledTimes(1);
});

it("reports a baked selection without an agent URL and does not poll a missing agent", async () => {
  vi.stubEnv("OPS_AGENT_URL", "");
  const registry = await import("../service-registry");
  await registry.initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  expect(registry.getServiceRegistryWarnings().join(" ")).toMatch(/OPS_AGENT_URL/);
  await vi.advanceTimersByTimeAsync(120_000);
  expect(inspect).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

it("retries initialization without a registry, even if the first recovery also fails", async () => {
  const { services } = await import("@openmapx/core/server");
  const registry = await import("../service-registry");
  const { getOsmQueryEngineState } = await import("@openmapx/core");
  vi.spyOn(services.ServiceRegistry.prototype, "load")
    .mockRejectedValueOnce(new Error("boot failure"))
    .mockRejectedValueOnce(new Error("recovery failure"));
  inspect.mockResolvedValue({
    execution: "sync",
    value: {
      revisionId: "current",
      serviceSelection: { enabledServiceIds: ["overpass"], osmQueryEngines: [] },
    },
  });
  await registry.initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  expect(registry.getServiceRegistryWarnings().join(" ")).toMatch(/initialization failed/i);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registry.getServiceRegistryWarnings().join(" ")).toMatch(/no registry/i);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registry.getServiceRegistry().get("overpass")?.enabled).toBe(true);
  expect(getOsmQueryEngineState().selectionVerified).toBe(true);
  expect(registry.getServiceRegistryWarnings()).toEqual([]);
});

it("retries a failed registry refresh after a transient inspection failure", async () => {
  const { services } = await import("@openmapx/core/server");
  const registry = await import("../service-registry");
  await registry.initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  expect(registry.getServiceRegistryWarnings().join(" ")).toMatch(/selection unavailable/i);
  vi.spyOn(services.ServiceRegistry.prototype, "load").mockRejectedValueOnce(
    new Error("refresh failure"),
  );
  inspect.mockResolvedValue({
    execution: "sync",
    value: {
      revisionId: "current",
      serviceSelection: { enabledServiceIds: ["overpass"], osmQueryEngines: [] },
    },
  });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registry.getServiceRegistryWarnings().join(" ")).toMatch(/refresh failed/i);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(registry.getServiceRegistry().get("overpass")?.enabled).toBe(true);
  expect(registry.getServiceRegistryWarnings()).toEqual([]);
});
