import { randomUUID } from "node:crypto";
import type { AdminBackupStatus } from "@openmapx/core/api-contracts";
import { services } from "@openmapx/core/server";
import { filesystemFor } from "@openmapx/core/storage";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { systemSetting } from "../db/schema";
import { processLogger } from "../process-logger";
import { newestRestorableInstance, readBackupStaleness } from "./backup-attention";
import { type BackupInventory, readBackupInventoryPages } from "./backup-inventory";
import {
  readActiveBackupJob,
  readActiveVerification,
  readLastCreateRun,
  readLastFailedCreateAt,
  readRecentScheduledRuns,
  readStaleFallbackSince,
  SCHEDULED_RUNS_READ,
} from "./backup-job-reads";
import { nextSlot } from "./backup-schedule";
import { PLATFORM_CONFIGURATION_SETTING } from "./setting-defs";
import { resolveSetting, resolveSettingValues } from "./settings";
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
 * When the agent last failed to state its retention (it refused, did not
 * answer within the wait, or could not read its configuration). Within
 * `BACKUP_INVENTORY_CACHE_MS` of that, the retention is not asked of the
 * agent again, so public readers cannot keep a failing agent busy.
 */
let agentRetentionUnknownSince: number | null = null;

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
    if (inFlight === read && read.generation === generation)
      cached = { startedAt: read.startedAt, inventory };
    return inventory;
  } catch (error) {
    if (inFlight === read) cached = null;
    throw error;
  } finally {
    if (inFlight === read) inFlight = null;
  }
}

/** The last unexpired inventory, without starting a read or waiting for the agent. */
export function cachedBackupInventory(): BackupInventory | null {
  if (!cached || Date.now() - cached.startedAt > BACKUP_INVENTORY_CACHE_MS) return null;
  return cached.inventory;
}

/**
 * The instance and recipients from the same unexpired inventory. Public
 * readers can compare them with a cached listing without asking the agent.
 */
export function cachedBackupExportInventory(): Pick<
  BackupInventory,
  "recipients" | "instanceId"
> | null {
  const inventory = cachedBackupInventory();
  if (!inventory) return null;
  const { instanceId, recipients } = inventory;
  return { instanceId, recipients };
}

/** Drops the cached inventory; every read after this asks the agent again. */
export function invalidateBackupInventory(): void {
  generation += 1;
  cached = null;
  inFlight = null;
  agentRetentionUnknownSince = null;
}

export interface BackupSettings {
  scheduleEnabled: boolean;
  scheduleTime: string;
  keepLocal: number;
  keepOffHost: number;
  verifyWeekly: boolean;
}

/** The host schedule and copy limits, including defaults for unset variables. */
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
  const local = usable.filter((entry) => !entry.foreign && !entry.incompatibleKeys);
  const newest = newestOf(local);
  const newestInstance = newestOf(local.filter((entry) => entry.scope === "instance"));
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

/** The backup status without the off-host target's fields, which `backup-targets/target-view` adds. */
export type LocalBackupStatus = Omit<
  AdminBackupStatus,
  "newestOffHostCopyAt" | "encryption" | "target"
>;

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

type RestoreTest = NonNullable<BackupInventory["restoreTests"]>[number];

/** The recorded restore test that started last, or null when none is recorded. */
function newestRestoreTest(tests: readonly RestoreTest[]): RestoreTest | null {
  let newest: RestoreTest | null = null;
  for (const test of tests) {
    const at = Date.parse(test.at);
    if (Number.isNaN(at)) continue;
    if (newest === null || at > Date.parse(newest.at)) newest = test;
  }
  return newest;
}

/** The test as the page reads it: a test recorded without a reason has a null one. */
function restoreTestView(test: RestoreTest | null) {
  if (test === null) return null;
  const { at, backup, ok, durationMs, skipped, message, reason } = test;
  return { at, backup, ok, durationMs, skipped, message, reason: reason ?? null };
}

/**
 * What the Backups page shows above the list: the summary, the schedule, the
 * newest run, the backups filesystem (on a one-disk host the shared one), the
 * agent's last prune, the stale reading `backup-stale` is raised from, the
 * backup job holding the backup slot, the weekly restore test's setting, the
 * newest recorded restore test and the verification job queued or running.
 *
 * When the agent cannot list the store, `inventoryAvailable` is false and only
 * what the database and the settings hold is stated: the slot holder, the last
 * run and the schedule, with the next slot only for a configured time (the
 * default slot depends on the instance id the inventory carries). Throws when
 * the database does not answer.
 */
