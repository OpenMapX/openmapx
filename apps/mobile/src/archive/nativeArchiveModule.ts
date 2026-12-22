import {
  ARCHIVE_CHUNK_BYTES,
  ARCHIVE_ERROR_CODES,
  type ArchiveChunk,
  type ArchiveErrorCode,
  type ArchiveGlyphChunk,
  type ArchivePackageRecord,
  type ArchiveRecordEntry,
  type ArchiveStage,
  type ArchiveVerifyReason,
  archiveChunkSchema,
  archiveGlyphChunkSchema,
  archiveGlyphVersionSchema,
  archivePackageIdSchema,
  archivePackageRecordSchema,
  archiveSha256Schema,
  archiveStageSchema,
  archiveVerifyReasonSchema,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_RECORDS,
  MAX_GLYPH_ASSET_BYTES,
} from "@openmapx/core/navigation";
import { requireOptionalNativeModule } from "expo";
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync } from "expo-crypto";
import { z } from "zod";

const safeInteger = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instanceKeySchema = archiveSha256Schema;

const rawPackageItemSchema = z
  .object({
    packageId: archivePackageIdSchema,
    recordJson: z.string().nullable(),
    unreadable: z.boolean().optional(),
    readyBytes: safeInteger.max(MAX_ARCHIVE_BYTES).nullable(),
    partialBytes: safeInteger.max(MAX_ARCHIVE_BYTES).nullable(),
  })
  .strict();

const rawListSchema = z
  .object({
    records: z.array(rawPackageItemSchema).max(MAX_ARCHIVE_RECORDS),
  })
  .strict();

const rawGetSchema = rawPackageItemSchema.omit({ packageId: true }).extend({
  // Internal comparison key. Never send it to the WebView.
  revision: archiveSha256Schema.optional(),
});
type RawEntry = z.infer<typeof rawGetSchema>;
type Lookup = ArchiveRecordEntry | { record: null; readyBytes: null; partialBytes: null };

const okSchema = z.object({ ok: z.literal(true) }).strict();
const statSchema = z
  .object({ exists: z.boolean(), byteLength: safeInteger.max(MAX_ARCHIVE_BYTES) })
  .strict();
const writtenSchema = z.object({ byteLength: safeInteger.max(MAX_ARCHIVE_BYTES) }).strict();
const finalizedSchema = z
  .object({ byteLength: safeInteger.max(MAX_ARCHIVE_BYTES), sha256: archiveSha256Schema })
  .strict();
const verifiedSchema = z
  .object({
    ok: z.boolean(),
    byteLength: safeInteger.max(MAX_ARCHIVE_BYTES),
    reason: archiveVerifyReasonSchema.optional(),
  })
  .strict();
const estimateSchema = z
  .object({ usage: safeInteger.max(MAX_ARCHIVE_BYTES), available: safeInteger.optional() })
  .strict();

interface NativeArchiveModule {
  isAvailableAsync(): Promise<boolean>;
  listPackagesAsync(instanceKey: string): Promise<unknown>;
  getPackageAsync(instanceKey: string, packageId: string): Promise<unknown>;
  putPackageAsync(
    instanceKey: string,
    packageId: string,
    recordJson: string,
    revision?: string,
  ): Promise<unknown>;
  deletePackageAsync(instanceKey: string, packageId: string, revision?: string): Promise<unknown>;
  statArchiveAsync(instanceKey: string, packageId: string, stage: ArchiveStage): Promise<unknown>;
  readArchiveAsync(
    instanceKey: string,
    packageId: string,
    stage: ArchiveStage,
    offset: number,
    length: number,
    revision?: string,
  ): Promise<unknown>;
  appendArchiveAsync(
    instanceKey: string,
    packageId: string,
    base64Data: string,
    expectedByteLength: number,
    revision?: string,
  ): Promise<unknown>;
  truncateArchiveAsync(
    instanceKey: string,
    packageId: string,
    size: number,
    revision?: string,
  ): Promise<unknown>;
  finalizeArchiveAsync(
    instanceKey: string,
    packageId: string,
    expectedSha256: string,
    expectedByteLength: number,
    revision?: string,
  ): Promise<unknown>;
  verifyArchiveAsync(
    instanceKey: string,
    packageId: string,
    expectedSha256: string,
    expectedByteLength: number,
    revision?: string,
  ): Promise<unknown>;
  estimateStorageAsync(instanceKey: string): Promise<unknown>;
  readGlyphAsync(
    instanceKey: string,
    version: string,
    assetKey: string,
    offset: number,
  ): Promise<unknown>;
  writeGlyphAsync(
    instanceKey: string,
    version: string,
    assetKey: string,
    offset: number,
    base64Data: string,
    expectedByteLength: number,
    eof: boolean,
  ): Promise<unknown>;
  deleteGlyphAsync(instanceKey: string, version: string, assetKey: string | null): Promise<unknown>;
  deleteInstanceAsync(instanceKey: string): Promise<unknown>;
}

