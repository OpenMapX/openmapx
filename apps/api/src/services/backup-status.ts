import { randomUUID } from "node:crypto";
import { type BackupInventory, readBackupInventoryPages } from "./backup-inventory";
import { resolveSettingValues } from "./settings";

/** How long a read of the agent's backup inventory answers later readers. */
export const BACKUP_INVENTORY_CACHE_MS = 60_000;

interface InventoryRead {
  startedAt: number;
  generation: number;
  promise: Promise<BackupInventory>;
}

let generation = 0;
let inFlight: InventoryRead | null = null;
let cached: { startedAt: number; inventory: BackupInventory } | null = null;

/**
 * The agent's backup inventory, `backup.list` read page by page under a fresh
 * key of its own, outside any job journal. A read started at most `maxAgeMs`
 * ago (by default `BACKUP_INVENTORY_CACHE_MS`) answers, whether it has ended
 * or is still running, so concurrent callers share one request; age counts
 * from the read's start. `maxAgeMs: 0` always reads afresh. A read that an
 * invalidation overtook answers its own callers but nobody after them, and a
 * failed read answers nobody after its own callers.
 */
export async function readBackupInventory(
  options: { maxAgeMs?: number } = {},
): Promise<BackupInventory> {
  const maxAgeMs = options.maxAgeMs ?? BACKUP_INVENTORY_CACHE_MS;
  const now = Date.now();
  if (maxAgeMs > 0) {
    if (cached && now - cached.startedAt <= maxAgeMs) return cached.inventory;
    if (inFlight && inFlight.generation === generation && now - inFlight.startedAt <= maxAgeMs)
      return inFlight.promise;
  }
  const read: InventoryRead = {
    startedAt: now,
    generation,
    promise: readBackupInventoryPages("backups.inventory", randomUUID()),
  };
  inFlight = read;
  try {
    const inventory = await read.promise;
    if (read.generation === generation && (!cached || cached.startedAt <= read.startedAt))
      cached = { startedAt: read.startedAt, inventory };
    return inventory;
  } finally {
    if (inFlight === read) inFlight = null;
  }
}

/** Drops the cached inventory; every read after this asks the agent again. */
export function invalidateBackupInventory(): void {
  generation += 1;
  cached = null;
  inFlight = null;
}

export interface BackupSettings {
  scheduleEnabled: boolean;
  scheduleTime: string;
  keepLocal: number;
  keepOffHost: number;
  verifyWeekly: boolean;
}

/** The scheduled-backup settings, from the environment or the database. */
export async function readBackupSettings(): Promise<BackupSettings> {
  const values = await resolveSettingValues([
    "backups.scheduleEnabled",
    "backups.scheduleTime",
    "backups.keepLocal",
    "backups.keepOffHost",
    "backups.verifyWeekly",
  ]);
  return {
    scheduleEnabled: values["backups.scheduleEnabled"] === true,
    scheduleTime: String(values["backups.scheduleTime"] ?? ""),
    keepLocal: Number(values["backups.keepLocal"]),
    keepOffHost: Number(values["backups.keepOffHost"]),
    verifyWeekly: values["backups.verifyWeekly"] === true,
  };
}
