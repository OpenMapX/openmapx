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
/**
 * Why a restore test did not run: `disk`, too little free space. `other` is
 * a cause this release does not know, which the agent may have recorded in a
 * later release.
 */
export const ADMIN_BACKUP_RESTORE_TEST_SKIPS = ["disk", "other"] as const;
const adminBackupRestoreTestCheckSchema = z.strictObject({
  at: adminTimestampSchema,
  ok: z.boolean(),
  durationMs: adminCountSchema,
  skipped: z.enum(ADMIN_BACKUP_RESTORE_TEST_SKIPS).nullable(),
});
/**
 * Why a restore test failed. `other` is a reason this release does not know,
 * which the agent may have recorded in a later release.
 */
export const ADMIN_BACKUP_RESTORE_TEST_REASONS = [
  "restore_failed",
  "image_missing",
  "docker_error",
  "digest_mismatch",
  "cancelled",
  "other",
] as const;
/**
 * One recorded restore test: the backup it tested, when it started, how long
 * it ran, and whether the platform dump loaded. `skipped: "disk"` means it did
 * not run for lack of free space, `skipped: "other"` for a cause this release
 * does not know. `message` is the agent's English note, such as why it failed
 * or that free space could not be measured. `reason` says why a failed test
 * failed; null for a passed or skipped test and for one recorded without a
 * reason.
 */
const adminBackupRestoreTestSchema = z.strictObject({
  at: adminTimestampSchema,
  backup: z.string(),
  ok: z.boolean(),
  durationMs: adminCountSchema,
  skipped: z.enum(ADMIN_BACKUP_RESTORE_TEST_SKIPS).nullable(),
  message: z.string().nullable(),
  reason: z.enum(ADMIN_BACKUP_RESTORE_TEST_REASONS).nullable(),
});
/** What a verification checks: every file's digest, or that the platform dump loads into a throwaway database. */
export const ADMIN_BACKUP_VERIFY_LEVELS = ["integrity", "restore"] as const;
/** Where a backup can be kept: the host's own store, or the off-host target. */
export const ADMIN_BACKUP_LOCATIONS = ["local", "target"] as const;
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
  foreign: z.boolean().optional(),
  incompatibleKeys: z.boolean().optional(),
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
  /**
   * Where the backup is kept: `local` for the host's store and `target` when
   * the off-host target lists this instance's copy of it. Absent from an
   * older API, which knew only the local store.
   */
  locations: z.array(z.enum(ADMIN_BACKUP_LOCATIONS)).optional(),
});
/**
 * How far the off-host target's listing got: `listed`, `pending` while the
 * first listing is still running (the page asks again), or `failed`.
 */
const adminBackupTargetListingStateSchema = z.enum(["listed", "pending", "failed"]);
/** One of this instance's copies on the off-host target, as its sidecar describes it. */
const adminBackupTargetCopySchema = z.strictObject({
  name: z.string(),
  createdAt: adminTimestampSchema,
  /** When the instance deletes the copy: its own expiry or its creation plus the current retention, whichever is earlier. */
  expiresAt: adminTimestampSchema,
  scope: z.string(),
  purpose: z.enum(BACKUP_PURPOSES),
  sizeBytes: adminCountSchema,
  encrypted: z.boolean(),
});
/** The enabled off-host target and this instance's copies on it. */
const adminBackupTargetCopiesSchema = z.strictObject({
  id: z.string(),
  /** The target's name for the administration and the privacy page, such as "S3 (Hetzner Object Storage)". */
  label: z.string(),
  state: adminBackupTargetListingStateSchema,
  /** Why the listing failed; null otherwise. */
  error: z.string().nullable(),
  /** Newest first; empty unless `state` is `listed`. */
  copies: z.array(adminBackupTargetCopySchema),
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
  /** The off-host target and this instance's copies on it; null while no target is enabled. */
  target: adminBackupTargetCopiesSchema.nullable(),
});
export const adminServiceBackupCreateSchema = z
  .strictObject({
    name: adminServiceBackupNameSchema.or(z.string().trim().length(0)).optional(),
    /** Back up only these services instead of the whole instance. */
    scope: z.strictObject({ serviceIds: adminServiceIdListSchema.min(1) }).optional(),
    /**
     * Copy the new backup to the off-host target once it exists. Refused
     * while no target is enabled; while another copy or a restore test runs,
     * the copy is left to the backup schedule, which copies the newest
     * instance backup.
     */
    copyOffHost: z.boolean().optional(),
  })
  .optional();
/** Which copies of a backup a delete removes; both when omitted. */
export const adminServiceBackupDeleteSchema = z
  .strictObject({
    locations: z
      .array(z.enum(ADMIN_BACKUP_LOCATIONS))
      .min(1)
      .max(ADMIN_BACKUP_LOCATIONS.length)
      .refine((locations) => new Set(locations).size === locations.length, {
        message: "A location is named twice",
      })
      .optional(),
  })
  .optional();
