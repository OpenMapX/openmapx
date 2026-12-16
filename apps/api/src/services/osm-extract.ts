import type { DatasetMetadata } from "@openmapx/core/data-manager-contracts";
import * as dm from "@openmapx/core/data-manager-sdk";
import type { OpsResultFor } from "@openmapx/core/ops";
import { envString } from "@openmapx/core/server-env";
import { readDataManagerToken } from "@openmapx/core/service-secret-files";

const DATA_MANAGER_URL_DEFAULT = "http://localhost:4000";
const DATA_MANAGER_TIMEOUT_MS = 5_000;
// Each extract's record carries its region boundary, up to about 1 MiB for a large country.
const DATA_MANAGER_MAX_BYTES = 16 * 1024 * 1024;

type OsmInventory = OpsResultFor<"data.inspect">["osm"];

/** How current the OSM extract on disk is, from its own header. */
export interface OsmExtract {
  /** The time the extract's data is current to. */
  timestamp: string;
  /** The diff feed that continues the extract. */
  replicationUrl?: string;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** An https URL short enough to show, or nothing, so a bad record cannot fail the response. */
function httpsUrl(value: string | undefined): string | undefined {
  if (!value || value.length > 2048) return undefined;
  try {
    return new URL(value).protocol === "https:" ? value : undefined;
  } catch {
    return undefined;
  }
}

function isTimestamp(value: string | undefined): value is string {
  return value !== undefined && !Number.isNaN(Date.parse(value));
}

/**
 * The record data-manager keeps for the one PBF the inventory found: the
 * same file name and size, so a record of an earlier or another file is never
 * taken for this one's. None when the inventory holds no file or several.
 */
export function currentOsmDataset(
  osm: OsmInventory,
  datasets: readonly DatasetMetadata[],
): DatasetMetadata | undefined {
  // This is an instance-wide summary. A paged/multi-extract inventory cannot
  // identify one file as the current extract merely by its ordering.
  if (osm.unavailable || osm.total !== 1 || osm.offset !== 0 || osm.items.length !== 1)
    return undefined;
  const file = osm.items[0];
  if (!file) return undefined;
  const matches = datasets.filter(
    (d) =>
      d.type === "osm-pbf" && basename(d.path) === file.filename && d.sizeBytes === file.sizeBytes,
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/** The extract time data-manager recorded for the PBF the inventory found. */
export function osmExtractFor(
  osm: OsmInventory,
  datasets: readonly DatasetMetadata[],
): OsmExtract | undefined {
  const dataset = currentOsmDataset(osm, datasets);
  if (!dataset || !isTimestamp(dataset.osmTimestamp)) return undefined;
  const replicationUrl = httpsUrl(dataset.osmReplicationUrl);
  return {
    timestamp: new Date(dataset.osmTimestamp).toISOString(),
    ...(replicationUrl ? { replicationUrl } : {}),
  };
}

/** The datasets data-manager has recorded; throws when it cannot be reached. */
export async function fetchDataManagerDatasets(): Promise<DatasetMetadata[]> {
  const response = await dm.getDatasets({
    transport: dm.createDataManagerTransport({
      baseUrl: envString("DATA_MANAGER_URL", DATA_MANAGER_URL_DEFAULT),
      authToken: readDataManagerToken(),
      requestTimeoutMs: DATA_MANAGER_TIMEOUT_MS,
      maxJsonBytes: DATA_MANAGER_MAX_BYTES,
    }),
  });
  return dm.unwrapDataManagerResponse(response).datasets;
}

/** The datasets data-manager has recorded, or none when it cannot be reached. */
export async function readDataManagerDatasets(): Promise<DatasetMetadata[]> {
  return fetchDataManagerDatasets().catch(() => []);
}
