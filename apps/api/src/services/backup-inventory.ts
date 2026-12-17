import { resolve } from "node:path";
import { type HostStatus, inspectBackupInventory } from "@openmapx/core/build-artifacts";
import { BACKUP_STORE_MAX_ENTRIES, type ReceivedOpsResultFor } from "@openmapx/core/ops";
import { INFRA_DIR } from "./admin-ops";

function codeUnitOrder(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
export type BackupInventory = Omit<ReceivedOpsResultFor<"backup.list">, "nextCursor"> & {
  /** An instance ID still identifies the backup schedule even when key comparison is unavailable. */
  missingKeys?: true;
};
export async function readBackupInventoryPages(
  metadata: HostStatus["backup"],
): Promise<BackupInventory> {
  const root = resolve(INFRA_DIR, "../..");
  const backups: BackupInventory["backups"] = [];
  let cursor: string | undefined;
  do {
    const {
      backups: entries,
      nextCursor,
      ...store
    } = inspectBackupInventory(root, { cursor }, metadata);
    backups.push(...entries);
    if (backups.length > BACKUP_STORE_MAX_ENTRIES)
      throw Error("Backup inventory exceeds its limit");
    if (!nextCursor)
      return {
        ...store,
        ...(!metadata?.keys ? { missingKeys: true } : {}),
        backups: backups.sort(
          (a, b) =>
            codeUnitOrder(b.createdAt, a.createdAt) || codeUnitOrder(a.backupId, b.backupId),
        ),
      };
    cursor = nextCursor;
  } while (cursor);
  throw Error("Invalid backup inventory cursor");
}