export class NativeArchiveError extends Error {
  constructor(readonly code: ArchiveErrorCode) {
    super(code);
    this.name = "NativeArchiveError";
  }
}

export interface NativeArchivePort {
  available(): Promise<boolean>;
  listPackages(instanceKey: string): Promise<ArchiveRecordEntry[]>;
  getPackage(instanceKey: string, packageId: string): Promise<Lookup & { revision?: string }>;
  putPackage(instanceKey: string, record: ArchivePackageRecord, revision?: string): Promise<void>;
  deletePackage(instanceKey: string, packageId: string, revision?: string): Promise<void>;
  statArchive(
    instanceKey: string,
    packageId: string,
    stage: ArchiveStage,
  ): Promise<{ exists: boolean; byteLength: number }>;
  readArchive(
    instanceKey: string,
    packageId: string,
    stage: ArchiveStage,
    offset: number,
    length: number,
    revision?: string,
  ): Promise<ArchiveChunk>;
  appendArchive(
    instanceKey: string,
    packageId: string,
    data: string,
    byteLength: number,
    revision?: string,
  ): Promise<{ byteLength: number }>;
  truncateArchive(
    instanceKey: string,
    packageId: string,
    size: number,
    revision?: string,
  ): Promise<{ byteLength: number }>;
  finalizeArchive(
    instanceKey: string,
    packageId: string,
    expectedSha256: string,
    expectedByteLength: number,
    revision?: string,
  ): Promise<{ byteLength: number; sha256: string }>;
  verifyArchive(
    instanceKey: string,
    packageId: string,
    expectedSha256: string,
    expectedByteLength: number,
    revision?: string,
  ): Promise<{ ok: boolean; byteLength: number; reason?: ArchiveVerifyReason }>;
  estimateStorage(instanceKey: string): Promise<{ usage: number; available?: number }>;
  readGlyph(
    instanceKey: string,
    version: string,
    assetKey: string,
    offset: number,
  ): Promise<ArchiveGlyphChunk>;
  writeGlyph(
    instanceKey: string,
    version: string,
    assetKey: string,
    offset: number,
    data: string,
    byteLength: number,
    eof: boolean,
  ): Promise<void>;
  deleteGlyph(instanceKey: string, version: string, assetKey?: string): Promise<void>;
  deleteInstance(instanceKey: string): Promise<void>;
}

/** Derive the fixed-length, path-safe directory key for an exact server origin. */
export async function instanceArchiveKey(origin: string): Promise<string> {
  const canonical = new URL(origin).origin;
  const digest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, canonical, {
    encoding: CryptoEncoding.HEX,
  });
  const lower = digest.toLowerCase();
  if (!instanceKeySchema.safeParse(lower).success) {
    throw new NativeArchiveError("invalid-data");
  }
  return lower;
}

