import z from "zod/v4";

export const FILESYSTEM_IDS = ["data", "backups", "state", "docker"] as const;
export type FilesystemId = (typeof FILESYSTEM_IDS)[number];

export const STORAGE_LEVELS = ["ok", "warning", "critical"] as const;
export type StorageLevel = (typeof STORAGE_LEVELS)[number];

export interface FilesystemStatus {
  id: FilesystemId;
  totalBytes: number;
  freeBytes: number;
  totalInodes: number | null;
  freeInodes: number | null;
  sharedWith: FilesystemId[];
  level: StorageLevel;
}

export interface StorageStatus {
  measuredAt: string;
  filesystems: FilesystemStatus[];
}

export interface Unavailable {
  unavailable: string;
}

export interface StorageThresholds {
  warningFreeBytes: number;
  criticalFreeBytes: number;
  warningFreeInodes: number | null;
  criticalFreeInodes: number | null;
}

const GIB = 2 ** 30;
const WARNING_FREE_BYTES_CAP = 50 * GIB;
const CRITICAL_FREE_BYTES_CAP = 10 * GIB;

const nonNegativeInt = z.number().int().nonnegative().safe();
const filesystemIdSchema = z.enum(FILESYSTEM_IDS);

const filesystemStatusSchema = z.strictObject({
  id: filesystemIdSchema,
  totalBytes: nonNegativeInt,
  freeBytes: nonNegativeInt,
  totalInodes: nonNegativeInt.nullable(),
  freeInodes: nonNegativeInt.nullable(),
  sharedWith: z.array(filesystemIdSchema).max(FILESYSTEM_IDS.length),
  level: z.enum(STORAGE_LEVELS),
}) satisfies z.ZodType<FilesystemStatus>;

export const storageStatusSchema = z.strictObject({
  measuredAt: z.iso.datetime(),
  filesystems: z.array(filesystemStatusSchema).max(FILESYSTEM_IDS.length),
}) satisfies z.ZodType<StorageStatus>;

export const unavailableSchema = z.strictObject({
  unavailable: z.string().min(1).max(64),
}) satisfies z.ZodType<Unavailable>;

export function storageThresholds(
  fs: Pick<FilesystemStatus, "totalBytes" | "totalInodes">,
): StorageThresholds {
  return {
    warningFreeBytes: Math.min(Math.floor(fs.totalBytes * 0.1), WARNING_FREE_BYTES_CAP),
    criticalFreeBytes: Math.min(Math.floor(fs.totalBytes * 0.03), CRITICAL_FREE_BYTES_CAP),
    warningFreeInodes: fs.totalInodes !== null ? Math.floor(fs.totalInodes * 0.1) : null,
    criticalFreeInodes: fs.totalInodes !== null ? Math.floor(fs.totalInodes * 0.03) : null,
  };
}

export function storageLevel(
  fs: Pick<FilesystemStatus, "totalBytes" | "freeBytes" | "totalInodes" | "freeInodes">,
): StorageLevel {
  const thresholds = storageThresholds(fs);
  const checkBytes = fs.totalBytes > 0;
  const checkInodes = fs.totalInodes !== null && fs.totalInodes > 0 && fs.freeInodes !== null;

  if (
    (checkBytes && fs.freeBytes < thresholds.criticalFreeBytes) ||
    (checkInodes &&
      thresholds.criticalFreeInodes !== null &&
      fs.freeInodes !== null &&
      fs.freeInodes < thresholds.criticalFreeInodes)
  ) {
    return "critical";
  }

  if (
    (checkBytes && fs.freeBytes < thresholds.warningFreeBytes) ||
    (checkInodes &&
      thresholds.warningFreeInodes !== null &&
      fs.freeInodes !== null &&
      fs.freeInodes < thresholds.warningFreeInodes)
  ) {
    return "warning";
  }

  return "ok";
}

export function filesystemFor(
  status: StorageStatus,
  id: FilesystemId,
): FilesystemStatus | undefined {
  return status.filesystems.find((entry) => entry.id === id || entry.sharedWith.includes(id));
}
