import z from "zod/v4";
import { ACTIVE_JOB_STATUSES, BACKUP_JOB_TYPES } from "../../../jobs/vocabulary";
import { dataInspectionResultSchema } from "../../../ops/data-inventory-records";
import { BACKUP_PURPOSES } from "../../../services/backup-labels";
import { adminCountSchema, adminTimestampSchema } from "../admin";
import { adminServiceIdListSchema } from "./common";

export const adminServiceDataQuerySchema = z.strictObject({
  osmLimit: z.coerce.number().int().min(1).max(500).optional(),
  osmOffset: z.coerce.number().int().min(0).max(1000000).optional(),
});
export const adminServiceDataSchema = dataInspectionResultSchema.extend({
  /**
   * How current the OSM extract on disk is, from its header as data-manager
   * recorded it; absent when the file names no time or data-manager has none.
   */
  osmExtract: z
    .strictObject({
      timestamp: adminTimestampSchema,
      replicationUrl: z
        .url({ protocol: /^https$/ })
        .max(2048)
        .optional(),
    })
    .optional(),
  fetchedAt: adminTimestampSchema,
});
export const adminServiceSelectionSchema = z.strictObject({
  source: z.enum(["env", "file", "default"]),
  selectedRoots: z.array(z.string()),
  requestedIds: z.array(z.string()),
  effectiveIds: z.array(z.string()),
  warnings: z.array(z.string()),
  missingIds: z.array(z.string()),
  envVarName: z.string(),
  envVarValue: z.string().nullable(),
  selectionFilePath: z.string(),
});
export const adminServiceSelectionSetSchema = z.strictObject({
  selectedRoots: adminServiceIdListSchema,
});
export const adminServiceSelectionUpdatedSchema = z.strictObject({
  ok: z.literal(true),
  revisionId: z.string(),
  summary: adminServiceSelectionSchema,
});
export const adminServiceBackupNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
export const adminServiceBackupParamsSchema = z.strictObject({
  name: adminServiceBackupNameSchema,
});
/** Where a download whose sign-in is not recent sends the browser: the sign-in-again page, which returns to the Backups page. */
export const ADMIN_BACKUP_DOWNLOAD_FRESH_SIGN_IN_LOCATION =
  "/auth/confirm?return=%2Fadmin%2Fsystem%2Fbackups";
/** A backup's portable file, `<name>.omxbackup`, or `<name>.omxbackup.age` when it is encrypted. */
export const adminBackupDownloadHeadersSchema = z.object({
  "content-type": z.literal("application/octet-stream"),
  "content-length": z.string().regex(/^(0|[1-9][0-9]*)$/),
  "content-disposition": z
    .string()
    .regex(/^attachment; filename="[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}\.omxbackup(\.age)?"$/),
  "cache-control": z.literal("no-store"),
  "x-content-type-options": z.literal("nosniff"),
});
export const adminBackupDownloadRedirectHeadersSchema = z.object({
  location: z.literal(ADMIN_BACKUP_DOWNLOAD_FRESH_SIGN_IN_LOCATION),
});
const adminBackupIntegrityCheckSchema = z.strictObject({
  at: adminTimestampSchema,
  ok: z.boolean(),
});
const adminBackupRestoreTestCheckSchema = z.strictObject({
  at: adminTimestampSchema,
  ok: z.boolean(),
  durationMs: adminCountSchema,
  skipped: z.enum(["disk"]).nullable(),
});
/**
 * One entry of the backup store. A corrupt entry (no readable manifest, an
 * unsafe entry under a backup's name, or a missing component file) carries
 * only its name, its counts and its reason; every other entry carries all
 * fields from `purpose` to `extensions`.
 */
export const adminServiceBackupSchema = z.strictObject({
  name: z.string(),
  createdAt: adminTimestampSchema,
  expiresAt: adminTimestampSchema.optional(),
  /** The release the installation had applied when the backup was taken; null when it pinned none. */
  release: z.string().nullable().optional(),
  /** Why the backup was taken, from its `openmapx.purpose` label; `manual` when it carries none. */
  purpose: z.enum(BACKUP_PURPOSES).optional(),
  /** `instance` for a whole instance, `services` for the services it names. */
  scope: z.string().optional(),
  labels: z.record(z.string(), z.string()).optional(),
  /** The backup's files in the manifest's order. */
  components: z
    .array(
      z.strictObject({
        kind: z.string(),
        serviceId: z.string().optional(),
        volumeId: z.string().optional(),
        sizeBytes: adminCountSchema,
      }),
    )
    .optional(),
  /** The checks recorded for exactly these files; null where none is. */
  checks: z
    .strictObject({
      integrity: adminBackupIntegrityCheckSchema.nullable(),
      restoreTest: adminBackupRestoreTestCheckSchema.nullable(),
    })
    .optional(),
  /** Whether this release can restore the whole backup. */
  restorable: z.boolean().optional(),
  /** The extensions an instance backup recorded. */
  extensions: z.array(z.strictObject({ id: z.string(), version: z.string() })).optional(),
  serviceCount: adminCountSchema,
  volumeCount: adminCountSchema,
  totalBytes: adminCountSchema,
  corrupt: z.literal(true).optional(),
  corruptReason: z
    .enum(["missing_manifest", "invalid_manifest", "unsafe_entry", "missing_file"])
    .optional(),
});
export const adminServiceBackupsSchema = z.strictObject({
  backups: z.array(adminServiceBackupSchema),
  /** English diagnostics for logs and scripts; clients show {@link invalidEntryCount} instead. */
  warnings: z.array(z.string()),
  /** Store entries that could not be validated, corrupt listed backups included. */
  invalidEntryCount: z.number().int().nonnegative(),
  root: z.literal("ops-agent-managed"),
  /** Directories an interrupted import left; the next prune removes them. */
  importLeftovers: z.array(z.string()),
  /** The retention the operations agent applies; null when it cannot read the platform configuration. */
  retentionDays: z.number().int().positive().nullable(),
});
export const adminServiceBackupCreateSchema = z
  .strictObject({
    name: adminServiceBackupNameSchema.or(z.string().trim().length(0)).optional(),
    /** Back up only these services instead of the whole instance. */
    scope: z.strictObject({ serviceIds: adminServiceIdListSchema.min(1) }).optional(),
  })
  .optional();