function decodeEntry(
  packageId: string,
  { recordJson, unreadable, readyBytes, partialBytes }: RawEntry,
): Lookup {
  const measured = { readyBytes, partialBytes };
  const damaged = { packageId, state: "unreadable" as const, ...measured };
  if (unreadable) return damaged;
  if (recordJson === null) {
    return readyBytes === null && partialBytes === null
      ? { record: null, readyBytes: null, partialBytes: null }
      : { packageId, state: "orphaned", ...measured };
  }
  try {
    const decoded: unknown = JSON.parse(recordJson);
    const parsed = archivePackageRecordSchema.safeParse(decoded);
    if (parsed.success && parsed.data.id === packageId) return { record: parsed.data, ...measured };
    const identity = z
      .object({
        id: archivePackageIdSchema,
        manifest: z.object({
          packageId: archivePackageIdSchema,
          schemaVersion: z.number().int().positive(),
        }),
      })
      .safeParse(decoded);
    if (
      identity.success &&
      identity.data.id === packageId &&
      identity.data.manifest.packageId === packageId &&
      identity.data.manifest.schemaVersion !== 2
    )
      return { packageId, state: "unsupported", ...measured };
  } catch {
    // Invalid metadata still reserves its package ID and storage.
  }
  return damaged;
}

function requireValid<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new NativeArchiveError("invalid-data");
  return parsed.data;
}

