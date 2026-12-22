import { createHash } from "node:crypto";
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
import { isDeepStrictEqual } from "node:util";
import {
  artifactFingerprint,
  BUILD_RECORD_DIR,
  buildRecordSchema,
  incompletePreparedLayout,
  PREPARED_EVIDENCE_BYTES,
  preparedBuildEvidenceSchema,
  withDataDirectory,
} from "@openmapx/core/build-artifacts";
import type { DatasetMetadata, ListedDataset } from "@openmapx/core/data-manager-contracts";
import { coverageBuildSchema } from "@openmapx/core/data-manager-contracts";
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

/** Independently readable structural records. A broken or partial publication
 * leaves only that service unknown. Never project private inputs or paths. */
export function coverageBuilds(dataRoot: string) {
  const builds = [];
  for (const serviceId of ["osrm", "tileserver"] as const) {
    try {
      const build = withDataDirectory(dataRoot, BUILD_RECORD_DIR, (dir) => {
        const read = (name: string) =>
          JSON.parse(dir.read(name, PREPARED_EVIDENCE_BYTES, false).toString("utf8"));
        const record = buildRecordSchema.parse(read(`${serviceId}.json`));
        if (record.service !== serviceId || !record.coverage) return;
        const evidence = preparedBuildEvidenceSchema.parse(read(`${serviceId}.evidence.json`));
        if (
          !isDeepStrictEqual(record, evidence.record) ||
          record.artifactFingerprint !== artifactFingerprint(evidence.files) ||
          incompletePreparedLayout(serviceId, evidence.files) ||
          new Set(evidence.files.map((f) => f.path)).size !== evidence.files.length
        )
          return;
        const artifactDigest =
          serviceId === "tileserver"
            ? evidence.files.find((f) => f.path === "tile-mbtiles/tiles.mbtiles" && f.sizeBytes > 0)
                ?.sha256
            : record.artifactFingerprint;
        if (!artifactDigest) return;
        return {
          serviceId,
          artifactDigest,
          boundaryDigest: record.coverage.boundaryDigest,
          polygons: record.coverage.polygons,
        };
      });
      if (build) builds.push(build);
    } catch {
      /* Missing or unverified build. */
    }
  }
  try {
    const graph = withDataDirectory(dataRoot, "valhalla/osm-pbf", (dir) =>
      JSON.parse(
        dir.read(".openmapx-street-coverage.json", PREPARED_EVIDENCE_BYTES, false).toString("utf8"),
      ),
    );
    if (
      typeof graph.boundaries === "string" &&
      createHash("sha256").update(graph.boundaries).digest("hex") === graph.boundaryDigest
    ) {
      const [digests, polygons] = JSON.parse(graph.boundaries);
      const build = coverageBuildSchema.parse({
        serviceId: "valhalla",
        artifactDigest: graph.artifactDigest,
        boundaryDigest: graph.boundaryDigest,
        polygons,
      });
      if (
        Array.isArray(digests) &&
        digests.length === build.polygons.length &&
        digests.every((d) => typeof d === "string" && /^[a-f0-9]{64}$/.test(d))
      )
        builds.push(build);
    }
  } catch {
    /* Legacy, incomplete or externally supplied graph. */
  }
  return builds;
}
