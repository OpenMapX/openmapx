import { BACKUP_STORE_MAX_ENTRIES, type ReceivedOpsResultFor } from "@openmapx/core/ops";
import { createApiOpsClient, createDurableOpsKey, executeAndWait } from "./ops-client";

type BackupListPage = ReceivedOpsResultFor<"backup.list">;
export type BackupInventory = Omit<BackupListPage, "nextCursor">;
type BackupInventoryEntry = BackupInventory["backups"][number];

const PAGE_TIMEOUT_MS = 30_000;
const READ_TIMEOUT_MS = 60_000;

function codeUnitOrder(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * The agent's whole backup inventory, read page by page. Each page is its own
 * operation with its own durable key, derived from `identity` and the page's
 * cursor, since a key reused for another body is refused and one reused for
 * the same body replays its first answer. Every page must move strictly past
 * the cursor it was asked from: a cursor that does not advance, an entry at or
 * before the cursor, an entry seen before or a page that ends nothing while
 * naming a next cursor fails the read. The store-wide fields are the last
 * page's; the backups are sorted newest first, then by name.
 */
export async function readBackupInventoryPages(
  namespace: string,
  identity: string,
  options: { signal?: AbortSignal } = {},
): Promise<BackupInventory> {
  const client = createApiOpsClient();
  const deadline = AbortSignal.timeout(READ_TIMEOUT_MS);
  const seen = new Set<string>();
  const backups: BackupInventoryEntry[] = [];
  let cursor: string | undefined;
  for (let page = 0; page <= BACKUP_STORE_MAX_ENTRIES; page += 1) {
    const signals = [AbortSignal.timeout(PAGE_TIMEOUT_MS), deadline];
    if (options.signal) signals.push(options.signal);
    const result = await executeAndWait(
      client,
      cursor === undefined ? { kind: "backup.list" } : { kind: "backup.list", cursor },
      createDurableOpsKey(namespace, `${identity}:${cursor ?? "-"}`),
      { signal: AbortSignal.any(signals) },
    );
    for (const entry of result.backups) {
      if (cursor !== undefined && entry.backupId <= cursor)
        throw new Error("Backup inventory page went back before its cursor");
      if (seen.has(entry.backupId)) throw new Error("Backup inventory repeated a backup");
      seen.add(entry.backupId);
      backups.push(entry);
    }
    if (result.nextCursor === null) {
      const { nextCursor: _end, ...store } = result;
      const foreign = new Set(
        backups.filter((entry) => entry.foreign).map((entry) => entry.backupId),
      );
      if (store.restoreTests)
        store.restoreTests = store.restoreTests.filter((test) => !foreign.has(test.backup));
      return {
        ...store,
        backups: backups.sort(
          (left, right) =>
            codeUnitOrder(right.createdAt, left.createdAt) ||
            codeUnitOrder(left.backupId, right.backupId),
        ),
      };
    }
    if (result.backups.length === 0)
      throw new Error("Backup inventory page named a next page without listing a backup");
    if (cursor !== undefined && result.nextCursor <= cursor)
      throw new Error("Backup inventory cursor did not advance");
    cursor = result.nextCursor;
  }
  throw new Error("Backup inventory did not end");
}
