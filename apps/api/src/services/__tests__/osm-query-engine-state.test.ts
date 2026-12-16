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

import {
  loadOsmQuerySettings,
  osmExtractCoverage,
  refreshOsmQueryEngineCoverage,
} from "../osm-query-engine-state";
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
/** The inventory of the OSM data directory: these files and sizes. */
const inventory = (...files: Array<[string, number]>) => ({
  items: files.map(([filename, sizeBytes]) => ({
    artifactId: `osm:${filename}`,
    filename,
    region: null,
    sizeBytes,
    modifiedAt: "2026-12-01T00:00:00.000Z",
    sourceFingerprint: null,
    fingerprintState: "missing" as const,
  })),
  total: files.length,
  limit: 50,
  offset: 0,
  unavailable: false,
});

it("gives regol-server the boundary of the extract it reads, and Overpass none", async () => {
  vi.stubEnv("OPS_AGENT_URL", "");
  vi.stubEnv("OPENMAPX_APPLIED_SERVICES", "overpass,regol-server");
  await initServiceRegistry();
  getServiceRegistry().applyEnabledIds(new Set(["overpass", "regol-server"]));
  const log = { warn: vi.fn() };
  const coverage = () =>
    Object.fromEntries(
      getOsmQueryEngineState().engines.map((engine) => [engine.serviceId, engine.coverage]),
    );

  const osm = inventory(["europe-germany.osm.pbf", 4_900]);
  await refreshOsmQueryEngineCoverage(log, async () => ({ osm, datasets: [germany] }));
  expect(coverage()).toEqual({ "regol-server": [GERMANY], overpass: undefined });

  // An unreachable inventory or data-manager keeps the last coverage, and says so once.
  const down = async () => Promise.reject(new Error("down"));
  await refreshOsmQueryEngineCoverage(log, down);
  await refreshOsmQueryEngineCoverage(log, down);
  expect(log.warn).toHaveBeenCalledTimes(1);
  expect(coverage()).toEqual({ "regol-server": [GERMANY], overpass: undefined });

  await refreshOsmQueryEngineCoverage(log, async () => ({ osm: inventory(), datasets: [germany] }));
  expect(coverage()).toEqual({ "regol-server": undefined, overpass: undefined });
});

it("takes the boundary of the extract on disk, not of an earlier one data-manager still records", () => {
  // Germany was downloaded earlier and France replaced it: a Munich query must not count as covered.
  const linkedFrance = inventory(["europe-france.osm.pbf", 4_400]);
  expect(osmExtractCoverage(linkedFrance, [germany, france])).toEqual([FRANCE]);
  expect(osmExtractCoverage(linkedFrance, [germany])).toBeUndefined();
});

it("knows no extract coverage unless exactly one file and one record with a boundary match", () => {
  const both = inventory(["europe-france.osm.pbf", 4_400], ["europe-germany.osm.pbf", 4_900]);
  expect(osmExtractCoverage(both, [germany, france])).toBeUndefined();
  expect(osmExtractCoverage(inventory(), [germany])).toBeUndefined();
  expect(
    osmExtractCoverage({ ...inventory(["europe-germany.osm.pbf", 4_900]), unavailable: true }, [
      germany,
    ]),
  ).toBeUndefined();
  expect(
    osmExtractCoverage(inventory(["europe-germany.osm.pbf", 5_000]), [germany]),
  ).toBeUndefined();
  expect(
    osmExtractCoverage(inventory(["europe-germany.osm.pbf", 4_900]), [
      extract("europe/germany", 4_900),
    ]),
  ).toBeUndefined();
});
