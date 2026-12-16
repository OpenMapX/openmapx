import type { CoveragePolygon } from "@openmapx/core/coverage";
import type { DatasetMetadata } from "@openmapx/core/data-manager-contracts";
import type { OpsResultFor } from "@openmapx/core/ops";
import { services } from "@openmapx/core/server";
import {
  parseOsmQueryEngineSeed,
  setOsmQueryEngineState,
} from "@openmapx/core/utils/platform-endpoints";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";
import { currentOsmDataset, fetchDataManagerDatasets } from "./osm-extract";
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
      extractCoverage && engine.serviceId === "regol-server"
        ? { ...engine, coverage: extractCoverage }
        : engine,
    ),
  });
}

/**
 * The boundary of the extract regol-server reads: the one PBF in the OSM data
 * directory, which its link requires, tied to data-manager's record of it by
 * name and size as the admin data view does. Overpass answers from the
 * database it imported, which no file identifies, so its coverage stays
 * unknown.
 */
let extractCoverage: readonly CoveragePolygon[] | undefined;
let coverageReadFailed = false;

type OsmInventory = OpsResultFor<"data.inspect">["osm"];

/**
 * The boundary of the inventory's one extract, from data-manager's record of
 * that file. Unknown without exactly one such file and record, or when the
 * record has no boundary (planet, a file not from Geofabrik, or one
 * downloaded before its boundary was recorded).
 */
export function osmExtractCoverage(
  osm: OsmInventory,
  datasets: readonly DatasetMetadata[],
): CoveragePolygon[] | undefined {
  const boundary = currentOsmDataset(osm, datasets)?.osmBoundary;
  return boundary ? [boundary] : undefined;
}

async function readCurrentExtract(): Promise<{
  osm: OsmInventory;
  datasets: readonly DatasetMetadata[];
}> {
  const [inventory, datasets] = await Promise.all([
    executeAndWait(
      createApiOpsClient(),
      { kind: "data.inspect" },
      createDurableOpsKey("osm-coverage.data.inspect", "{}"),
      { signal: AbortSignal.timeout(30_000) },
    ),
    fetchDataManagerDatasets(),
  ]);
  return { osm: inventory.osm, datasets };
}

/**
 * Read regol-server's extract coverage again. When the inventory or
 * data-manager cannot be reached the last coverage stays in place.
 */
export async function refreshOsmQueryEngineCoverage(
  log: { warn(error: unknown, message: string): void },
  read: () => Promise<{
    osm: OsmInventory;
    datasets: readonly DatasetMetadata[];
  }> = readCurrentExtract,
): Promise<void> {
  let current: Awaited<ReturnType<typeof read>>;
  try {
    current = await read();
  } catch (error) {
    if (!coverageReadFailed)
      log.warn(error, "OSM extract coverage could not be read. Keeping the last.");
    coverageReadFailed = true;
    return;
  }
  coverageReadFailed = false;
  extractCoverage = osmExtractCoverage(current.osm, current.datasets);
  recomputeOsmQueryEngineState();
}
