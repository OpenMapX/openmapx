import {
  getOsmQueryEngineState,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@openmapx/core/server", async (original) => {
  const core = await original<typeof import("@openmapx/core/server")>();
  return {
    ...core,
    services: {
      ...core.services,
      readServiceSelectionView() {
        throw new Error("Service selection unavailable");
      },
    },
  };
});

const read = vi.hoisted(() => vi.fn());
vi.mock("../settings", () => ({ resolveSettingValues: read }));

import {
  getServiceRegistry,
  getServiceRegistryWarnings,
  initServiceRegistryAtBoot,
} from "../service-registry";

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.unstubAllEnvs();
});

it.each([
  ["unreadable settings", false, ["regol-server", "overpass"]],
  ["saved primary", true, ["overpass", "regol-server"]],
] as const)("boots with %s", async (_, readable, expected) => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "regol-server:8080");
  if (readable) {
    read.mockResolvedValueOnce({
      "osmQuery.primaryEngine": "overpass",
      "osmQuery.allowPublicOverpass": true,
    });
  } else read.mockRejectedValueOnce(new Error("invalid stored value"));

  await initServiceRegistryAtBoot({ info: vi.fn(), warn: vi.fn() });
  expect(getServiceRegistry().get("overpass")?.enabled).toBe(true);
  const state = getOsmQueryEngineState();
  expect(state.engines.map((engine) => engine.serviceId)).toEqual(expected);
  expect(state.allowPublicOverpass).toBe(readable);
  expect(state.selectionVerified).toBe(false);
  expect(getServiceRegistryWarnings().join(" ")).toContain(
    "Committed service selection unavailable",
  );
});