/** What the Backups page shows above the list. */
export const adminBackupStatusSchema = z.strictObject({
  /** When the newest backup that is not corrupt was taken. */
  lastSucceededAt: adminTimestampSchema.nullable(),
  /** When the newest restorable instance backup was taken. */
  lastInstanceBackupAt: adminTimestampSchema.nullable(),
  /** When the newest failed scheduled run or manual create ended. */
  lastFailedAt: adminTimestampSchema.nullable(),
  /** The newest scheduled run or manual create that ended or waits for recovery. */
  lastRun: z
    .strictObject({
      jobId: z.string(),
      type: z.enum(["backup.schedule.run", "backup.operation.run"]),
      outcome: z.enum(["succeeded", "failed", "recovery_required"]),
      at: adminTimestampSchema,
    })
    .nullable(),
  scheduleEnabled: z.boolean(),
  /** The configured UTC time of the daily backup; empty for the instance's default slot. */
  scheduleTime: z.string(),
  /** The next scheduled backup; null while the schedule is off. */
  nextScheduledAt: adminTimestampSchema.nullable(),
  /** The filesystem holding the backups; on a one-disk host the shared one. */
  backupsFilesystem: z
    .strictObject({
      freeBytes: adminCountSchema,
      totalBytes: adminCountSchema,
      level: z.enum(["ok", "warning", "critical"]),
    })
    .nullable(),
  /** The operations agent's last ceiling prune. */
  lastPrune: z
    .strictObject({
      at: adminTimestampSchema,
      ok: z.boolean(),
      problems: z.array(z.string()).optional(),
    })
    .nullable(),
  /** Set while no instance backup has succeeded for 48 hours with the schedule on. */
  stale: z
    .strictObject({
      severity: z.enum(["warning", "critical"]),
      since: adminTimestampSchema,
    })
    .nullable(),
  /** The backup job that holds the backup slot now. */
  slotHolder: z
    .strictObject({
      jobId: z.string(),
      type: z.enum(BACKUP_JOB_TYPES),
      operation: z.string().nullable(),
      status: z.enum(ACTIVE_JOB_STATUSES),
      startedAt: adminTimestampSchema.nullable(),
    })
    .nullable(),
  /** Whether a restore test runs now; null when the store cannot be listed. */
  verifying: z.boolean().nullable(),
  /** Backups that are not corrupt, and their size; null when the store cannot be listed. */
  count: adminCountSchema.nullable(),
  totalBytes: adminCountSchema.nullable(),
  /**
   * False when the operations agent cannot list the backup store: only the
   * schedule, the last run and the slot holder are known then.
   */
  inventoryAvailable: z.boolean(),
});
export const adminServiceBackupRestoreSchema = z
  .strictObject({
    serviceIds: adminServiceIdListSchema.optional(),
    stopRunning: z.boolean().optional(),
  })
  .optional();

export type AdminServiceData = z.infer<typeof adminServiceDataSchema>;
export type AdminServiceSelection = z.infer<typeof adminServiceSelectionSchema>;
export type AdminServiceSelectionSet = z.infer<typeof adminServiceSelectionSetSchema>;
export type AdminServiceSelectionUpdated = z.infer<typeof adminServiceSelectionUpdatedSchema>;
export type AdminServiceBackup = z.infer<typeof adminServiceBackupSchema>;
export type AdminServiceBackups = z.infer<typeof adminServiceBackupsSchema>;
export type AdminServiceBackupCreate = z.infer<typeof adminServiceBackupCreateSchema>;
export type AdminBackupStatus = z.infer<typeof adminBackupStatusSchema>;
export type AdminServiceBackupRestore = z.infer<typeof adminServiceBackupRestoreSchema>;
