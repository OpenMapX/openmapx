import { readFileSync } from "node:fs";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { afterEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({ primary: "overpass", publicFallback: false }));
vi.mock("../settings", () => ({
  resolveSetting: vi.fn(async (key: string) =>
    key.endsWith("primaryEngine") ? settings.primary : settings.publicFallback,
  ),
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
  // D5 owns the built-in manifest; model its loaded registry entry here.
  const registry = getServiceRegistry();
  const list = registry.list.bind(registry);
  vi.spyOn(registry, "list").mockImplementation(() => [
    ...list(),
    {
      manifest: {
        id: "regol-server",
        name: "regol",
        version: "1",
        quality: "built-in",
        provides: ["osm-query"],
        container: { image: "test", tag: "1", expose: [8080] },
      },
      directory: "/test",
      isBuiltIn: true,
      enabled: false,
    },
  ]);
  expect(registry.applyEnabledIds(new Set(["regol-server"])) as unknown).toBeUndefined();
  expect(resolvePlatformEndpoint("overpass")).toEqual({
    url: "http://openmapx-regol-server:8080",
    source: "service",
  });
  expect(recomputeOsmQueryEngineState() as unknown).toBeUndefined();
  vi.restoreAllMocks();
});
it("loads cached settings before the first registry apply at boot", () => {
  const app = readFileSync(new URL("../../app.ts", import.meta.url), "utf8");
  expect(app.indexOf("await loadOsmQuerySettings()")).toBeGreaterThan(0);
  expect(app.indexOf("await loadOsmQuerySettings()")).toBeLessThan(
    app.indexOf("await initServiceRegistry()"),
  );
});
it("settings cache changes engine order and public fallback without a restart", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,custom");
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "custom:8080");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "custom"]));
  settings.primary = "overpass";
  await loadOsmQuerySettings();
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState().engines.map((e) => e.serviceId)).toEqual(["overpass", "custom"]);
  settings.primary = "custom";
  settings.publicFallback = true;
  await loadOsmQuerySettings();
  recomputeOsmQueryEngineState();
  expect(getOsmQueryEngineState()).toMatchObject({
    engines: [{ serviceId: "custom" }, { serviceId: "overpass" }],
    publicFallback: true,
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
  expect(manifest.container.environment.OSM_QUERY_PUBLIC_FALLBACK).toBe(
    "${OSM_QUERY_PUBLIC_FALLBACK:-}",
  );
});

// biome-ignore-end lint/suspicious/noTemplateCurlyInString: Compose references
