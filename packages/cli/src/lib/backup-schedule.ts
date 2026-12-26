import { lstatSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { leaseStoreDirectory, openLeaseStore } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import {
  type ComposeContext,
  ctxFromRepo,
  dockerCompose,
  listReadyServices,
  stoppedDatabases,
} from "./backup-common";
import { preflightRestore } from "./backup-restore";
import { RestoreTestBusyError, withRestoreTestLock } from "./backup-restore-test";
import { forgetBackupService, readBackupService, recoverBackupServices } from "./backup-service";
import { databaseClientExec } from "./database-session";
import { recoverServiceLease } from "./host-effect";
import { log } from "./output";
import { repoPaths } from "./paths";

/** What a check changes on the host. No name or path reaches it from the command line. */
export interface DueBackupEffects {
  /** Takes the daily backup. It need not delete expired ones, since `prune` always follows. */
  create(options: {
    name: string;
    labels: Record<string, string>;
    retentionDays: number;
  }): Promise<unknown>;
  discover(): Promise<{ id: string; volumes: { mode: string }[] }[]>;
  /** Deletes one local backup. The caller holds the store lock. */
  remove(name: string): void;
  /** Deletes the expired local backups except those `reading` names. The caller holds the store lock. */
  prune(options: { retentionDays: number; reading: readonly (string | null)[] }): Promise<void>;
  /** Tests and records one backup, or returns null when interrupted. The caller holds the restore-test lock. */
  restoreTest(name: string): Promise<services.RestoreTestResult | null>;
}
const labels = services.BACKUP_RESERVED_LABELS;
const attempt = z.object({
  id: z.uuid(),
  slot: z.iso.datetime({ precision: 3 }).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/),
});
type Attempt = z.infer<typeof attempt>;

/** One snapshot of the deployment file. A timer must never inherit policy from the login shell. */
function schedule(infraDir: string) {
  const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  // An editor that rewrites the file empties it first. The defaults must not stand in for it.
  if (!file?.length) throw Error("Scheduled backups require settings in infra/docker/.env");
  const env = parseEnv(file.toString("utf8"));
  const on = (name: string) => {
    const value = env[name]?.trim() || "true";
    if (!["true", "false", "1", "0"].includes(value)) throw Error(`Invalid ${name}`);
    return value === "1" || value === "true";
  };
  const scheduleEnabled = on("BACKUPS_SCHEDULE_ENABLED");
  const scheduleTime = env.BACKUPS_SCHEDULE_TIME?.trim() ?? "";
  if (!services.validBackupScheduleTime(scheduleTime)) throw Error("Invalid BACKUPS_SCHEDULE_TIME");
  const keep = env.BACKUPS_KEEP_LOCAL?.trim() || "3";
  if (!/^[1-9]\d{0,3}$/.test(keep) || Number(keep) > 1000)
    throw Error("Invalid BACKUPS_KEEP_LOCAL");
  return {
    scheduleEnabled,
    scheduleTime,
    keepLocal: Number(keep),
    retentionDays: services.hostBackupRetentionDays(env),
    verifyWeekly: on("BACKUPS_VERIFY_WEEKLY"),
  };
}

type DiscoverServices = DueBackupEffects["discover"];
/** "deferred" is a due daily backup that waits for a stopped database. */
type DueBackupStatus = "busy" | "idle" | "deferred" | "created" | "existing";

/** Leases that stop every host timer: an update, a restore or a backup holds the host. */
const MAINTENANCE_LEASE_KINDS = [
  "configurationMaintenance.prepare",
  "release.apply",
  "release.finish",
  "release.revert",
  "backup.create",
  "backup.restore",
  "backup.restore-instance",
];

/** The host's current leases, or "busy" while a restore, an update or maintenance is open. */
export function hostLeases(
  infraDir: string,
  recovering?: string,
): "busy" | { targets: string[]; leaseId: string }[] {
  // The restore progress file still fences a rebuild between leased steps.
  try {
    services.assertNoRestoreInProgress(infraDir);
  } catch (error) {
    if (error instanceof services.RestoreInProgressError) return "busy";
    throw error;
  }
  if (services.openReleaseUpdate(infraDir)) return "busy";
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" });
  const leases = store.list();
  return leases.some(
    ({ ownerKind, leaseId }) =>
      MAINTENANCE_LEASE_KINDS.includes(ownerKind) &&
      !(ownerKind === "backup.create" && leaseId === recovering),
  )
    ? "busy"
    : leases;
}

