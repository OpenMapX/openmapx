import { randomUUID } from "node:crypto";
import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import { filesystemFor } from "@openmapx/core/storage";
import { newestRestorableInstance, readBackupStaleness } from "./backup-attention";
import { type BackupInventory, readBackupInventoryPages } from "./backup-inventory";
import {
  readActiveBackupJob,
  readLastCreateRun,
  readLastFailedCreateAt,
  readOldestJobCreatedAt,
  readRecentScheduledRuns,
  SCHEDULED_RUNS_READ,
} from "./backup-job-reads";
import { nextSlot } from "./backup-schedule";
import { resolveSettingValues } from "./settings";
import { readStorageStatus } from "./storage-status";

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

export interface BackupSummary {
  lastSucceededAt: string | null;
  lastFailedAt: string | null;
  count: number;
  totalBytes: number;
  newestInstanceBytes: number | null;
  schedule: string | null;
}

type InventoryEntry = BackupInventory["backups"][number];

function newestOf(entries: readonly InventoryEntry[]): InventoryEntry | null {
  let newest: InventoryEntry | null = null;
  for (const entry of entries) {
    const at = Date.parse(entry.createdAt);
    if (Number.isNaN(at)) continue;
    if (newest === null || at > Date.parse(newest.createdAt)) newest = entry;
  }
  return newest;
}

function summarise(
  inventory: BackupInventory,
  settings: BackupSettings,
  lastFailedAt: string | null,
  now: Date,
): BackupSummary {
  const usable = inventory.backups.filter((entry) => entry.corrupt !== true);
  const newest = newestOf(usable);
  const newestInstance = newestOf(usable.filter((entry) => entry.scope === "instance"));
  const slot = nextSlot({
    now,
    scheduleEnabled: settings.scheduleEnabled,
    scheduleTime: settings.scheduleTime,
    instanceId: inventory.instanceId,
  });
  return {
    lastSucceededAt: newest?.createdAt ?? null,
    lastFailedAt,
    count: usable.length,
    totalBytes: usable.reduce((sum, entry) => sum + entry.totalBytes, 0),
    newestInstanceBytes: newestInstance?.totalBytes ?? null,
    schedule: slot?.toISOString() ?? null,
  };
}

/**
 * The backups in brief, from the cached inventory (read from the agent when
 * the cache is empty): the newest backup that is not corrupt, the newest
 * failed scheduled run or manual create, the count and size of the backups
 * that are not corrupt, the newest instance backup's size and the next slot
 * (null while the schedule is off). Throws when the agent does not answer.
 */
export async function readBackupSummary(): Promise<BackupSummary> {
  const [inventory, settings, lastFailedAt] = await Promise.all([
    readBackupInventory(),
    readBackupSettings(),
    readLastFailedCreateAt(),
  ]);
  return summarise(inventory, settings, lastFailedAt, new Date());
}

/** The backups filesystem's figures, or null when storage cannot be read or no entry covers backups. */
async function readBackupsFilesystem(): Promise<AdminBackupStatus["backupsFilesystem"]> {
  const status = await readStorageStatus();
  if ("unavailable" in status) return null;
  const filesystem = filesystemFor(status, "backups");
  if (!filesystem) return null;
  return {
    freeBytes: filesystem.freeBytes,
    totalBytes: filesystem.totalBytes,
    level: filesystem.level,
  };
}

/**
 * What the Backups page shows above the list: the summary, the schedule, the
 * newest run, the backups filesystem (on a one-disk host the shared one), the
 * agent's last prune, the stale reading `backup-stale` is raised from and the
 * backup job holding the backup slot. Throws when the agent does not answer.
 */
export async function readAdminBackupStatus(): Promise<AdminBackupStatus> {
  const now = new Date();
  const [
    inventory,
    settings,
    lastFailedAt,
    lastRun,
    slotHolder,
    scheduledRuns,
    oldestJobCreatedAt,
    backupsFilesystem,
  ] = await Promise.all([
    readBackupInventory(),
    readBackupSettings(),
    readLastFailedCreateAt(),
    readLastCreateRun(),
    readActiveBackupJob(),
    readRecentScheduledRuns(SCHEDULED_RUNS_READ),
    readOldestJobCreatedAt(),
    readBackupsFilesystem(),
  ]);
  const summary = summarise(inventory, settings, lastFailedAt, now);
  const staleness = readBackupStaleness({
    now,
    scheduleEnabled: settings.scheduleEnabled,
    inventory,
    scheduledRuns,
    staleFallbackSince: oldestJobCreatedAt,
  });
  return {
    lastSucceededAt: summary.lastSucceededAt,
    lastInstanceBackupAt: newestRestorableInstance(inventory.backups)?.createdAt ?? null,
    lastFailedAt,
    lastRun,
    scheduleEnabled: settings.scheduleEnabled,
    scheduleTime: settings.scheduleTime,
    nextScheduledAt: summary.schedule,
    backupsFilesystem,
    lastPrune: inventory.lastPrune,
    stale: staleness?.stale ? { severity: staleness.severity, since: staleness.since } : null,
    slotHolder,
    verifying: inventory.verifying,
    count: summary.count,
    totalBytes: summary.totalBytes,
  };
}