/** A verification to run now; `restore` loads the backup's platform dump into a throwaway database. */
export const adminServiceBackupVerifySchema = z.strictObject({
  level: z.enum(ADMIN_BACKUP_VERIFY_LEVELS),
});
/** What the Backups page shows about the off-host target. */
const adminBackupTargetStatusSchema = z.strictObject({
  id: z.string(),
  label: z.string(),
  /** The key prefix the target stores copies under, which the expiry rule must cover; null when the target does not say. */
  prefix: z.string().nullable(),
  state: adminBackupTargetListingStateSchema,
  /** Why the listing failed; null otherwise. */
  error: z.string().nullable(),
  /** This instance's copies on the target; null unless listed. */
  copyCount: adminCountSchema.nullable(),
  /** Whether the target's last check found the bucket's expiry rule, or could not read it. */
  lifecycleRule: z.enum(["present", "unchecked"]),
  /** Why the target's last check refused the bucket; copying stops until a check passes. Null when it did not refuse. */
  refusal: z.string().nullable(),
  /** The days after which the bucket's rule must expire copies: the retention plus one day; null while the retention is unknown. */
  expiryDays: z.number().int().positive().nullable(),
  /** Copies encrypted to a recipient that is no longer configured, and when the last of them expires; null when none or unknown. */
  copiesNeedingRemovedKey: z
    .strictObject({ count: z.number().int().positive(), until: adminTimestampSchema })
    .nullable(),
  /** Sidecars of this instance on the target that could not be read, with the reason. */
  unreadable: z.array(z.strictObject({ object: z.string(), reason: z.string() })),
  /** The newest finished copy a restart, an update or a handoff did not cut short. */
  lastCopy: z
    .strictObject({
      jobId: z.string(),
      name: z.string().nullable(),
      outcome: z.enum(["succeeded", "failed"]),
      at: adminTimestampSchema,
      error: z.string().nullable(),
    })
    .nullable(),
  /** The target's last retention run, from a copy or the six-hourly task. */
  lastRetention: z
    .strictObject({ at: adminTimestampSchema, ok: z.boolean(), error: z.string().nullable() })
    .nullable(),
});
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
  /** Whether the newest instance backup is test-restored once a week (`backups.verifyWeekly`). */
  verifyWeekly: z.boolean(),
  /**
   * The newest recorded restore test, whichever backup it tested; it outlives
   * that backup. Null when none is recorded or the store cannot be listed.
   */
  lastRestoreTest: adminBackupRestoreTestSchema.nullable(),
  /** The queued or running `backup.verify.run` job; null when none is. */
  verification: z
    .strictObject({
      jobId: z.string(),
      /** The backup it verifies; null when the job names none. */
      name: z.string().nullable(),
      level: z.enum(ADMIN_BACKUP_VERIFY_LEVELS).nullable(),
      status: z.enum(ACTIVE_JOB_STATUSES),
      startedAt: adminTimestampSchema.nullable(),
    })
    .nullable(),
  /** Backups that are not corrupt, and their size; null when the store cannot be listed. */
  count: adminCountSchema.nullable(),
  totalBytes: adminCountSchema.nullable(),
  /**
   * False when the operations agent cannot list the backup store: only the
   * schedule, the last run and the slot holder are known then.
   */
  inventoryAvailable: z.boolean(),
  /** When the newest backup with a copy on the off-host target was taken; null when none is listed. */
  newestOffHostCopyAt: adminTimestampSchema.nullable(),
  /**
   * Whether new copies and downloads are encrypted, from the recipients the
   * agent applies; null when unknown. `unsupported`: a recipient is of a kind
   * this release cannot encrypt to, or the kinds are mixed, so copies and
   * downloads are refused.
   */
  encryption: z.enum(["on", "off", "unsupported"]).nullable(),
  /** The enabled off-host target; null while none is enabled. */
  target: adminBackupTargetStatusSchema.nullable(),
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
export type AdminServiceBackupDelete = z.infer<typeof adminServiceBackupDeleteSchema>;
export type AdminServiceBackupVerify = z.infer<typeof adminServiceBackupVerifySchema>;
export type AdminBackupVerifyLevel = (typeof ADMIN_BACKUP_VERIFY_LEVELS)[number];
export type AdminBackupLocation = (typeof ADMIN_BACKUP_LOCATIONS)[number];
export type AdminBackupStatus = z.infer<typeof adminBackupStatusSchema>;
export type AdminServiceBackupRestore = z.infer<typeof adminServiceBackupRestoreSchema>;