/** Only the next store lock holder can resume an interrupted archive. The
 * health timer still sees the backup lease until the service is running. */
export async function recoverBackupUnderLock(infraDir: string) {
  const pending = readBackupService(infraDir);
  if (!pending) return true;
  if (hostLeases(infraDir, pending.leaseId) === "busy") return false;
  await recoverServiceLease(infraDir, pending.leaseId, pending.backup.services[0], () =>
    recoverBackupServices(ctxFromRepo(infraDir), pending),
  );
  forgetBackupService(infraDir);
  return true;
}

async function hostBusy(infraDir: string, discover: DiscoverServices): Promise<boolean> {
  if (services.extensionRecords(infraDir).some((record) => record.pending)) return true;
  if (!(await recoverBackupUnderLock(infraDir))) return true;
  const leases = hostLeases(infraDir);
  if (leases === "busy") return true;
  if (leases.length === 0) return false;
  // A stop or replacement of any backup source must finish before we spend a slot.
  const held = new Set(leases.flatMap((lease) => lease.targets));
  return (await discover()).some(({ id }) => held.has(id));
}

// Only UTC timestamps, derived names and UUIDs enter the fixed statements.
function literal(value: string) {
  if (!/^[\dA-Za-z.:+-]+$/.test(value)) throw Error("Invalid scheduled backup identifier");
  return `'${value}'`;
}

/** Runs fixed statements as the API database role, as Admin reads their rows. */
export async function apiDatabaseQuery(
  ctx: ComposeContext,
  sql: string,
  failure = "Could not confirm scheduled backup status in the database. Run openmapx backup run-due again.",
): Promise<string> {
  try {
    const output = await dockerCompose(
      ctx,
      [
        ...databaseClientExec(services.CORE_SERVICE_ID.postgis),
        "psql",
        "-X",
        "-w",
        "-qAt",
        "-U",
        services.API_DATABASE_ROLE,
        "-d",
        "openmapx",
        "-v",
        "ON_ERROR_STOP=1",
        "-c",
        `SET LOCAL search_path TO pg_catalog, pg_temp;
       SET LOCAL statement_timeout TO '10s';
       ${sql}`,
      ],
      { timeoutMs: 20_000 },
    );
    return output.trim();
  } catch {
    // psql may include the statement and database-controlled values in an error.
    throw Error(failure);
  }
}

const active = "status IN ('queued','running','cancel_pending')";
const ready = `NOT EXISTS (SELECT FROM public.restore_replay_pending)
    AND NOT EXISTS (SELECT FROM data_manager.configuration_fence WHERE status='prepared')`;

/** The store lock spans admission, the entire backup and its receipt. A receipt left running
 * by an earlier holder is evidence to inspect, never a request to execute. */
async function previousAttempt(ctx: ComposeContext): Promise<Attempt | null | "busy"> {
  const row = await apiDatabaseQuery(
    ctx,
    `SELECT CASE WHEN ${ready} THEN COALESCE((
    SELECT json_build_object('id',id,'slot',left(payload->>'slot',25))::text
    FROM public.admin_job WHERE type='backup.schedule.run' AND ${active}
  ),'null') ELSE 'busy' END`,
  );
  if (row === "busy") return row;
  const previous = attempt.nullable().safeParse(JSON.parse(row));
  if (!previous.success) throw Error("Invalid previous scheduled backup record");
  return previous.data;
}

