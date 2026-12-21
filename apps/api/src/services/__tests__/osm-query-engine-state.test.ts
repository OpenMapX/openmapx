import { readFileSync } from "node:fs";
import {
  getOsmQueryEngineState,
  resolvePlatformEndpoint,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import {
  defaultGeocodingOrder,
  resolveIntegrationPlatformEndpoint,
  setNominatimServices,
  setPhotonServices,
} from "@openmapx/integration-framework";
import { afterEach, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("../settings", () => ({ resolveSettingValues: read }));

import {
  loadOsmQuerySettings,
  osmExtractCoverage,
  refreshOsmQueryEngineCoverage,
} from "../osm-query-engine-state";
import { getServiceRegistry, initServiceRegistry } from "../service-registry";

afterEach(() => {
  setOsmQueryEngineState(null);
  setNominatimServices(null);
  setPhotonServices(null);
  vi.unstubAllEnvs();
});

it("applies enabled engines synchronously over an empty seed", async () => {
  vi.stubEnv("OPENMAPX_OSM_QUERY_ENGINES", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["regol-server"]));
  expect(resolvePlatformEndpoint("overpass")).toEqual({
    url: "http://openmapx-regol-server:8080",
    source: "service",
  });
});

it("an older read completing last cannot restore public access or reorder engines", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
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
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api");
  vi.stubEnv("PHOTON_URL", "https://geo.test");
  await initServiceRegistry();
  const probe = () =>
    resolveIntegrationPlatformEndpoint(
      { manifest: { id: "geocoding-photon" }, config: {} },
      () => ({ enabled: true, url: "http://stale" }),
      "photon",
    )?.url;
  const registry = getServiceRegistry();
  registry.applyEnabledIds(new Set(["tachyon"]));
  expect(defaultGeocodingOrder()).toEqual(["geocoding-photon"]);
  registry.applyEnabledIds(new Set(["photon", "tachyon"]));
  expect(probe()).toBe("http://openmapx-tachyon:8789");
  registry.applyEnabledIds(new Set(["photon"]));
  expect(defaultGeocodingOrder()).toEqual(["geocoding-photon"]);
  expect(probe()).toBe("http://openmapx-photon:2322");
  registry.applyEnabledIds(new Set());
  expect(defaultGeocodingOrder()).toEqual([]);
  expect(probe()).toBeUndefined();
});

type Boundary = { outer: [number, number][][]; exclusions: [number, number][][] };
const square = (west: number, south: number, east: number, north: number): Boundary => ({
  outer: [
    [
      [west, south],
      [east, south],
      [east, north],
      [west, north],
      [west, south],
    ],
  ],
  exclusions: [],
});
const GERMANY = square(6, 47.5, 15, 55);
const FRANCE = square(-5, 42.3, 8.2, 51.1);
const extract = (region: string, sizeBytes: number, osmBoundary?: Boundary) => ({
  type: "osm-pbf" as const,
  id: region,
  region,
  sizeBytes,
  downloadedAt: "2026-12-01T00:00:00.000Z",
  path: `/data/osm/${region.replace("/", "-")}.osm.pbf`,
  ...(osmBoundary ? { osmBoundary } : {}),
});
const germany = extract("europe/germany", 4_900, GERMANY);
const france = extract("europe/france", 4_400, FRANCE);
const current = <T extends object>(dataset: T) => ({ ...dataset, current: true });

it("gives regol-server the boundary of the extract data-manager marks current, and Overpass none", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", undefined);
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "regol-server"]));
  const log = { warn: vi.fn() };
  const coverage = () =>
    Object.fromEntries(
      getOsmQueryEngineState().engines.map((engine) => [engine.serviceId, engine.coverage]),
    );

  await refreshOsmQueryEngineCoverage(log, async () => [current(germany)]);
  expect(coverage()).toEqual({ "regol-server": [GERMANY], overpass: undefined });

  // An unreachable data-manager keeps the last coverage, and says so once.
  const down = async () => Promise.reject(new Error("down"));
  await refreshOsmQueryEngineCoverage(log, down);
  await refreshOsmQueryEngineCoverage(log, down);
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(coverage()).toEqual({ "regol-server": [GERMANY], overpass: undefined });

  await refreshOsmQueryEngineCoverage(log, async () => [germany]);
  expect(coverage()).toEqual({ "regol-server": undefined, overpass: undefined });
});

it("takes the boundary of the current extract, not of an earlier one data-manager still records", () => {
  // Germany was downloaded earlier and France replaced it: a Munich query must not count as covered.
  expect(osmExtractCoverage([germany, current(france)])).toEqual([FRANCE]);
});

it("knows no extract coverage unless one record with a boundary is marked current", () => {
  expect(osmExtractCoverage([germany, france])).toBeUndefined();
  expect(osmExtractCoverage([])).toBeUndefined();
  expect(osmExtractCoverage([current(extract("europe/germany", 4_900))])).toBeUndefined();
  expect(osmExtractCoverage([current(germany), current(france)])).toBeUndefined();
});

it("tracks the managed road and active transit extracts separately without regol-server", async () => {
  const log = { warn: vi.fn() };
  await refreshOsmQueryEngineCoverage(log, async () => [
    current(germany),
    { ...france, motisCurrent: true },
  ]);
  expect(getOsmQueryEngineState()).toMatchObject({
    extractCoverage: [GERMANY],
    motisCoverage: [FRANCE],
  });
  await refreshOsmQueryEngineCoverage(log, async () => [current(germany)]);
  expect(getOsmQueryEngineState().motisCoverage).toBeUndefined();
  await refreshOsmQueryEngineCoverage(log, async () => []);
});

it("blocks the Nominatim slot until selection is verified, then follows live apply", async () => {
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "api,nominatim");
  const probe = () =>
    resolveIntegrationPlatformEndpoint(
      {
        manifest: { id: "geocoding-nominatim", endpointConfigKeys: { nominatim: "endpoint" } },
        config: { endpoint: "https://operator.test", controlledEndpoint: "https://operator.test" },
      },
      () => ({ enabled: true, url: "http://stale" }),
      "nominatim",
    );
  await initServiceRegistry();
  expect(probe()).toBeNull();
  const registry = getServiceRegistry();
  const get = registry.get.bind(registry);
  const missing = vi
    .spyOn(registry, "get")
    .mockImplementation((id) => (id === "geors" ? undefined : get(id)));
  registry.applyEnabledIds(new Set(["geors", "nominatim"]));
  expect(probe()).toBeNull();
  missing.mockRestore();
  registry.applyEnabledIds(new Set(["geors", "nominatim"]));
  expect(probe()).toEqual({ url: "http://openmapx-geors:2322", source: "service" });
  registry.applyEnabledIds(new Set(["nominatim"]));
  expect(probe()?.url).toBe("http://openmapx-nominatim:8080");
  registry.applyEnabledIds(new Set());
  expect(probe()?.url).toBe("https://operator.test");
});
