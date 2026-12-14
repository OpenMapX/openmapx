/**
 * Retention on the off-host target: the same ceiling as the local store and
 * the off-host count of scheduled copies. An instance plans and deletes only
 * objects and unfinished uploads whose names carry its own instance id, so
 * instances sharing a prefix never touch each other's copies; the bucket's
 * expiry rule covers everything else.
 */
import { services } from "@openmapx/core/server";
import {
  BackupTargetNotSetUp,
  type BackupTargetObject,
  type BackupTargetProvider,
  type BackupTargetUpload,
} from "@openmapx/integration-framework/backup-target";
import { db } from "../../db";
import { backupTargetRun } from "../../db/backup-target-run-schema";
import type { BackupInventory } from "../backup-inventory";
import { readBackupInventory, readBackupSettings } from "../backup-status";
import { registerPeriodicTask } from "../scheduler";
import {
  invalidateTargetListing,
  matchesCopy,
  payloadProblem,
  readTargetSidecars,
} from "./listing";
import { activeBackupTarget, targetNotSetUp } from "./registry";

export const BACKUPS_TARGET_RETENTION_TASK = "backups-target-retention";
const BACKUPS_TARGET_RETENTION_INTERVAL_MS = 21_600_000;

const DAY_MS = 86_400_000;
/** How long a payload without a sidecar or an unfinished upload is left to a copy still writing it. */
const ORPHAN_AGE_MS = DAY_MS;
const ERROR_MAX_LENGTH = 1024;
const PAYLOAD_SUFFIX = ".omxbackup";
const ENCRYPTED_PAYLOAD_SUFFIX = ".omxbackup.age";
const INSTANCE_ID_LENGTH = 36;

export interface TargetRetentionPlan {
  deleteSidecars: string[];
  deletePayloads: string[];
  abortUploads: Array<{ name: string; uploadId: string }>;
}

export interface TargetRetentionInput {
  instanceId: string;
  retentionDays: number;
  keepOffHost: number;
  now: Date;
}

const time = (value: string | null): number => (value === null ? Number.NaN : Date.parse(value));

