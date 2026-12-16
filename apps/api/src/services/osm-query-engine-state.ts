import type { CoveragePolygon } from "@openmapx/core/coverage";
import type { DatasetMetadata } from "@openmapx/core/data-manager-contracts";
import { services } from "@openmapx/core/server";
import {
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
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

/** Close the public leg immediately. Only the newest successful snapshot can reopen it. */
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
    allowPublicOverpass: values["osmQuery.allowPublicOverpass"] === true,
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
    engines: state.engines.map((engine) =>
      extractCoverage && EXTRACT_ENGINES.has(engine.serviceId)
        ? { ...engine, coverage: extractCoverage }
        : engine,
    ),
  });
}

/** The built-in engines that answer from the OSM extract data-manager downloaded. */
const EXTRACT_ENGINES = new Set(["regol-server", "overpass"]);
let extractCoverage: readonly CoveragePolygon[] | undefined;
let coverageReadFailed = false;

/**
 * The region boundaries of the OSM extracts data-manager recorded. Unknown
 * without an extract, or when one has no boundary (planet, a file not from
 * Geofabrik, or one downloaded before its boundary was recorded).
 */
export function osmExtractCoverage(
  datasets: readonly DatasetMetadata[],
): CoveragePolygon[] | undefined {
  const boundaries = datasets
    .filter((dataset) => dataset.type === "osm-pbf")
    .map((dataset) => dataset.osmBoundary);
  if (!boundaries.length || boundaries.some((boundary) => boundary === undefined)) return undefined;
  return boundaries as CoveragePolygon[];
}

/**
 * Read the extract coverage of the built-in engines again. When data-manager
 * cannot be reached the last coverage it reported stays in place.
 */
export async function refreshOsmQueryEngineCoverage(
  log: { warn(error: unknown, message: string): void },
  read: () => Promise<readonly DatasetMetadata[]> = fetchDataManagerDatasets,
): Promise<void> {
  let datasets: readonly DatasetMetadata[];
  try {
    datasets = await read();
  } catch (error) {
    if (!coverageReadFailed)
      log.warn(
        error,
        "OSM extract coverage could not be read from data-manager. Keeping the last.",
      );
    coverageReadFailed = true;
    return;
  }
  coverageReadFailed = false;
  extractCoverage = osmExtractCoverage(datasets);
  recomputeOsmQueryEngineState();
}
