import { z } from "zod";
import { offlineMapPackageManifestSchema } from "../offline/offlinePackage";

/**
 * Wire bounds and identifier schemas for the native offline archive store.
 *
 * Mirrors `nativeIntake.ts`: 24 KiB binary chunks (exact 32 KiB base64 strings)
 * and closed, validated identifiers so no raw page input ever becomes a path
 * component on the native filesystem.
 */
export const ARCHIVE_CHUNK_BYTES = 24_576;
export const MAX_ARCHIVE_BASE64_LENGTH = 32_768;
export const MAX_ARCHIVE_RECORDS = 256;
export const MAX_ARCHIVE_BYTES = 16 * 1024 * 1024 * 1024;
export const MAX_GLYPH_ASSET_BYTES = 4 * 1024 * 1024;

export const ARCHIVE_ERROR_CODES = [
  "invalid-data",
  "not-found",
  "checksum-mismatch",
  "size-mismatch",
  "quota-exceeded",
  "archive-limit",
  "io-error",
  "unavailable",
] as const;

export type ArchiveErrorCode = (typeof ARCHIVE_ERROR_CODES)[number];

const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const archivePackageIdSchema = z.string().regex(/^omp2-[0-9a-f]{64}$/);
export const archiveSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const archiveStageSchema = z.enum(["partial", "ready"]);
export const archiveGlyphVersionSchema = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/);
export const archiveBase64Schema = z
  .string()
  .max(MAX_ARCHIVE_BASE64_LENGTH)
  .regex(/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/);

export type ArchiveStage = z.infer<typeof archiveStageSchema>;

const archiveLocalStatusSchema = z.enum([
  "queued",
  "preparing",
  "downloading",
  "paused",
  "verifying",
  "ready",
  "error",
  "deleting",
]);

export const archivePackageRecordSchema = z
  .object({
    id: archivePackageIdSchema,
    name: z.string().max(256),
    manifest: offlineMapPackageManifestSchema,
    status: archiveLocalStatusSchema,
    bytesReceived: safeInteger.max(MAX_ARCHIVE_BYTES),
    bytesTotal: safeInteger.max(MAX_ARCHIVE_BYTES),
    verifiedPrefixBytes: safeInteger.max(MAX_ARCHIVE_BYTES),
    createdAt: safeInteger,
    updatedAt: safeInteger,
    downloadedAt: safeInteger.optional(),
    lastError: z
      .object({
        code: z.string().min(1).max(128),
        message: z.string().min(1).max(1024),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((record) => record.id === record.manifest.packageId, {
    message: "offline package record id mismatch",
  });

export type ArchivePackageRecord = z.infer<typeof archivePackageRecordSchema>;

const measuredBytes = safeInteger.max(MAX_ARCHIVE_BYTES).nullable();

export const archiveUnavailableSchema = z.strictObject({
  packageId: archivePackageIdSchema,
  state: z.enum(["unsupported", "unreadable", "orphaned"]),
  readyBytes: measuredBytes,
  partialBytes: measuredBytes,
});

export type ArchiveUnavailable = z.infer<typeof archiveUnavailableSchema>;

export const archiveStoredSchema = z.strictObject({
  record: archivePackageRecordSchema,
  readyBytes: measuredBytes,
  partialBytes: measuredBytes,
});

export const archiveRecordEntrySchema = z.union([archiveStoredSchema, archiveUnavailableSchema]);

export type ArchiveRecordEntry = z.infer<typeof archiveRecordEntrySchema>;

export const archiveChunkSchema = z
  .object({
    offset: safeInteger.max(MAX_ARCHIVE_BYTES),
    data: archiveBase64Schema,
    byteLength: z.number().int().min(0).max(ARCHIVE_CHUNK_BYTES),
    eof: z.boolean(),
  })
  .strict()
  .refine((chunk) => decodedBase64ByteLength(chunk.data) === chunk.byteLength, {
    message: "base64 byteLength mismatch",
  });

export type ArchiveChunk = z.infer<typeof archiveChunkSchema>;

export const archiveGlyphChunkSchema = z
  .object({
    exists: z.boolean(),
    offset: safeInteger.max(MAX_GLYPH_ASSET_BYTES),
    data: archiveBase64Schema,
    byteLength: z.number().int().min(0).max(ARCHIVE_CHUNK_BYTES),
    totalBytes: safeInteger.max(MAX_GLYPH_ASSET_BYTES),
    eof: z.boolean(),
  })
  .strict()
  .refine((chunk) => decodedBase64ByteLength(chunk.data) === chunk.byteLength, {
    message: "base64 byteLength mismatch",
  })
  .refine(
    (chunk) => chunk.exists || (chunk.byteLength === 0 && chunk.totalBytes === 0 && chunk.eof),
    {
      message: "missing glyph chunk must be empty",
    },
  );

export type ArchiveGlyphChunk = z.infer<typeof archiveGlyphChunkSchema>;

export const archiveVerifyReasonSchema = z.enum(["missing", "size-mismatch", "checksum-mismatch"]);

export type ArchiveVerifyReason = z.infer<typeof archiveVerifyReasonSchema>;

export function decodedBase64ByteLength(data: string): number {
  if (data.length === 0) return 0;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return (data.length / 4) * 3 - padding;
}
