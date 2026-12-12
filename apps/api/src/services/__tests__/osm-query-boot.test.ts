import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ read: async (_key: string): Promise<unknown> => "auto" }));
vi.mock("../settings", () => ({
  resolveSettingValues: async (keys: string[]) =>
    Object.fromEntries(await Promise.all(keys.map(async (key) => [key, await settings.read(key)]))),
}));

import { getServiceRegistry, initServiceRegistryAtBoot } from "../service-registry";

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.unstubAllEnvs();
});

function logger() {
  return { info: vi.fn(), warn: vi.fn() };
}

// Distinguishable orders: auto puts regol-server first, primary overpass puts overpass first.
function stubEngines() {
  vi.stubEnv("OPS_AGENT_URL", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "regol-server:8080");
}

it("starts closed before import-time HTTP clients run and opens only after a successful read", async () => {
  stubEngines();
  vi.stubEnv("OSM_QUERY_ALLOW_PUBLIC_OVERPASS", undefined);
  await import("../../server-http");
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(false);
  settings.read = async (key) => (key === "osmQuery.primaryEngine" ? "auto" : true);
  await initServiceRegistryAtBoot(logger());
  expect(getOsmQueryEngineState().allowPublicOverpass).toBe(true);
});

it("an unreadable OSM query setting at boot blocks public dispatch and still starts the registry", async () => {
  stubEngines();
  settings.read = async (key) => {
    if (key === "osmQuery.primaryEngine") throw new Error("invalid stored value");
    return true;
  };
  const log = logger();
  await initServiceRegistryAtBoot(log);
  expect(log.warn).toHaveBeenCalledWith(
    expect.any(Error),
    expect.stringContaining("Public Overpass is disabled"),
  );
  expect(log.info).toHaveBeenCalledWith("Service registry initialized");
  expect(getServiceRegistry().get("overpass")?.enabled).toBe(true);
  expect(getOsmQueryEngineState()).toEqual({
    selectionVerified: false,
    engines: [
      { serviceId: "regol-server", url: "http://openmapx-regol-server:8080" },
      { serviceId: "overpass", url: "http://openmapx-overpass:80" },
    ],
    allowPublicOverpass: false,
  });
});

it("boot reads the settings before the registry's first apply", async () => {
  stubEngines();
  settings.read = async (key) => (key === "osmQuery.primaryEngine" ? "overpass" : true);
  const log = logger();
  await initServiceRegistryAtBoot(log);
  expect(log.warn).toHaveBeenCalledWith({}, expect.stringContaining("OPS_AGENT_URL"));
  expect(getOsmQueryEngineState()).toEqual({
    selectionVerified: false,
    engines: [
      { serviceId: "overpass", url: "http://openmapx-overpass:80" },
      { serviceId: "regol-server", url: "http://openmapx-regol-server:8080" },
    ],
    allowPublicOverpass: true,
  });
});