/** Claims a due slot. Without `databasesRunning` a due slot stays free and reads "busy". */
async function claim(
  ctx: ComposeContext,
  slot: string,
  databasesRunning: boolean,
): Promise<Attempt | "busy" | "idle"> {
  const at = literal(slot);
  const result = await apiDatabaseQuery(
    ctx,
    `
    WITH due AS (
      SELECT 1 WHERE NOT EXISTS (
        SELECT FROM public.attention_observation WHERE key='backup-schedule-origin' AND since > ${at}::timestamptz
      ) AND NOT EXISTS (
        SELECT FROM public.admin_job WHERE type='backup.schedule.run'
          AND (payload->>'slot'=${at} OR started_at >= ${at}::timestamptz)
      )
    ), claimed AS (
      INSERT INTO public.admin_job(type,status,payload,started_at)
      SELECT 'backup.schedule.run','running',jsonb_build_object('slot',${at}::text),now()
      FROM due WHERE ${databasesRunning ? ready : "false"}
      ON CONFLICT DO NOTHING RETURNING id
    )
    SELECT COALESCE((SELECT id::text FROM claimed), CASE WHEN EXISTS(SELECT FROM due) THEN 'busy' ELSE 'idle' END)`,
  );
  if (result === "busy" || result === "idle") return result;
  if (!z.uuid().safeParse(result).success) throw Error("Invalid scheduled backup acknowledgement");
  return { id: result, slot };
}

async function finish(ctx: ComposeContext, job: Attempt, name: string | null) {
  const outcome = name
    ? `status='succeeded', result=jsonb_build_object('backupId',${literal(name)}::text,'slot',${literal(job.slot)}::text)`
    : "status='failed', error='Scheduled backup failed or was interrupted. Check the host backup log and store.'";
  const id = await apiDatabaseQuery(
    ctx,
    `UPDATE public.admin_job SET ${outcome}, finished_at=now()
    WHERE id=${literal(job.id)} AND type='backup.schedule.run' AND ${active}
      AND payload->>'slot'=${literal(job.slot)} RETURNING id`,
  );
  if (id !== job.id) throw Error("Could not confirm the scheduled backup result");
}

/** After a database restore a completed slot may exist on disk without its row.
 * Never overwrite even an unusable entry. A lost acknowledgement additionally
 * requires the manifest to identify this exact host attempt. */
function existingBackup(
  infraDir: string,
  instanceId: string,
  name: string,
  jobId?: string,
): boolean {
  const path = join(infraDir, "backups", name);
  if (!lstatSync(path, { throwIfNoEntry: false })) return false;
  const { manifest, members } = services.openPortableSource(path);
  const owner = services.backupOwnership(
    manifest,
    instanceId,
    services.readBackupKeyFingerprints(infraDir),
  );
  const usable =
    manifest.name === name &&
    !owner.foreign &&
    !owner.incompatibleKeys &&
    manifest.scope === "instance" &&
    !services.fullRestoreRefusal(manifest) &&
    services.checksFor(services.readBackupChecks(infraDir), manifest)?.integrity?.ok !== false &&
    members.every(({ file, sizeBytes }) => {
      const stat = lstatSync(join(path, file));
      return stat.isFile() && stat.nlink === 1 && stat.size === sizeBytes;
    });
  if (!usable)
    throw Error(`The entry ${name} is not a usable instance backup. Inspect it on the host.`);
  return (
    jobId === undefined ||
    (manifest.labels[labels.job] === jobId &&
      services.backupPurposeOf(manifest.labels) === "scheduled")
  );
}

const adminWorkSchema = z.object({ reading: z.array(z.string().nullable()) });

/** Admin work that changes the store or the instance, and the backups an off-host copy reads. */
async function adminWork(ctx: ComposeContext) {
  return adminWorkSchema.parse(
    JSON.parse(
      await apiDatabaseQuery(
        ctx,
        `SELECT json_build_object(
      'reading', COALESCE((SELECT json_agg(payload->>'name') FROM public.admin_job WHERE ${active}
        AND type='backup.copy.run'), '[]'::json))::text`,
      ),
    ),
  );
}

/**
 * Every backup in the store that a full restore reads. Any other entry is never counted or
 * deleted, nor is one whose check fails for a moment: leaving a backup out only keeps more.
 */
