import z from "zod/v4";

/** The most backups the store, its inventories and a prune account for. */
export const BACKUP_INVENTORY_MAX_ENTRIES = 512;

/**
 * The most entries the backups directory may hold: every backup, the store
 * lock and its reclaim file, and sixteen import leftovers.
 */
export const BACKUP_STORE_MAX_ENTRIES = BACKUP_INVENTORY_MAX_ENTRIES + 18;

/** The most import leftovers the inventory names. */
export const BACKUP_INVENTORY_MAX_IMPORT_LEFTOVERS = 16;

/** The restore tests the check record keeps and the inventory carries, newest first. */
export const BACKUP_RESTORE_TESTS_MAX = 16;

/** The longest note a restore test records. */
export const BACKUP_RESTORE_TEST_MESSAGE_MAX_LENGTH = 256;

/**
 * Why a recorded restore test failed: the dump did not load, the PostgreSQL
 * image is missing, Docker could not run the throwaway database, the dump does
 * not match its manifest, or the test was cancelled. `other` stands for a
 * reason a later release added; every reader reads an unknown value as `other`.
 */
export const BACKUP_RESTORE_TEST_REASONS = [
  "restore_failed",
  "image_missing",
  "docker_error",
  "digest_mismatch",
  "cancelled",
  "other",
] as const;
export type BackupRestoreTestReason = (typeof BACKUP_RESTORE_TEST_REASONS)[number];

/** A read reason: absent (or null) stays absent, and a value this release does not know is `other`. */
export function readBackupRestoreTestReason(value: unknown): BackupRestoreTestReason | undefined {
  if (value === undefined || value === null) return undefined;
  return (BACKUP_RESTORE_TEST_REASONS as readonly unknown[]).includes(value)
    ? (value as BackupRestoreTestReason)
    : "other";
}

/** The reason as a reader takes it; see {@link readBackupRestoreTestReason}. */
export const receivedBackupRestoreTestReasonSchema = z
  .preprocess(readBackupRestoreTestReason, z.enum(BACKUP_RESTORE_TEST_REASONS).optional())
  .optional();

/**
 * Why a recorded restore test did not run: `disk`, too little free space.
 * `other` stands for a cause a later release added; every reader reads an
 * unknown value as `other`, so the test stays in the record as a skipped one.
 */
export const BACKUP_RESTORE_TEST_SKIPS = ["disk", "other"] as const;
export type BackupRestoreTestSkip = (typeof BACKUP_RESTORE_TEST_SKIPS)[number];

/** A read skip: a string this release does not know is `other`; anything else is read as it is. */
export function readBackupRestoreTestSkip(value: unknown): unknown {
  return typeof value === "string" &&
    !(BACKUP_RESTORE_TEST_SKIPS as readonly string[]).includes(value)
    ? "other"
    : value;
}

/** The skip as a reader takes it; see {@link readBackupRestoreTestSkip}. */
export const receivedBackupRestoreTestSkipSchema = z.preprocess(
  readBackupRestoreTestSkip,
  z.enum(BACKUP_RESTORE_TEST_SKIPS).nullable(),
);

/** A prune records at most this many problems. */
export const BACKUP_PRUNE_MAX_PROBLEMS = 16;

/**
 * A UTC time with at most millisecond precision, as `toISOString` writes it,
 * so a result's size budget holds for every value its schema accepts.
 */
export const backupTimestampSchema = z.iso
  .datetime()
  .refine((value) => /^[^.]*(?:\.\d{1,3})?Z$/.test(value), "At most millisecond precision");

const digest = z.string().regex(/^[a-f0-9]{64}$/),
  id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
  count = z.number().int().nonnegative().safe();
export const backupPruneProofSchema = z.strictObject({
  inventoryDigest: digest,
  policyRevision: digest,
  previewedAt: backupTimestampSchema,
  expiresAt: backupTimestampSchema,
  authenticator: digest,
});
export const backupPrunePreviewSchema = z.strictObject({
  proof: backupPruneProofSchema,
  cutoff: backupTimestampSchema,
  retentionDays: z.number().int().min(1).max(36500),
  policySource: z.enum(["host", "database"]),
  candidates: z
    .array(
      z.strictObject({
        backupId: id,
        createdAt: backupTimestampSchema,
        expiresAt: backupTimestampSchema,
        totalBytes: count,
        corrupt: z.boolean(),
      }),
    )
    .max(BACKUP_INVENTORY_MAX_ENTRIES),
  retainedCount: count,
  corruptBackups: z.array(id).max(BACKUP_INVENTORY_MAX_ENTRIES),
});
export const backupPruneResultSchema = z.strictObject({
  deleted: z.array(id).max(BACKUP_INVENTORY_MAX_ENTRIES),
  retainedCount: count,
  inventoryDigest: digest,
});
export type BackupPruneProof = z.infer<typeof backupPruneProofSchema>;