export async function readAdminBackupStatus(
  inventoryRead = readBackupInventory({ maxAgeMs: 0 }),
): Promise<LocalBackupStatus> {
  const now = new Date();
  const [
    inventory,
    settings,
    lastFailedAt,
    lastRun,
    slotHolder,
    scheduledRuns,
    staleFallbackSince,
    backupsFilesystem,
    verification,
  ] = await Promise.all([
    inventoryRead.catch(() => null),
    readBackupSettings(),
    readLastFailedCreateAt(),
    readLastCreateRun(),
    readActiveBackupJob(),
    readRecentScheduledRuns(SCHEDULED_RUNS_READ),
    readStaleFallbackSince(),
    readBackupsFilesystem(),
    readActiveVerification(),
  ]);
  const schedule = {
    lastFailedAt,
    lastRun,
    scheduleEnabled: settings.scheduleEnabled,
    scheduleTime: settings.scheduleTime,
    backupsFilesystem,
    slotHolder,
    verifyWeekly: settings.verifyWeekly,
    verification,
  };
  if (inventory === null) {
    const slot = settings.scheduleTime
      ? nextSlot({
          now,
          scheduleEnabled: settings.scheduleEnabled,
          scheduleTime: settings.scheduleTime,
          instanceId: null,
        })
      : null;
    return {
      ...schedule,
      lastSucceededAt: null,
      lastInstanceBackupAt: null,
      nextScheduledAt: slot?.toISOString() ?? null,
      lastPrune: null,
      stale: null,
      verifying: null,
      lastRestoreTest: null,
      count: null,
      totalBytes: null,
      inventoryAvailable: false,
    };
  }
  const summary = summarise(inventory, settings, lastFailedAt, now);
  const staleness = readBackupStaleness({
    now,
    scheduleEnabled: settings.scheduleEnabled,
    inventory,
    scheduledRuns,
    staleFallbackSince,
  });
  return {
    ...schedule,
    lastSucceededAt: summary.lastSucceededAt,
    lastInstanceBackupAt: newestRestorableInstance(inventory.backups)?.createdAt ?? null,
    nextScheduledAt: summary.schedule,
    lastPrune: inventory.lastPrune,
    stale: staleness?.stale ? { severity: staleness.severity, since: staleness.since } : null,
    verifying: inventory.verifying,
    lastRestoreTest: restoreTestView(newestRestoreTest(inventory.restoreTests ?? [])),
    count: summary.count,
    totalBytes: summary.totalBytes,
    inventoryAvailable: true,
  };
}

/** How long the applied retention waits for the agent before it states the configured value. */
const RETENTION_AGENT_WAIT_MS = 5_000;

/** Whether a stored platform configuration that does not parse has been reported. */
let reportedUnparseablePlatformConfiguration = false;

/**
 * The agent's applied retention from the cached inventory, or null when it is
 * not known within the wait or the agent failed to state it within the last
 * `BACKUP_INVENTORY_CACHE_MS`.
 */
async function agentRetentionDays(): Promise<number | null> {
  const readGeneration = generation;
  if (
    agentRetentionUnknownSince !== null &&
    Date.now() - agentRetentionUnknownSince < BACKUP_INVENTORY_CACHE_MS
  ) {
    const fresh = cached && Date.now() - cached.startedAt <= BACKUP_INVENTORY_CACHE_MS;
    const days = fresh ? (cached?.inventory.retentionDays ?? null) : null;
    if (days !== null) agentRetentionUnknownSince = null;
    return days;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), RETENTION_AGENT_WAIT_MS);
  });
  let days: number | null = null;
  try {
    const inventory = await Promise.race([
      readBackupInventory({ maxAgeMs: BACKUP_INVENTORY_CACHE_MS }),
      waited,
    ]);
    days = inventory?.retentionDays ?? null;
  } catch {
    days = null;
  } finally {
    clearTimeout(timer);
  }
  if (readGeneration === generation) agentRetentionUnknownSince = days === null ? Date.now() : null;
  return days;
}

/** The stored platform configuration document, unparsed, or undefined when none is saved. */
async function readStoredPlatformConfiguration(database: typeof db): Promise<unknown> {
  const rows = await database
    .select({ key: systemSetting.key, value: systemSetting.value })
    .from(systemSetting)
    .where(eq(systemSetting.key, PLATFORM_CONFIGURATION_SETTING));
  return rows.find((row) => row.key === PLATFORM_CONFIGURATION_SETTING)?.value;
}

/**
 * The retention the agent applies once the saved configuration is applied:
 * the adopted platform value, else the host default (`retention.backupDays`,
 * which refuses an invalid `RETENTION_BACKUP_DAYS`).
 */
async function configuredRetentionDays(database: typeof db | null): Promise<number> {
  if (database) {
    const stored = await readStoredPlatformConfiguration(database);
    const saved = services.platformConfigurationSchema.safeParse(stored);
    if (!saved.success && stored !== undefined && !reportedUnparseablePlatformConfiguration) {
      reportedUnparseablePlatformConfiguration = true;
      processLogger.warn(
        { setting: PLATFORM_CONFIGURATION_SETTING },
        "The stored platform configuration does not parse; the backup retention falls back to the host default",
      );
    }
    if (saved.success && saved.data.backupRetentionDays?.source === "database")
      return services.resolvePlatformConfiguration({ saved: saved.data }).values
        .backupRetentionDays;
  }
  return Number(await resolveSetting("retention.backupDays", { database }));
}

/**
 * The backup retention in days that is applied: the agent's, from the cached
 * inventory (waiting at most five seconds), or, when the agent does not
 * answer or cannot read its configuration, the value it applies once the
 * saved configuration is applied. Reads the database outside any transaction;
 * `database` is where the saved configuration and the host default are read
 * (null reads neither from a database).
 */
export async function readBackupRetentionDays(
  options: { database?: typeof db | null } = {},
): Promise<{ days: number; source: "agent" | "configuration" }> {
  const days = await agentRetentionDays();
  if (days !== null) return { days, source: "agent" };
  return {
    days: await configuredRetentionDays(options.database === undefined ? db : options.database),
    source: "configuration",
  };
}
