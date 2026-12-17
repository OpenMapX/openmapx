import { resolve } from "node:path";
import { inspectBackupInventory } from "@openmapx/core/build-artifacts";
import { BACKUP_STORE_MAX_ENTRIES, type ReceivedOpsResultFor } from "@openmapx/core/ops";
import { hostStatus, INFRA_DIR } from "./admin-ops";

function codeUnitOrder(left: string, right: string) {
  return left < right ? -1 : left > right ? 1 : 0;
}
export type BackupInventory = Omit<ReceivedOpsResultFor<"backup.list">, "nextCursor">;
export async function readBackupInventoryPages(): Promise<BackupInventory> {
  const root = resolve(INFRA_DIR, "../..");
  const metadata = hostStatus()?.backup ?? null;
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
        backups: backups.sort(
          (a, b) =>
            codeUnitOrder(b.createdAt, a.createdAt) || codeUnitOrder(a.backupId, b.backupId),
        ),
      };
    cursor = nextCursor;
  } while (cursor);
  throw Error("Invalid backup inventory cursor");
}
