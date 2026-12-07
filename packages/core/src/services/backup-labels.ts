import z from "zod/v4";

export const BACKUP_LABEL_KEY_PATTERN = /^[a-z0-9]+(\.[a-zA-Z0-9-]+)+$/;
export const BACKUP_LABEL_KEY_MAX_LENGTH = 128;
export const BACKUP_LABEL_VALUE_PATTERN = /^[\x20-\x7E]{1,256}$/;
export const BACKUP_MAX_LABELS = 32;

export const BACKUP_PURPOSES = [
  "manual",
  "scheduled",
  "pre-update",
  "pre-extension-update",
] as const;
export type BackupPurpose = (typeof BACKUP_PURPOSES)[number];

export const BACKUP_RESERVED_LABELS = {
  purpose: "openmapx.purpose",
  job: "openmapx.job",
  targetRelease: "openmapx.targetRelease",
  generation: "openmapx.generation",
  extension: "openmapx.extension",
} as const;

export const BACKUP_SCOPES = ["instance", "services"] as const;
export type BackupScope = (typeof BACKUP_SCOPES)[number];

export const backupLabelsSchema: z.ZodType<Record<string, string>> = z
  .record(
    z
      .string()
      .max(
        BACKUP_LABEL_KEY_MAX_LENGTH,
        `Backup label key must be at most ${BACKUP_LABEL_KEY_MAX_LENGTH} characters`,
      )
      .regex(BACKUP_LABEL_KEY_PATTERN, "Invalid backup label key"),
    z.string().regex(BACKUP_LABEL_VALUE_PATTERN, "Invalid backup label value"),
  )
  .refine(
    (labels) => Object.keys(labels).length <= BACKUP_MAX_LABELS,
    `At most ${BACKUP_MAX_LABELS} backup labels are allowed`,
  );

export function backupPurposeOf(labels: Readonly<Record<string, string>>): BackupPurpose {
  const value = Object.hasOwn(labels, BACKUP_RESERVED_LABELS.purpose)
    ? labels[BACKUP_RESERVED_LABELS.purpose]
    : undefined;
  return value !== undefined && (BACKUP_PURPOSES as readonly string[]).includes(value)
    ? (value as BackupPurpose)
    : "manual";
}
