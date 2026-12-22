import type { CoveragePolygon } from "@openmapx/core/coverage";
import type { ListedDataset } from "@openmapx/core/data-manager-contracts";
import { services } from "@openmapx/core/server";
import {
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { dispatchEngineRequest } from "../utils/engine-request";
import { fetchDataManagerDatasets } from "./osm-extract";
import { resolveSettingValues } from "./settings";

let readRegistry:
  | (() =>
      | {
          services: services.LoadedService[];
          appliedIds: ReadonlySet<string>;
          selectionVerified: boolean;
          engineSeed?: Array<{ serviceId: string; port: number }>;
        }
      | undefined)
  | undefined;
/** The registry installs its live reader without an import cycle. */
export function setOsmQueryRegistryReader(reader: NonNullable<typeof readRegistry>): void {
  readRegistry = reader;
}
let settings = { primaryEngine: "auto", allowPublicOverpass: false };

let refreshVersion = 0;
let readFailed = false;

export function didOsmQuerySettingsReadFail(): boolean {
  return readFailed;
}

/** A migration can commit settings even if applying them on the host fails. */
export async function withOsmQuerySettingsWrite<T>(
  keys: string[],
  save: () => Promise<T>,
  warn: (error: unknown) => void,
): Promise<T> {
  try {
    return await save();
  } finally {
    if (keys.some((key) => key.startsWith("osmQuery."))) await loadOsmQuerySettings().catch(warn);
  }
}

/** Invalidate selection immediately. Only the newest successful snapshot can restore it. */
export async function loadOsmQuerySettings(): Promise<void> {
  const version = ++refreshVersion;
  settings.allowPublicOverpass = false;
  recomputeOsmQueryEngineState();
  const values = await resolveSettingValues([
    "osmQuery.primaryEngine",
    "osmQuery.allowPublicOverpass",
  ]).catch((error: unknown) => {
    if (version === refreshVersion) readFailed = true;
    throw error;
  });
  if (version !== refreshVersion) return;
  readFailed = false;
  settings = {
    primaryEngine: values["osmQuery.primaryEngine"] as string,
    allowPublicOverpass: false,
  };
  recomputeOsmQueryEngineState();
}

export function recomputeOsmQueryEngineState(): void {
  const registry = readRegistry?.();
  const seed = registry ? registry.engineSeed : parseOsmQueryEngineSeed(process.env);
  const state = services.osmQueryEngineStateFor(
    registry?.services ?? [],
    registry?.appliedIds ?? new Set(seed?.map(({ serviceId }) => serviceId)),
    {
      ...settings,
      selectionVerified: registry?.selectionVerified ?? false,
    },
    seed,
  );
  setOsmQueryEngineState({
    ...state,
    dispatch: dispatchEngineRequest,
    coverageExpiresAt: coverageReadFailed ? 0 : basemapExpiresAt,
    extractCoverage,
    motisCoverage,
    engines: state.engines.map((engine) =>
      extractCoverage && engine.serviceId === "regol-server"
        ? { ...engine, coverage: extractCoverage }
        : engine,
    ),
  });
}

/**
 * The boundary of the extract regol-server reads: data-manager marks the
 * record of the one PBF in the OSM data directory, which regol-server's link
 * requires, as `current`. Overpass answers from the database it imported,
 * which no file identifies, so its coverage stays unknown.
 */
let extractCoverage: readonly CoveragePolygon[] | undefined;
let motisCoverage: readonly CoveragePolygon[] | undefined;
let coverageReadFailed = false;
export const COVERAGE_REFRESH_MS = 10 * 60_000;
let coverageVersion = 0;
let basemapExpiresAt = 0;

// Unlike query engines, the basemap must never authorize external requests
// from a failed or expired reading. Unsplit dateline rings are ambiguous to
// the planar polygon test, including when a hole spans the seam.
export function freshBasemapCoverage() {
  return !coverageReadFailed && Date.now() < basemapExpiresAt ? extractCoverage : undefined;
}

function crossesDateline(polygon: CoveragePolygon) {
  return [...polygon.outer, ...polygon.exclusions].some((ring) =>
    ring.some(([lon], i) => Math.abs(lon - (ring.at(i - 1)?.[0] ?? lon)) > 180),
  );
}

/**
 * The boundary of the record data-manager marks as the current extract.
 * Unknown when none is marked, or when that record has no boundary (planet,
 * a file not from Geofabrik, or one downloaded before its boundary was
 * recorded).
 */
export function osmExtractCoverage(
  datasets: readonly ListedDataset[],
  mark: "current" | "motisCurrent" = "current",
): CoveragePolygon[] | undefined {
  const current = datasets.filter((dataset) => dataset.type === "osm-pbf" && dataset[mark]);
  const boundary = current.length === 1 ? current[0]?.osmBoundary : undefined;
  return boundary ? [boundary] : undefined;
}

/**
 * Read regol-server's extract coverage again. When data-manager cannot be
 * reached the last coverage stays in place.
 */
export async function refreshOsmQueryEngineCoverage(
  log: { warn(error: unknown, message: string): void },
  read: () => Promise<readonly ListedDataset[]> = fetchDataManagerDatasets,
): Promise<void> {
  const version = ++coverageVersion;
  let datasets: readonly ListedDataset[];
  try {
    datasets = await read();
  } catch (error) {
    if (version !== coverageVersion) return;
    if (!coverageReadFailed)
      log.warn(
        error,
        "OSM extract coverage could not be read from data-manager. Keeping the last.",
      );
    coverageReadFailed = true;
    recomputeOsmQueryEngineState();
    return;
  }
  if (version !== coverageVersion) return;
  coverageReadFailed = false;
  extractCoverage = osmExtractCoverage(datasets);
  basemapExpiresAt =
    extractCoverage && !extractCoverage.some(crossesDateline)
      ? Date.now() + COVERAGE_REFRESH_MS
      : 0;
  motisCoverage = osmExtractCoverage(datasets, "motisCurrent");
  recomputeOsmQueryEngineState();
}
