import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { DatasetMetadata, ListedDataset } from "@openmapx/core/data-manager-contracts";
import { readMotisSlotState } from "./jobs/transitous/slot-state.js";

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
  const current = currentOsmRecord(join(dataDir, "osm"), datasets);
  const motis = motisOsmRecord(dataDir, datasets);
  return datasets.map((dataset) => ({
    ...dataset,
    ...(dataset === current && { current: true }),
    ...(dataset === motis && { motisCurrent: true }),
  }));
}

// MOTIS may use a different region or have no street graph. A stray PBF in
// a transit-only slot is not evidence that the timetable covers that area.
function motisOsmRecord(dataDir: string, datasets: readonly DatasetMetadata[]) {
  try {
    const slot = readMotisSlotState(dataDir);
    if (!slot) return;
    const directory = join(dataDir, "motis", "slots", slot.activeSlot);
    const record = currentOsmRecord(directory, datasets);
    if (!record) return;
    // Check and read the same open file, without following a link.
    const fd = openSync(join(directory, "config.yml"), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return;
      const file = readFileSync(fd, "utf8").match(/^osm:\s*["']?([^"'\s]+)["']?\s*$/m)?.[1];
      return file === basename(record.path) ? record : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

function currentOsmRecord(
  directory: string,
  datasets: readonly DatasetMetadata[],
): DatasetMetadata | undefined {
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