function newestFirst(left: services.BackupSidecar, right: services.BackupSidecar): number {
  return (
    Date.parse(right.createdAt) - Date.parse(left.createdAt) ||
    (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  );
}

/** The backup name and encryption a payload object of this instance names, or null for any other object. */
function payloadOf(
  instanceId: string,
  objectName: string,
): { name: string; encrypted: boolean } | null {
  const encrypted = objectName.endsWith(ENCRYPTED_PAYLOAD_SUFFIX);
  if (!encrypted && !objectName.endsWith(PAYLOAD_SUFFIX)) return null;
  const name = objectName.slice(
    INSTANCE_ID_LENGTH + 1,
    -(encrypted ? ENCRYPTED_PAYLOAD_SUFFIX : PAYLOAD_SUFFIX).length,
  );
  try {
    return services.payloadObjectName(instanceId, name, encrypted) === objectName
      ? { name, encrypted }
      : null;
  } catch {
    return null;
  }
}

/**
 * What one retention run deletes. Only entries whose object name carries
 * `instanceId` are considered. A readable sidecar is past the ceiling when the
 * earlier of its `expiresAt` and its `createdAt` plus `retentionDays` is
 * before `now`; scheduled copies beyond the `keepOffHost` newest go too, while
 * pre-update, pre-extension-update and manual copies keep only the ceiling.
 * An unreadable sidecar goes only once its loosely read `expiresAt` has
 * passed, and never counts. A deleted sidecar's payload follows it, in either
 * encryption variant; only a complete encrypted pair allows immediate
 * removal of the other variant; a payload without a sidecar and an unfinished upload go
 * once they are older than a day.
 */
export function planTargetRetention(input: {
  sidecars: services.SidecarParse[];
  backups?: BackupInventory["backups"];
  objects: BackupTargetObject[];
  uploads: BackupTargetUpload[];
  instanceId: string;
  retentionDays: number;
  keepOffHost: number;
  now: Date;
}): TargetRetentionPlan {
  const { instanceId } = input;
  const now = input.now.getTime();
  const ceilingMs = input.retentionDays * DAY_MS;
  const mine = (objectName: string) => services.objectInstance(objectName) === instanceId;
  const objects = input.objects.filter((object) => mine(object.name));
  const listed = new Map(objects.map((object) => [object.name, object.size]));

  // The backup names whose copies go.
  const doomed = new Set<string>();
  const local = new Map(input.backups?.map((backup) => [backup.backupId, backup]));
  const kept: services.BackupSidecar[] = [];
  const complete = new Set<string>();
  for (const parse of input.sidecars) {
    if (parse.ok) {
      const { sidecar } = parse;
      if (sidecar.instance !== instanceId) continue;
      const until = Math.min(
        Date.parse(sidecar.expiresAt),
        Date.parse(sidecar.createdAt) + ceilingMs,
      );
      if (until < now) doomed.add(sidecar.name);
      else if (!payloadProblem(sidecar, listed, local.get(sidecar.name))) {
        kept.push(sidecar);
        complete.add(sidecar.name);
      }
    } else if (parse.instance === instanceId && parse.name !== null) {
      if (time(parse.expiresAt) < now) doomed.add(parse.name);
    }
  }
  const scheduled = kept
    .filter((sidecar) => services.backupPurposeOf(sidecar.labels) === "scheduled")
    .sort(newestFirst);
  for (const sidecar of scheduled.slice(Math.max(0, input.keepOffHost))) doomed.add(sidecar.name);

  const deleteSidecars: string[] = [];
  const deletePayloads = new Set<string>();
  for (const name of doomed) {
    deleteSidecars.push(services.sidecarObjectName(instanceId, name));
    // Both variants: a copy whose sidecar write failed may have left the other.
    for (const encrypted of [true, false]) {
      const payload = services.payloadObjectName(instanceId, name, encrypted);
      if (listed.has(payload)) deletePayloads.add(payload);
    }
  }
  for (const object of objects) {
    const payload = payloadOf(instanceId, object.name);
    if (payload === null) continue;
    if (listed.has(services.sidecarObjectName(instanceId, payload.name))) {
      // A plaintext, short or unreadable pair proves neither variant is redundant.
      if (!payload.encrypted && complete.has(payload.name)) deletePayloads.add(object.name);
      continue;
    }
    if (now - time(object.lastModified) > ORPHAN_AGE_MS) deletePayloads.add(object.name);
  }
  const abortUploads = input.uploads
    .filter((upload) => mine(upload.name) && now - time(upload.initiated) > ORPHAN_AGE_MS)
    .map((upload) => ({ name: upload.name, uploadId: upload.uploadId }));
  return {
    deleteSidecars: deleteSidecars.sort(),
    deletePayloads: [...deletePayloads].sort(),
    abortUploads,
  };
}

function errorText(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text || "Target retention failed").slice(0, ERROR_MAX_LENGTH);
}

/** Stores the outcome of one retention run on `targetId`, replacing the one before. */
export async function recordTargetRun(
  run: { targetId: string; finishedAt: Date; ok: boolean; error: string | null },
  database: typeof db = db,
): Promise<void> {
  // A successful run keeps when the last one failed.
  const values = {
    finishedAt: run.finishedAt,
    ok: run.ok,
    error: run.error === null ? null : run.error.slice(0, ERROR_MAX_LENGTH),
    ...(run.ok ? {} : { lastFailedAt: run.finishedAt }),
  };
  await database
    .insert(backupTargetRun)
    .values({ targetId: run.targetId, ...values })
    .onConflictDoUpdate({ target: backupTargetRun.targetId, set: values });
}

export interface StoredTargetRun {
  targetId: string;
  finishedAt: string;
  ok: boolean;
  error: string | null;
  lastFailedAt: string | null;
}

/** Every stored retention run, one per target that has had one. */
export async function readTargetRuns(database: typeof db = db): Promise<StoredTargetRun[]> {
  const rows = await database
    .select({
      targetId: backupTargetRun.targetId,
      finishedAt: backupTargetRun.finishedAt,
      ok: backupTargetRun.ok,
      error: backupTargetRun.error,
      lastFailedAt: backupTargetRun.lastFailedAt,
    })
    .from(backupTargetRun);
  return rows.map((row) => ({
    targetId: row.targetId,
    finishedAt: row.finishedAt.toISOString(),
    ok: row.ok,
    error: row.error,
    lastFailedAt: row.lastFailedAt?.toISOString() ?? null,
  }));
}

/**
 * Lists this instance's objects, plans, deletes (sidecars before payloads,
 * then the stale uploads), and stores the run's result in `backup_target_run`.
 * A failed delete does not stop the others; the run then fails with the first
 * error. The listing is dropped either way. A target that is not set up
 * records no run: it has nothing to expire.
 */
