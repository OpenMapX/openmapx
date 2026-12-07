import { stat as readFileStat, statfs as readFilesystemStat } from "node:fs/promises";
import { join } from "node:path";
import {
  FILESYSTEM_IDS,
  type FilesystemId,
  type FilesystemStatus,
  type StorageStatus,
  storageLevel,
} from "./storage-schema";

export * from "./storage-schema";

export const MEASURABLE_DOCKER_DRIVERS = ["overlay2", "overlayfs"] as const;

export function instanceStorageRoots(
  infraDir: string,
  dockerDriver: string | null,
): Partial<Record<FilesystemId, string>> {
  const roots: Partial<Record<FilesystemId, string>> = {
    data: join(infraDir, "data"),
    backups: join(infraDir, "backups"),
    state: join(infraDir, "state"),
  };
  const driver = dockerDriver?.trim();
  if (driver && (MEASURABLE_DOCKER_DRIVERS as readonly string[]).includes(driver)) {
    roots.docker = "/";
  }
  return roots;
}

export async function measureStorage(
  roots: Partial<Record<FilesystemId, string>>,
  deps?: {
    statfs?: (
      path: string,
    ) => Promise<{ bsize: number; blocks: number; bavail: number; files: number; ffree: number }>;
    stat?: (path: string) => Promise<{ dev: number }>;
    now?: () => Date;
  },
): Promise<StorageStatus> {
  const statfs = deps?.statfs ?? ((path: string) => readFilesystemStat(path));
  const stat = deps?.stat ?? ((path: string) => readFileStat(path));
  const now = deps?.now ?? (() => new Date());

  const measured: Array<{
    entry: FilesystemStatus;
    dev: number;
    bsize: number;
    blocks: number;
    files: number;
  }> = [];

  for (const id of FILESYSTEM_IDS) {
    const path = roots[id];
    if (!path) continue;
    let fileStat: { dev: number };
    let fsStat: { bsize: number; blocks: number; bavail: number; files: number; ffree: number };
    try {
      [fileStat, fsStat] = await Promise.all([stat(path), statfs(path)]);
    } catch {
      continue;
    }

    // Overlay roots report their own anonymous device id while reflecting the
    // statfs counters of the backing filesystem, so match docker by figures too.
    const existing =
      measured.find((item) => item.dev === fileStat.dev) ??
      (id === "docker"
        ? measured.find(
            (item) =>
              item.bsize === fsStat.bsize &&
              item.blocks === fsStat.blocks &&
              item.files === fsStat.files,
          )
        : undefined);

    if (existing) {
      existing.entry.sharedWith.push(id);
      continue;
    }

    const totalBytes = fsStat.blocks * fsStat.bsize;
    const freeBytes = fsStat.bavail * fsStat.bsize;
    const totalInodes = fsStat.files || null;
    const freeInodes = fsStat.files ? fsStat.ffree : null;
    const level = storageLevel({ totalBytes, freeBytes, totalInodes, freeInodes });

    measured.push({
      entry: {
        id,
        totalBytes,
        freeBytes,
        totalInodes,
        freeInodes,
        sharedWith: [],
        level,
      },
      dev: fileStat.dev,
      bsize: fsStat.bsize,
      blocks: fsStat.blocks,
      files: fsStat.files,
    });
  }

  return {
    measuredAt: now().toISOString(),
    filesystems: measured.map((item) => item.entry),
  };
}
