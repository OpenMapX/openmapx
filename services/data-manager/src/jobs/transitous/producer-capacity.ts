import { inspectSharedArtifactFiles } from "../../../../../packages/core/src/build-artifacts/copy-tree";
import { AnchoredDirectory } from "../../../../../packages/core/src/build-artifacts/filesystem";

export const producerLimits = {
  maximumEntries: 100000,
  maximumBytes: Number.MAX_SAFE_INTEGER,
  maximumManifestBytes: 64 * 1024 * 1024,
};

export function sharedProducerBytes(dataDir: string) {
  const root = new AnchoredDirectory(dataDir, undefined, "shared-data");
  let source: AnchoredDirectory | undefined;
  try {
    try {
      source = root.directory("gtfs");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    return inspectSharedArtifactFiles({ source, ...producerLimits }).bytes;
  } finally {
    source?.close();
    root.close();
  }
}

// A configured ceiling must never create free bytes.
export function availableTransitBytes(filesystem: { bavail: number; bsize: number }) {
  const available = filesystem.bavail * filesystem.bsize;
  const ceiling = Number(process.env.MOTIS_FREE_DISK_BYTES);
  return Number.isFinite(ceiling) && ceiling > 0
    ? Math.min(available, Math.floor(ceiling))
    : available;
}