export async function applyTargetRetention(
  target: { id: string; provider: BackupTargetProvider },
  input: TargetRetentionInput,
  signal: AbortSignal,
  options: {
    database?: typeof db;
    backups?: BackupInventory["backups"];
    expectedCopy?: BackupInventory["backups"][number];
  } = {},
): Promise<TargetRetentionPlan> {
  const record = (ok: boolean, error: string | null) =>
    recordTargetRun({ targetId: target.id, finishedAt: new Date(), ok, error }, options.database);
  try {
    const { provider } = target;
    const { objects, uploads } = await provider.list(`${input.instanceId}.`, signal);
    const sidecars = (await readTargetSidecars(provider, objects, signal)).map(
      (entry) => entry.parse,
    );
    // A copy must still be present and match the local snapshot before this
    // listing can justify replacing a previous scheduled backup.
    const expected = options.expectedCopy;
    if (expected) {
      const current = sidecars.find(
        (entry) =>
          entry.ok &&
          entry.sidecar.instance === input.instanceId &&
          entry.sidecar.name === expected.backupId,
      );
      if (
        !current?.ok ||
        !matchesCopy(expected, current.sidecar) ||
        payloadProblem(
          current.sidecar,
          new Map(objects.map((object) => [object.name, object.size])),
          expected,
        )
      )
        throw new Error(
          `Could not confirm a complete encrypted copy of ${expected.backupId} on ${target.id}`,
        );
    }
    const plan = planTargetRetention({
      ...input,
      backups: options.backups,
      sidecars,
      objects,
      uploads,
    });
    const failures: unknown[] = [];
    const attempt = async (run: () => Promise<void>) => {
      signal.throwIfAborted();
      try {
        await run();
      } catch (error) {
        failures.push(error);
      }
    };
    for (const name of plan.deleteSidecars) await attempt(() => provider.delete(name, signal));
    for (const name of plan.deletePayloads) await attempt(() => provider.delete(name, signal));
    for (const upload of plan.abortUploads)
      await attempt(() => provider.abortUpload(upload.name, upload.uploadId, signal));
    if (failures.length > 0) throw failures[0];
    await record(true, null);
    return plan;
  } catch (error) {
    if (!(error instanceof BackupTargetNotSetUp)) await record(false, errorText(error));
    throw error;
  } finally {
    invalidateTargetListing();
  }
}

export const UNKNOWN_INSTANCE_ID_MESSAGE =
  "The instance id is not known yet, so copies on the target cannot be named";
export const UNKNOWN_RETENTION_MESSAGE =
  "The backup retention is not known, so copies on the target cannot be expired";

/**
 * The instance id and retention the agent states in `backup.list`, or the
 * message saying which of them it does not state.
 */
export function targetNaming(
  inventory: Pick<BackupInventory, "instanceId" | "retentionDays">,
): { instanceId: string; retentionDays: number } | { refused: string } {
  if (inventory.instanceId === null) return { refused: UNKNOWN_INSTANCE_ID_MESSAGE };
  if (inventory.retentionDays === null) return { refused: UNKNOWN_RETENTION_MESSAGE };
  return { instanceId: inventory.instanceId, retentionDays: inventory.retentionDays };
}

/**
 * One run of the periodic task: nothing without an enabled target that is
 * set up, or while the agent's inventory cannot be read. A run the agent's
 * inventory cannot name or expire is stored as failed.
 */
export async function runTargetRetention(signal: AbortSignal): Promise<void> {
  const target = activeBackupTarget();
  if (!target || targetNotSetUp(target.provider)) return;
  const [inventory, settings] = await Promise.all([
    readBackupInventory({ maxAgeMs: 0 }),
    readBackupSettings(),
  ]);
  const naming = targetNaming(inventory);
  if ("refused" in naming) {
    await recordTargetRun({
      targetId: target.id,
      finishedAt: new Date(),
      ok: false,
      error: naming.refused,
    });
    throw new Error(naming.refused);
  }
  await applyTargetRetention(
    target,
    { ...naming, keepOffHost: settings.keepOffHost, now: new Date() },
    signal,
    { backups: inventory.backups },
  );
}

export function registerBackupsTargetRetention(): void {
  registerPeriodicTask({
    name: BACKUPS_TARGET_RETENTION_TASK,
    intervalMs: BACKUPS_TARGET_RETENTION_INTERVAL_MS,
    run: ({ signal }) => runTargetRetention(signal),
  });
}
