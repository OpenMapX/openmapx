import { lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { leaseStoreDirectory, openLeaseStore } from "@openmapx/core/build-artifacts";
import { services } from "@openmapx/core/server";
import { z } from "zod";
import {
  type ComposeContext,
  ctxFromRepo,
  dockerCompose,
  listRunningServices,
} from "./backup-common";
import { databaseClientExec } from "./database-session";
import { log } from "./output";
import { repoPaths } from "./paths";

type CreateInstance = (options: {
  name: string;
  labels: Record<string, string>;
}) => Promise<unknown>;
const labels = services.BACKUP_RESERVED_LABELS;
const attempt = z.object({
  id: z.uuid(),
  slot: z.iso.datetime({ precision: 3 }).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z$/),
});
type Attempt = z.infer<typeof attempt>;

/** One snapshot of the deployment file. A timer must never inherit policy from the login shell. */
function schedule(infraDir: string) {
  const file = services.readOwnedStateFile(join(infraDir, ".env"), 1024 * 1024);
  if (!file) throw Error("Scheduled backups require infra/docker/.env");
  const env = parseEnv(file.toString("utf8"));
  const enabled = env.BACKUPS_SCHEDULE_ENABLED?.trim() || "true";
  if (!["true", "false", "1", "0"].includes(enabled))
    throw Error("Invalid BACKUPS_SCHEDULE_ENABLED");
  const scheduleTime = env.BACKUPS_SCHEDULE_TIME?.trim() ?? "";
  if (!services.validBackupScheduleTime(scheduleTime)) throw Error("Invalid BACKUPS_SCHEDULE_TIME");
  return { scheduleEnabled: enabled === "1" || enabled === "true", scheduleTime };
}

type DiscoverServices = () => Promise<{ id: string }[]>;

async function hostBusy(infraDir: string, discover: DiscoverServices): Promise<boolean> {
  // The restore progress file still fences a rebuild between leased steps.
  try {
    services.assertNoRestoreInProgress(infraDir);
  } catch (error) {
    if (error instanceof services.RestoreInProgressError) return true;
    throw error;
  }
  if (services.openReleaseUpdate(infraDir)) return true;
  const store = openLeaseStore({ directory: leaseStoreDirectory(infraDir), purpose: "host-cli" });
  const leases = store.list();
  if (leases.length === 0) return false;
  if (
    leases.some(({ ownerKind }) =>
      [
        "configurationMaintenance.prepare",
        "release.apply",
        "release.finish",
        "release.revert",
        "backup.create",
        "backup.restore",
        "backup.restore-instance",
      ].includes(ownerKind),
    )
  )
    return true;
  // A stop or replacement of any backup source must finish before we spend a slot.
  const held = new Set(leases.flatMap((lease) => lease.targets));
  return (await discover()).some(({ id }) => held.has(id));
}

// Only UTC timestamps, derived names and UUIDs enter the fixed statements.
function literal(value: string) {
  if (!/^[\dA-Za-z.:+-]+$/.test(value)) throw Error("Invalid scheduled backup identifier");
  return `'${value}'`;
}

async function query(ctx: ComposeContext, sql: string): Promise<string> {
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
    throw Error(
      "Could not confirm scheduled backup status in the database. Run openmapx backup run-due again.",
    );
  }
}

const active = "status IN ('queued','running','cancel_pending')";
const ready = `NOT EXISTS (SELECT FROM public.restore_replay_pending)
    AND NOT EXISTS (SELECT FROM data_manager.configuration_fence WHERE status='prepared')`;

/** The store lock spans admission, the entire backup and its receipt. A receipt left running
 * by an earlier holder is evidence to inspect, never a request to execute. */
async function previousAttempt(ctx: ComposeContext): Promise<Attempt | null | "busy"> {
  const row = await query(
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

async function claim(ctx: ComposeContext, slot: string): Promise<Attempt | "busy" | "idle"> {
  const at = literal(slot);
  const result = await query(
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
      FROM due WHERE ${ready} AND NOT EXISTS (
        SELECT FROM public.admin_job WHERE ${active}
          AND type IN ('platform.apply','extension.install','extension.remove','backup.operation.run')
      )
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
  const id = await query(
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

export async function runDueBackup(
  rootDir: string,
  create: CreateInstance,
  discover: DiscoverServices,
  now = () => new Date(),
): Promise<"busy" | "idle" | "created" | "existing"> {
  const { infraDir } = repoPaths(rootDir);
  mkdirSync(join(infraDir, "backups"), { recursive: true, mode: 0o700 });
  try {
    return await services.withBackupStoreLock(
      infraDir,
      async () => {
        if (await hostBusy(infraDir, discover)) return "busy";
        const policy = schedule(infraDir);
        const ctx = ctxFromRepo(rootDir);
        if (!(await listRunningServices(ctx)).has(services.CORE_SERVICE_ID.postgis)) return "busy";
        const instanceId = services.readInstanceId(infraDir);
        if (!instanceId) throw Error("Render this instance before scheduling backups");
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
            log.warn(
              `Could not confirm the previous scheduled backup ${name}. Inspect it on the host.`,
            );
          }
          await finish(ctx, prior, found ? name : null);
        }
        const slot = services.mostRecentSlot({ ...policy, now: now(), instanceId });
        if (!slot) return "idle";
        const job = await claim(ctx, slot.toISOString());
        if (typeof job === "string") return job;
        const name = services.defaultBackupName(slot);
        let existing: boolean;
        try {
          existing = existingBackup(infraDir, instanceId, name);
          if (!existing)
            await create({ name, labels: { [labels.purpose]: "scheduled", [labels.job]: job.id } });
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
}
