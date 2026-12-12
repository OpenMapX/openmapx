import { readFileSync } from "node:fs";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
  primary: "overpass",
  allowPublicOverpass: false,
  wait: Promise.resolve(),
}));
const read = vi.hoisted(() =>
  vi.fn(async () => {
    const snapshot = {
      "osmQuery.primaryEngine": settings.primary,
      "osmQuery.allowPublicOverpass": settings.allowPublicOverpass,
    };
    await settings.wait;
    return snapshot;
  }),
);
vi.mock("../settings", () => ({
  resolveSettingValues: read,
}));

import { loadOsmQuerySettings, recomputeOsmQueryEngineState } from "../osm-query-engine-state";
import { getServiceRegistry, initServiceRegistry } from "../service-registry";

afterEach(() => {
  setOsmQueryEngineState(null);
  vi.unstubAllEnvs();
});
it("in-place apply of regol-server over an empty seed puts it first synchronously", async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  await loadOsmQuerySettings();
  await initServiceRegistry();
  const registry = getServiceRegistry();
  expect(registry.applyEnabledIds(new Set(["regol-server"])) as unknown).toBeUndefined();
  expect(resolvePlatformEndpoint("overpass")).toEqual({
    url: "http://openmapx-regol-server:8080",
    source: "service",
  });
});
it("settings cache changes engine order and public fallback without a restart", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "regol-server:8080");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "regol-server"]));
  // Auto would put regol-server first.
  settings.primary = "overpass";
  await loadOsmQuerySettings();
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState().engines.map((e) => e.serviceId)).toEqual([
    "overpass",
    "regol-server",
  ]);
  settings.primary = "auto";
  settings.allowPublicOverpass = true;
  await loadOsmQuerySettings();
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState()).toMatchObject({
    engines: [{ serviceId: "regol-server" }, { serviceId: "overpass" }],
    allowPublicOverpass: true,
  });
});

// biome-ignore-start lint/suspicious/noTemplateCurlyInString: Compose references
it("forwards environment-settable OSM query settings into the API container", () => {
  const manifest = JSON.parse(
    readFileSync(new URL("../../../../../services/api/service.json", import.meta.url), "utf8"),
  );
  expect(manifest.container.environment.OSM_QUERY_PRIMARY_ENGINE).toBe(
    "${OSM_QUERY_PRIMARY_ENGINE:-}",
  );
  expect(manifest.container.environment.OSM_QUERY_ALLOW_PUBLIC_OVERPASS).toBe(
    "${OSM_QUERY_ALLOW_PUBLIC_OVERPASS:-}",
  );
});

// biome-ignore-end lint/suspicious/noTemplateCurlyInString: Compose references

it("an older read completing last cannot restore an opt-in or reorder the engines", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "regol-server:8080");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "regol-server"]));
  settings.allowPublicOverpass = true;
  settings.primary = "auto";
  let release!: () => void;
  settings.wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  read.mockClear();
  const older = loadOsmQuerySettings();
  settings.wait = Promise.resolve();
  settings.allowPublicOverpass = false;
  settings.primary = "overpass";
  await loadOsmQuerySettings();
  release();
  await older;
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState()).toMatchObject({
    engines: [{ serviceId: "overpass" }, { serviceId: "regol-server" }],
    allowPublicOverpass: false,
  });
  expect(read).toHaveBeenCalledTimes(2);
});
