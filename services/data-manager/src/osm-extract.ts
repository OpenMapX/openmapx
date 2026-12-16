import { lstatSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { DatasetMetadata, ListedDataset } from "@openmapx/core/data-manager-contracts";

/**
 * The datasets as listed, with `current` on the `osm-pbf` record of the one
 * PBF in the OSM data directory, the file regol-server's link requires: the
 * same file name and size, so a record of an earlier or another region is
 * never taken for it. None is marked when the directory holds no PBF or
 * several, or when no single record matches.
 */
export function markCurrentOsmExtract(
  dataDir: string,
  datasets: readonly DatasetMetadata[],
): ListedDataset[] {
  const current = currentOsmRecord(dataDir, datasets);
  return datasets.map((dataset) => (dataset === current ? { ...dataset, current: true } : dataset));
}

function currentOsmRecord(
  dataDir: string,
  datasets: readonly DatasetMetadata[],
): DatasetMetadata | undefined {
  const directory = join(dataDir, "osm");
  let files: string[];
  try {
    files = readdirSync(directory).filter((name) => name.endsWith(".osm.pbf"));
  } catch {
    return undefined;
  }
  const [filename] = files;
  if (files.length !== 1 || !filename) return undefined;
  let sizeBytes: number;
  try {
    const stat = lstatSync(join(directory, filename));
    if (!stat.isFile()) return undefined;
    sizeBytes = stat.size;
  } catch {
    return undefined;
  }
  const matches = datasets.filter(
    (dataset) =>
      dataset.type === "osm-pbf" &&
      basename(dataset.path) === filename &&
      dataset.sizeBytes === sizeBytes,
  );
  return matches.length === 1 ? matches[0] : undefined;
}
