import type { measureStorage } from "@openmapx/core/storage";

const GiB = 2 ** 30;

/**
 * A roomy backups filesystem: 100 GiB with 50 GiB free. Tests mock
 * `measureStorage` with it so a backup never depends on the host's free space.
 */
export const roomyBackupsStorage: typeof measureStorage = async () => ({
  measuredAt: new Date().toISOString(),
  filesystems: [
    {
      id: "backups",
      totalBytes: 100 * GiB,
      freeBytes: 50 * GiB,
      totalInodes: null,
      freeInodes: null,
      sharedWith: [],
      level: "ok",
    },
  ],
});