function localBackups(infraDir: string, instanceId: string) {
  const root = join(infraDir, "backups");
  const keys = services.readBackupKeyFingerprints(infraDir);
  const checks = services.readBackupChecks(infraDir);
  return readdirSync(root).flatMap((name) => {
    try {
      const { manifest, members } = services.openPortableSource(join(root, name));
      if (manifest.name !== name) return [];
      const { versionError } = preflightRestore(infraDir, { backupId: name });
      const owner = services.backupOwnership(manifest, instanceId, keys);
      const complete = members.every(({ file, sizeBytes }) => {
        const stat = lstatSync(join(root, name, file), { throwIfNoEntry: false });
        return stat?.isFile() && stat.nlink === 1 && stat.size === sizeBytes;
      });
      return [
        {
          name,
          createdAt: manifest.createdAt,
          purpose: services.backupPurposeOf(manifest.labels),
          extensionId: Object.hasOwn(manifest.labels, labels.extension)
            ? (manifest.labels[labels.extension] ?? null)
            : null,
          foreign: owner.foreign || owner.incompatibleKeys,
          // A backup that the running release refuses must not displace one that it restores.
          corrupt:
            !complete ||
            versionError !== undefined ||
            services.checksFor(checks, manifest)?.integrity?.ok === false,
          scope: manifest.scope,
        },
      ];
    } catch {
      return [];
    }
  });
}

const UNFINISHED_TEST = "The test stopped before it produced a result. Check the host backup log.";

/**
 * One restore test per ISO week. Any recorded result settles the week, also a
 * failed or skipped one. A test that stopped without a result is tried once
 * more; after two the week is left alone.
 */
function restoreTestDue(tests: readonly services.RestoreTestResult[], now: Date): boolean {
  const weekStart = services.isoWeekStart(now).getTime();
  const week = tests.filter(({ at }) => Date.parse(at) >= weekStart);
  return (
    week.length < 2 &&
    week.every((test) => !test.ok && test.skipped === null && test.reason === "other")
  );
}

/** The restore-test lock spans the decision and the test, so competing checks run one test. */
async function weeklyRestoreTest(
  infraDir: string,
  name: string,
  host: DueBackupEffects,
  now: () => Date,
): Promise<void> {
  const due = () => restoreTestDue(services.readBackupChecks(infraDir).restoreTests, now());
  // Most checks find the week settled and leave the lock to a restore.
  if (!due()) return;
  try {
    await withRestoreTestLock(infraDir, async () => {
      if (!due()) return;
      const startedAt = now();
      try {
        const result = await host.restoreTest(name);
        if (result && !result.ok)
          log.warn(
            `The weekly restore test of ${name} ${result.skipped ? "was skipped" : "failed"}: ${result.message ?? ""}`,
          );
      } catch (error) {
        log.warn(`The weekly restore test of ${name} stopped: ${(error as Error).message}`);
        await services.updateBackupChecks(infraDir, (record) => {
          record.restoreTests.unshift({
            at: startedAt.toISOString(),
            backup: name,
            ok: false,
            durationMs: Math.max(0, now().getTime() - startedAt.getTime()),
            skipped: null,
            message: UNFINISHED_TEST,
            reason: "other",
          });
        });
      }
    });
  } catch (error) {
    // A restore or a manual test holds the lock. The next check decides again.
    if (!(error instanceof RestoreTestBusyError)) throw error;
  }
}

async function dailyBackup(
  infraDir: string,
  ctx: ComposeContext,
  instanceId: string,
  policy: ReturnType<typeof schedule>,
  ready: ReadonlySet<string>,
  { create, discover }: Pick<DueBackupEffects, "create" | "discover">,
  now: Date,
): Promise<DueBackupStatus> {
  const prior = await previousAttempt(ctx);
  if (prior === "busy") return "busy";
  if (prior) {
    const name = services.defaultBackupName(new Date(prior.slot));
    let found = false;
    try {
      found = existingBackup(infraDir, instanceId, name, prior.id);
    } catch {
      // A killed writer can leave a partial directory. Preserve it for
      // inspection without preventing the next, distinct daily slot.
      log.warn(`Could not confirm the previous scheduled backup ${name}. Inspect it on the host.`);
    }
    await finish(ctx, prior, found ? name : null);
  }
  const slot = services.mostRecentSlot({ ...policy, now, instanceId });
  if (!slot) return "idle";
  const stopped = stoppedDatabases(await discover(), ready);
  const job = await claim(ctx, slot.toISOString(), stopped.length === 0);
  if (job === "busy" && stopped.length > 0) {
    log.warn(
      `Daily backup deferred: ${stopped.join(", ")} not running. Run openmapx services start ${stopped.join(" ")}.`,
    );
    return "deferred";
  }
  if (typeof job === "string") return job;
  const name = services.defaultBackupName(slot);
  let existing: boolean;
  try {
    existing = existingBackup(infraDir, instanceId, name);
    if (!existing)
      await create({
        name,
        labels: { [labels.purpose]: "scheduled", [labels.job]: job.id },
        retentionDays: policy.retentionDays,
      });
  } catch (error) {
    try {
      await finish(ctx, job, null);
    } catch {
      // The next check reconciles the running row. Preserve the writer's
      // error, including the exit status for an interrupted backup.
      log.warn("Could not record the failure. Run openmapx backup run-due again.");
    }
    throw error;
  }
  await finish(ctx, job, name);
  return existing ? "existing" : "created";
}

