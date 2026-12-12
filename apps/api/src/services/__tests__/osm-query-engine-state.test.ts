import { readFileSync } from "node:fs";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import {
  resolveIntegrationPlatformEndpoint,
  setPhotonServices,
} from "@openmapx/integration-framework";
import { afterEach, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../settings", () => ({ resolveSettingValues: read }));

import { loadOsmQuerySettings } from "../osm-query-engine-state";
import { getServiceRegistry, initServiceRegistry } from "../service-registry";

afterEach(() => {
  setOsmQueryEngineState(null);
  setPhotonServices(null);
  vi.unstubAllEnvs();
});

it("applies enabled engines synchronously over an empty seed", async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPS_AGENT_URL", "");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["regol-server"]));
  expect(resolvePlatformEndpoint("overpass")).toEqual({
    url: "http://openmapx-regol-server:8080",
    source: "service",
  });
});

it("an older read completing last cannot restore public access or reorder engines", async () => {
  vi.stubEnv("OPS_AGENT_URL", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "regol-server"]));
  const pending = Promise.withResolvers<unknown>();
  read.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
    "osmQuery.primaryEngine": "overpass",
    "osmQuery.allowPublicOverpass": false,
  });
  const older = loadOsmQuerySettings();
  await loadOsmQuerySettings();
  pending.resolve({ "osmQuery.primaryEngine": "auto", "osmQuery.allowPublicOverpass": true });
  await older;
  expect(getOsmQueryEngineState()).toMatchObject({
    engines: [{ serviceId: "overpass" }, { serviceId: "regol-server" }],
    allowPublicOverpass: false,
  });
});

it("forwards the OSM query overrides into the API container", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../../../../services/api/service.json", import.meta.url), "utf8"),
  );
  for (const key of ["OSM_QUERY_PRIMARY_ENGINE", "OSM_QUERY_ALLOW_PUBLIC_OVERPASS"])
    expect(manifest.container.environment[key]).toBe(`\${${key}:-}`);
});

it("updates the Photon integration probe on apply despite stale activation requirements", async () => {
  vi.stubEnv("OPS_AGENT_URL", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("PHOTON_URL", "https://geo.test");
  await initServiceRegistry();
  const probe = () =>
    resolveIntegrationPlatformEndpoint(
      { manifest: { id: "geocoding-photon" }, config: { primaryEngine: "tachyon" } },
      () => ({ enabled: true, url: "http://stale" }),
      "photon",
    )?.url;
  const registry = getServiceRegistry();
  registry.applyEnabledIds(new Set(["photon", "tachyon"]));
  expect(probe()).toBe("http://openmapx-tachyon:8789");
  registry.applyEnabledIds(new Set(["photon"]));
  expect(probe()).toBe("http://openmapx-photon:2322");
  registry.applyEnabledIds(new Set());
  expect(probe()).toBe("https://geo.test");
});
