import { basename } from "node:path";
import {
  type BuildRecord,
  DatasetStateStore,
  withDataDirectory,
} from "@openmapx/core/build-artifacts";
import { supportedBoundary } from "@openmapx/core/utils/osm-query-state";

/** Match all staged inputs to publisher polygons by the bytes actually built.
 * Old downloads without a digest and overlapping claims stay unqualified. */
export function buildBoundaries(dataRoot: string, inputs: BuildRecord["sourceFingerprints"]) {
  const records = new DatasetStateStore(dataRoot).getAll();
  const polygons = [];
  for (const input of inputs) {
    const matches = records.filter(
      (d) => d.type === "osm-pbf" && d.sha256 === input.sha256 && d.sizeBytes === input.sizeBytes,
    );
    const polygon = matches[0]?.osmBoundary;
    if (matches.length !== 1 || !polygon || !supportedBoundary(polygon)) return;
    polygons.push(polygon);
  }
  return polygons.length && Buffer.byteLength(JSON.stringify(polygons)) <= 4 * 1024 * 1024
    ? polygons
    : undefined;
}

// The watchdog verifies these claims against the pinned hardlinks in its
// build directory. This file alone cannot attest an activation.
export function stageStreetBoundaries(dataRoot: string, files: string[]) {
  const datasets = new DatasetStateStore(dataRoot).getAll();
  const inputs = [...files].sort().flatMap((name) => {
    const candidates = datasets.filter((d) => d.type === "osm-pbf" && basename(d.path) === name);
    const match = candidates[0];
    return candidates.length === 1 && match?.sha256
      ? [{ id: match.id, sha256: match.sha256, sizeBytes: match.sizeBytes }]
      : [];
  });
  const polygons = inputs.length === files.length && buildBoundaries(dataRoot, inputs);
  withDataDirectory(dataRoot, "valhalla/osm-pbf", (dir) =>
    dir.write(
      ".openmapx-street-boundaries.json",
      polygons ? JSON.stringify([inputs.map((i) => i.sha256), polygons]) : "null",
    ),
  );
}