/** Deletes expired local backups except the ones an off-host copy reads, whose names it returns. */
async function pruneExpired(
  ctx: ComposeContext,
  { retentionDays }: ReturnType<typeof schedule>,
  prune: DueBackupEffects["prune"],
) {
  const { reading } = await adminWork(ctx);
  await prune({ retentionDays, reading });
  return reading;
}

/**
 * One check of the host timer: the due daily backup, then the retention of
 * local backups, all under the store lock, then the weekly restore test under
 * its own lock. Anything busy defers the whole check to the next one.
 */
export async function runDueBackup(
  rootDir: string,
  host: DueBackupEffects,
  now = () => new Date(),
): Promise<DueBackupStatus> {
  const { infraDir } = repoPaths(rootDir);
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  let checked: { status: DueBackupStatus; test?: string };
  try {
    checked = await services.withBackupStoreLock(
      infraDir,
      async () => {
        const busy = { status: "busy" as const };
        if (await hostBusy(infraDir, host.discover)) return busy;
        const policy = schedule(infraDir);
        const ctx = ctxFromRepo(rootDir);
        const ready = await listReadyServices(ctx);
        if (!ready.has(services.CORE_SERVICE_ID.postgis)) return busy;
        const instanceId = services.readInstanceId(infraDir);
        if (!instanceId) throw Error("Render this instance before scheduling backups");
        const prune = () => pruneExpired(ctx, policy, host.prune);
        let daily: DueBackupStatus;
        try {
          daily = await dailyBackup(infraDir, ctx, instanceId, policy, ready, host, now());
        } catch (error) {
          // Expired backups can be what fills the disk, so a failure must not keep them.
          // The local count waits for a check that works.
          await prune().catch((problem: unknown) =>
            log.warn(`Could not delete expired backups: ${(problem as Error).message}`),
          );
          throw error;
        }
        if (daily === "busy") return busy;
        const reading = await prune();
        const backups = localBackups(infraDir, instanceId);
        // An open update defers the whole check, so none names a backup to keep here.
        for (const name of services.planLocalCountRetention({
          backups,
          keepLocal: policy.keepLocal,
        })) {
          if (reading.includes(name)) continue;
          try {
            host.remove(name);
          } catch {
            log.warn(
              `Could not delete backup ${name} beyond the local count. The next check tries again.`,
            );
          }
        }
        if (!policy.verifyWeekly || reading.length > 0) return { status: daily };
        const newest = backups
          .filter(
            (backup) =>
              backup.scope === "instance" &&
              !backup.foreign &&
              !backup.corrupt &&
              !Number.isNaN(Date.parse(backup.createdAt)),
          )
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0];
        return { status: daily, test: newest?.name };
      },
      undefined,
      0,
    );
  } catch (error) {
    if (
      error instanceof services.LockBusyError &&
      (error.path === services.backupStoreLockPath(infraDir) ||
        error.path === `${services.backupStoreLockPath(infraDir)}.reclaim`)
    )
      return "busy";
    throw error;
  }
  if (checked.test !== undefined) await weeklyRestoreTest(infraDir, checked.test, host, now);
  return checked.status;
}