export function createNativeArchivePort(injected?: NativeArchiveModule | null): NativeArchivePort {
  let native: NativeArchiveModule | null;
  if (injected !== undefined) {
    native = injected;
  } else {
    try {
      native = requireOptionalNativeModule<NativeArchiveModule>("OpenMapXOfflineArchive");
    } catch {
      native = null;
    }
  }

  async function invoke(work: (module: NativeArchiveModule) => Promise<unknown>): Promise<unknown> {
    if (!native) throw new NativeArchiveError("unavailable");
    let result: unknown;
    try {
      result = await work(native);
    } catch {
      throw new NativeArchiveError("unavailable");
    }
    if (result && typeof result === "object" && "errorCode" in result) {
      const code = (result as { errorCode?: unknown }).errorCode;
      throw new NativeArchiveError(
        typeof code === "string" && (ARCHIVE_ERROR_CODES as readonly string[]).includes(code)
          ? (code as ArchiveErrorCode)
          : "unavailable",
      );
    }
    return result;
  }

  return {
    async available() {
      try {
        return (await native?.isAvailableAsync()) === true;
      } catch {
        return false;
      }
    },

    async listPackages(instanceKey) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const raw = requireValid(rawListSchema, await invoke((m) => m.listPackagesAsync(key)));
      const entries: ArchiveRecordEntry[] = [];
      for (const item of raw.records) {
        const entry = decodeEntry(item.packageId, item);
        if ("state" in entry || entry.record) entries.push(entry);
        else throw new NativeArchiveError("invalid-data");
      }
      return entries;
    },

    async getPackage(instanceKey, packageId) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      const raw = requireValid(rawGetSchema, await invoke((m) => m.getPackageAsync(key, id)));
      return { ...decodeEntry(id, raw), revision: raw.revision };
    },

    async putPackage(instanceKey, record, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const checked = requireValid(archivePackageRecordSchema, record);
      requireValid(
        okSchema,
        await invoke((m) => m.putPackageAsync(key, checked.id, JSON.stringify(checked), revision)),
      );
    },

    async deletePackage(instanceKey, packageId, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      requireValid(okSchema, await invoke((m) => m.deletePackageAsync(key, id, revision)));
    },

    async statArchive(instanceKey, packageId, stage) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      const checkedStage = requireValid(archiveStageSchema, stage);
      return requireValid(
        statSchema,
        await invoke((m) => m.statArchiveAsync(key, id, checkedStage)),
      );
    },

    async readArchive(instanceKey, packageId, stage, offset, length, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      const checkedStage = requireValid(archiveStageSchema, stage);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > MAX_ARCHIVE_BYTES ||
        !Number.isSafeInteger(length) ||
        length < 1 ||
        length > ARCHIVE_CHUNK_BYTES
      ) {
        throw new NativeArchiveError("invalid-data");
      }
      const chunk = requireValid(
        archiveChunkSchema,
        await invoke((m) => m.readArchiveAsync(key, id, checkedStage, offset, length, revision)),
      );
      if (chunk.offset !== offset || chunk.byteLength > length) {
        throw new NativeArchiveError("invalid-data");
      }
      return chunk;
    },

    async appendArchive(instanceKey, packageId, data, byteLength, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      if (!Number.isSafeInteger(byteLength) || byteLength < 1 || byteLength > ARCHIVE_CHUNK_BYTES) {
        throw new NativeArchiveError("invalid-data");
      }
      return requireValid(
        writtenSchema,
        await invoke((m) => m.appendArchiveAsync(key, id, data, byteLength, revision)),
      );
    },

    async truncateArchive(instanceKey, packageId, size, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ARCHIVE_BYTES) {
        throw new NativeArchiveError("invalid-data");
      }
      return requireValid(
        writtenSchema,
        await invoke((m) => m.truncateArchiveAsync(key, id, size, revision)),
      );
    },

    async finalizeArchive(instanceKey, packageId, expectedSha256, expectedByteLength, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      const sha = requireValid(archiveSha256Schema, expectedSha256);
      if (
        !Number.isSafeInteger(expectedByteLength) ||
        expectedByteLength < 1 ||
        expectedByteLength > MAX_ARCHIVE_BYTES
      ) {
        throw new NativeArchiveError("invalid-data");
      }
      return requireValid(
        finalizedSchema,
        await invoke((m) => m.finalizeArchiveAsync(key, id, sha, expectedByteLength, revision)),
      );
    },

    async verifyArchive(instanceKey, packageId, expectedSha256, expectedByteLength, revision) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const id = requireValid(archivePackageIdSchema, packageId);
      const sha = requireValid(archiveSha256Schema, expectedSha256);
      if (
        !Number.isSafeInteger(expectedByteLength) ||
        expectedByteLength < 1 ||
        expectedByteLength > MAX_ARCHIVE_BYTES
      ) {
        throw new NativeArchiveError("invalid-data");
      }
      return requireValid(
        verifiedSchema,
        await invoke((m) => m.verifyArchiveAsync(key, id, sha, expectedByteLength, revision)),
      );
    },

    async estimateStorage(instanceKey) {
      const key = requireValid(instanceKeySchema, instanceKey);
      return requireValid(estimateSchema, await invoke((m) => m.estimateStorageAsync(key)));
    },

    async readGlyph(instanceKey, version, assetKey, offset) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const checkedVersion = requireValid(archiveGlyphVersionSchema, version);
      const checkedAsset = requireValid(archiveSha256Schema, assetKey);
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > MAX_GLYPH_ASSET_BYTES) {
        throw new NativeArchiveError("invalid-data");
      }
      const chunk = requireValid(
        archiveGlyphChunkSchema,
        await invoke((m) => m.readGlyphAsync(key, checkedVersion, checkedAsset, offset)),
      );
      if (chunk.offset !== offset) throw new NativeArchiveError("invalid-data");
      return chunk;
    },

    async writeGlyph(instanceKey, version, assetKey, offset, data, byteLength, eof) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const checkedVersion = requireValid(archiveGlyphVersionSchema, version);
      const checkedAsset = requireValid(archiveSha256Schema, assetKey);
      if (
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0 ||
        byteLength > ARCHIVE_CHUNK_BYTES ||
        offset + byteLength > MAX_GLYPH_ASSET_BYTES
      ) {
        throw new NativeArchiveError("invalid-data");
      }
      requireValid(
        okSchema,
        await invoke((m) =>
          m.writeGlyphAsync(key, checkedVersion, checkedAsset, offset, data, byteLength, eof),
        ),
      );
    },

    async deleteGlyph(instanceKey, version, assetKey) {
      const key = requireValid(instanceKeySchema, instanceKey);
      const checkedVersion = requireValid(archiveGlyphVersionSchema, version);
      const checkedAsset =
        assetKey === undefined ? null : requireValid(archiveSha256Schema, assetKey);
      requireValid(
        okSchema,
        await invoke((m) => m.deleteGlyphAsync(key, checkedVersion, checkedAsset)),
      );
    },

    async deleteInstance(instanceKey) {
      const key = requireValid(instanceKeySchema, instanceKey);
      requireValid(okSchema, await invoke((m) => m.deleteInstanceAsync(key)));
    },
  };
}
