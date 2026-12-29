import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { validateOfflineMapPackageManifest } from "@openmapx/core";
import {
  ARCHIVE_CHUNK_BYTES,
  type ArchiveStage,
  type ArchiveUnavailable,
} from "@openmapx/core/navigation";
import { bytesToBase64 } from "../mobile/base64";
import { type BridgeClient, BridgeError, NativeCommandError } from "../mobile/bridgeClient";
import { waitForShellArchiveBridge } from "../mobile/nativeArchiveBridge";
import { validateLocalPmtilesArchive } from "./pmtilesReader";
import type {
  OfflineArchiveFile,
  OfflinePackageEntry,
  OfflinePackageRecord,
  OfflinePackageStorage,
  OfflinePackageStorageEstimate,
} from "./types";

const PACKAGE_ID_PATTERN = /^omp2-[0-9a-f]{64}$/;
const GLYPH_VERSION_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
/** Native SHA-256 verification over large archives may take longer than a 5 s read. */
const VERIFY_TIMEOUT_MS = 60_000;
const WRITE_TIMEOUT_MS = 15_000;

export const ARCHIVE_MISSING_MESSAGE =
  "The downloaded map archive is missing and must be downloaded again.";
export const ARCHIVE_CORRUPT_MESSAGE =
  "The downloaded map archive is corrupt and must be downloaded again.";

type BridgeRequester = Pick<BridgeClient, "request">;
type ClientProvider = () => Promise<BridgeRequester>;

function assertPackageId(packageId: string): void {
  if (!PACKAGE_ID_PATTERN.test(packageId)) throw new Error("invalid offline package id");
}

function base64ToBytes(encoded: string): Uint8Array {
  if (encoded.length === 0) return new Uint8Array(0);
  const binary = atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function mapArchiveError(error: unknown): Error {
  if (error instanceof NativeCommandError) {
    switch (error.code) {
      case "quota-exceeded":
        return new DOMException("Offline map storage quota exceeded", "QuotaExceededError");
      case "checksum-mismatch":
        return new Error("offline package archive checksum mismatch");
      case "size-mismatch":
        return new Error("offline package archive length mismatch");
      case "not-found":
        return new Error("offline package archive is not ready");
      default:
        return error;
    }
  }
  return error instanceof Error ? error : new Error(String(error));
}

async function archiveRequest<T>(
  getClient: ClientProvider,
  fn: (client: BridgeRequester) => Promise<T>,
): Promise<T> {
  try {
    const client = await getClient();
    return await fn(client);
  } catch (error) {
    throw mapArchiveError(error);
  }
}

function dispatchOfflinePackageChanged(packageId: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent("openmapx:offline-package-changed", { detail: { packageId } }),
  );
}

class NativeOfflineArchiveFile implements OfflineArchiveFile {
  private closed = false;

  constructor(
    private readonly getClient: ClientProvider,
    private readonly packageId: string,
    private readonly stage: ArchiveStage,
    private readonly knownSize?: number,
  ) {}

  async size(): Promise<number> {
    this.assertOpen();
    if (this.stage === "ready" && this.knownSize !== undefined) return this.knownSize;
    return await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request("archive.stat", {
        packageId: this.packageId,
        stage: this.stage,
      });
      if (reply.type !== "archive.status") throw new Error("unexpected native archive reply");
      return reply.payload.exists ? reply.payload.byteLength : 0;
    });
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    this.assertOpen();
    if (
      !Number.isSafeInteger(offset) ||
      !Number.isSafeInteger(length) ||
      offset < 0 ||
      length < 0
    ) {
      throw new Error("invalid offline archive range");
    }
    if (length === 0) return new Uint8Array(0);
    const chunks: Uint8Array[] = [];
    let total = 0;
    let cursor = offset;
    let remaining = length;
    while (remaining > 0) {
      const requestLength = Math.min(ARCHIVE_CHUNK_BYTES, remaining);
      const chunk = await archiveRequest(this.getClient, async (client) => {
        const reply = await client.request("archive.read", {
          packageId: this.packageId,
          stage: this.stage,
          offset: cursor,
          length: requestLength,
        });
        if (reply.type !== "archive.chunk") throw new Error("unexpected native archive reply");
        return reply.payload;
      });
      if (chunk.byteLength === 0) break;
      const decoded = base64ToBytes(chunk.data);
      if (decoded.byteLength !== chunk.byteLength) {
        throw new Error("native archive chunk length mismatch");
      }
      chunks.push(decoded);
      total += decoded.byteLength;
      cursor += decoded.byteLength;
      remaining -= decoded.byteLength;
      if (chunk.eof || decoded.byteLength < requestLength) break;
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1 && chunks[0]) return chunks[0];
    const result = new Uint8Array(total);
    let pos = 0;
    for (const part of chunks) {
      result.set(part, pos);
      pos += part.byteLength;
    }
    return result;
  }

  async append(chunk: Uint8Array): Promise<void> {
    this.assertOpen();
    if (this.stage === "ready") throw new Error("finalized offline archive is read-only");
    if (chunk.byteLength === 0) return;
    for (let offset = 0; offset < chunk.byteLength; offset += ARCHIVE_CHUNK_BYTES) {
      const slice = chunk.subarray(
        offset,
        Math.min(chunk.byteLength, offset + ARCHIVE_CHUNK_BYTES),
      );
      const encoded = bytesToBase64(slice);
      await archiveRequest(this.getClient, async (client) => {
        const reply = await client.request(
          "archive.append",
          {
            packageId: this.packageId,
            data: encoded,
            byteLength: slice.byteLength,
          },
          { timeoutMs: WRITE_TIMEOUT_MS },
        );
        if (reply.type !== "archive.written") throw new Error("unexpected native archive reply");
      });
    }
  }

  async truncate(size: number): Promise<void> {
    this.assertOpen();
    if (this.stage === "ready") throw new Error("finalized offline archive is read-only");
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid offline archive size");
    await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request(
        "archive.truncate",
        { packageId: this.packageId, size },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
      if (reply.type !== "archive.written") throw new Error("unexpected native archive reply");
    });
  }

  async flush(): Promise<void> {
    this.assertOpen();
  }

  async close(): Promise<void> {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("offline archive file is closed");
  }
}

export class NativeOfflinePackageStorage implements OfflinePackageStorage {
  private readonly getClient: ClientProvider;
  private readonly readOnly: boolean;
  private readonly onCorrupt: (packageId: string, reason?: ArchiveUnavailable["state"]) => void;

  constructor(
    options: {
      readOnly?: boolean;
      getClient?: ClientProvider;
      onCorrupt?: (packageId: string, reason?: ArchiveUnavailable["state"]) => void;
    } = {},
  ) {
    this.readOnly = options.readOnly ?? false;
    this.getClient = options.getClient ?? (() => waitForShellArchiveBridge());
    this.onCorrupt = options.onCorrupt ?? dispatchOfflinePackageChanged;
  }

  async list(): Promise<OfflinePackageEntry[]> {
    const entries = await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request("archive.list", {});
      if (reply.type !== "archive.listed") throw new Error("unexpected native archive reply");
      return reply.payload.records;
    });

    const reconciled: OfflinePackageEntry[] = [];
    for (const entry of entries) {
      if ("state" in entry) {
        reconciled.push({
          id: entry.packageId,
          name: entry.packageId,
          updatedAt: 0,
          status: "unsupported",
          unavailable: entry,
          bytesReceived: (entry.readyBytes ?? 0) + (entry.partialBytes ?? 0),
        });
        if (this.readOnly) this.onCorrupt(entry.packageId, entry.state);
        continue;
      }
      let record: OfflinePackageRecord;
      try {
        validateOfflineMapPackageManifest(entry.record.manifest);
        if (entry.record.id !== entry.record.manifest.packageId) continue;
        record = entry.record;
      } catch {
        continue;
      }
      if (record.status === "ready" && entry.readyBytes !== record.manifest.archive.byteLength) {
        const missing = !entry.readyBytes;
        const partialSize = missing ? (entry.partialBytes ?? 0) : 0;
        const next: OfflinePackageRecord = {
          ...record,
          status: "error",
          bytesReceived: partialSize,
          verifiedPrefixBytes: Math.min(record.verifiedPrefixBytes, partialSize),
          updatedAt: Date.now(),
          lastError: missing
            ? { code: "ARCHIVE_MISSING", message: ARCHIVE_MISSING_MESSAGE }
            : { code: "ARCHIVE_CORRUPT", message: ARCHIVE_CORRUPT_MESSAGE },
        };
        if (this.readOnly) this.onCorrupt(record.id);
        const current = await this.recordDamage(record, next);
        if (current) reconciled.push(current);
      } else {
        // A listing can keep the area unverified until the next check. A
        // download must instead stop if it cannot confirm the ready file.
        const current = await this.recoverFinalized(record, entry).catch((error) => {
          if (error instanceof NativeCommandError && error.code === "invalid-data") throw error;
          return record;
        });
        if (current) reconciled.push(current);
      }
    }
    return reconciled.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async readSnapshot(packageId: string) {
    assertPackageId(packageId);
    const result = await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request("archive.get", { packageId });
      if (reply.type !== "archive.record") throw new Error("unexpected native archive reply");
      return reply.payload;
    });
    if ("state" in result) throw new Error("Unsupported offline package record");
    return result;
  }

  async get(packageId: string): Promise<OfflinePackageRecord | undefined> {
    const result = await this.readSnapshot(packageId);
    if (!result.record) return undefined;
    try {
      validateOfflineMapPackageManifest(result.record.manifest);
      if (result.record.id !== result.record.manifest.packageId) return undefined;
    } catch {
      return undefined;
    }
    return this.recoverFinalized(result.record, result);
  }

  // Finalize renames the file after PMTiles and style validation, before the ready write.
  private async recoverFinalized(
    record: OfflinePackageRecord,
    entry: { readyBytes: number | null; partialBytes: number | null },
  ): Promise<OfflinePackageRecord | undefined> {
    if (record.status !== "verifying" || entry.readyBytes === null || entry.partialBytes !== null)
      return record;
    let verification: Awaited<ReturnType<NativeOfflinePackageStorage["verify"]>>;
    try {
      verification = await this.verify(record.id);
    } catch (error) {
      // A concurrent verify can delete invalid bytes before it updates the record.
      return this.afterConflict(error, record.id, record.updatedAt, entry);
    }
    if (!verification.ok) {
      return this.markCorruptOrMissing(
        record,
        verification.reason === "missing" ? "ARCHIVE_MISSING" : "ARCHIVE_CORRUPT",
      );
    }
    const now = Date.now();
    const ready: OfflinePackageRecord = {
      ...record,
      status: "ready",
      bytesReceived: verification.byteLength,
      verifiedPrefixBytes: verification.byteLength,
      downloadedAt: now,
      updatedAt: now,
    };
    return this.readOnly ? ready : this.write(ready, record.updatedAt);
  }

  private async recordDamage(previous: OfflinePackageRecord, next: OfflinePackageRecord) {
    if (this.readOnly) return next;
    try {
      return await this.write(next, previous.updatedAt);
    } catch (error) {
      if (error instanceof NativeCommandError && error.code === "invalid-data") throw error;
      // Keep known damage out of coverage even if the status write failed.
      return next;
    }
  }

  async put(record: OfflinePackageRecord, reconcileFrom?: number): Promise<void> {
    await this.write(record, reconcileFrom);
  }

  private async write(record: OfflinePackageRecord, reconcileFrom?: number) {
    if (this.readOnly) throw new Error("Offline archive is read-only");
    assertPackageId(record.id);
    validateOfflineMapPackageManifest(record.manifest);
    if (record.id !== record.manifest.packageId) {
      throw new Error("offline package record id mismatch");
    }
    try {
      await archiveRequest(this.getClient, async (client) => {
        const reply = await client.request(
          "archive.put",
          { record, reconcileFrom },
          { timeoutMs: WRITE_TIMEOUT_MS },
        );
        if (reply.type !== "archive.ok") throw new Error("unexpected native archive reply");
      });
      return record;
    } catch (error) {
      if (reconcileFrom === undefined) throw error;
      return this.afterConflict(error, record.id, reconcileFrom);
    }
  }

  private async afterConflict(
    error: unknown,
    id: string,
    updatedAt: number,
    files?: { readyBytes: number | null; partialBytes: number | null },
  ) {
    // The shell also uses invalid-data for unrelated refusals. Only a changed
    // snapshot proves a stale check. Read once without starting another repair.
    if (!(error instanceof NativeCommandError) || error.code !== "invalid-data") throw error;
    const { record, readyBytes, partialBytes } = await this.readSnapshot(id);
    if (!record) return undefined;
    const changed =
      files && (readyBytes !== files.readyBytes || partialBytes !== files.partialBytes);
    if (record.updatedAt === updatedAt && !changed) throw error;
    validateOfflineMapPackageManifest(record.manifest);
    if (record.id !== id || record.manifest.packageId !== id) throw error;
    return record;
  }

  async delete(packageId: string, unavailable?: ArchiveUnavailable): Promise<void> {
    if (this.readOnly) throw new Error("Offline archive is read-only");
    assertPackageId(packageId);
    await archiveRequest(this.getClient, async (client) => {
      const current = await client.request("archive.get", { packageId });
      if (current.type !== "archive.record") throw new Error("unexpected native archive reply");
      const entry = current.payload;
      if ("state" in entry) {
        if (
          !unavailable ||
          unavailable.packageId !== packageId ||
          entry.packageId !== packageId ||
          unavailable.state !== entry.state ||
          unavailable.readyBytes !== entry.readyBytes ||
          unavailable.partialBytes !== entry.partialBytes
        )
          throw new Error("Unsupported offline package record");
      } else if (unavailable) throw new Error("Offline package changed");
      const reply = await client.request(
        "archive.delete",
        unavailable ? { packageId, unavailable } : { packageId },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
      if (reply.type !== "archive.ok") throw new Error("unexpected native archive reply");
    });
  }

  async openPartial(packageId: string): Promise<OfflineArchiveFile> {
    if (this.readOnly) throw new Error("Offline archive is read-only");
    assertPackageId(packageId);
    return new NativeOfflineArchiveFile(this.getClient, packageId, "partial");
  }

  async finalize(packageId: string): Promise<void> {
    if (this.readOnly) throw new Error("Offline archive is read-only");
    assertPackageId(packageId);
    await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request(
        "archive.finalize",
        { packageId },
        { timeoutMs: VERIFY_TIMEOUT_MS },
      );
      if (reply.type !== "archive.finalized") throw new Error("unexpected native archive reply");
    });
  }

  private verify(packageId: string) {
    return archiveRequest(this.getClient, async (client) => {
      const reply = await client.request(
        "archive.verify",
        { packageId },
        { timeoutMs: VERIFY_TIMEOUT_MS },
      );
      if (reply.type !== "archive.verified") throw new Error("unexpected native archive reply");
      return reply.payload;
    });
  }

  async openReady(packageId: string): Promise<OfflineArchiveFile> {
    assertPackageId(packageId);
    const record = await this.get(packageId);
    if (!record) throw new Error("offline package archive is not ready");

    const verification = await this.verify(packageId);
    if (!verification.ok) {
      const missing = verification.reason === "missing";
      await this.markCorruptOrMissing(record, missing ? "ARCHIVE_MISSING" : "ARCHIVE_CORRUPT");
      throw new Error(missing ? ARCHIVE_MISSING_MESSAGE : ARCHIVE_CORRUPT_MESSAGE);
    }

    const file = new NativeOfflineArchiveFile(
      this.getClient,
      packageId,
      "ready",
      verification.byteLength,
    );
    try {
      await validateLocalPmtilesArchive(file, {
        bounds: record.manifest.coverage.bbox,
        minZoom: record.manifest.coverage.minZoom,
        maxZoom: record.manifest.coverage.maxZoom,
      });
    } catch (error) {
      await file.close().catch(() => {});
      if (error instanceof BridgeError || error instanceof NativeCommandError) throw error;
      await this.markCorruptOrMissing(record, "ARCHIVE_CORRUPT");
      throw error;
    }
    return file;
  }

  async estimate(): Promise<OfflinePackageStorageEstimate> {
    return await archiveRequest(this.getClient, async (client) => {
      const reply = await client.request("archive.estimate", {});
      if (reply.type !== "archive.estimated") throw new Error("unexpected native archive reply");
      return {
        usage: reply.payload.usage,
        ...(reply.payload.available !== undefined ? { available: reply.payload.available } : {}),
      };
    });
  }

  private async markCorruptOrMissing(
    record: OfflinePackageRecord,
    code: "ARCHIVE_MISSING" | "ARCHIVE_CORRUPT",
  ): Promise<OfflinePackageRecord | undefined> {
    const next: OfflinePackageRecord = {
      ...record,
      status: "error",
      bytesReceived: 0,
      verifiedPrefixBytes: 0,
      updatedAt: Date.now(),
      lastError: {
        code,
        message: code === "ARCHIVE_MISSING" ? ARCHIVE_MISSING_MESSAGE : ARCHIVE_CORRUPT_MESSAGE,
      },
    };
    const current = await this.recordDamage(record, next);
    if (current === next) this.onCorrupt(record.id);
    return current;
  }
}

// Native glyph & script font-face storage helpers.

const encoder = new TextEncoder();

export function nativeGlyphAssetKey(
  kind: "catalog" | "complete" | "glyph" | "font",
  detail = "",
): string {
  return bytesToHex(sha256(encoder.encode(`${kind}:${detail}`)));
}

export function normalizeGlyphFontstack(fontstack: string): string {
  try {
    return decodeURIComponent(fontstack);
  } catch {
    return fontstack;
  }
}

export async function readNativeGlyphAsset(
  version: string,
  assetKey: string,
  getClient: ClientProvider = () => waitForShellArchiveBridge(),
): Promise<Uint8Array | undefined> {
  if (!GLYPH_VERSION_PATTERN.test(version) || !SHA256_HEX_PATTERN.test(assetKey)) {
    throw new Error("invalid offline glyph identifier");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let offset = 0;
  for (;;) {
    const chunk = await archiveRequest(getClient, async (client) => {
      const reply = await client.request("archive.glyph-read", { version, assetKey, offset });
      if (reply.type !== "archive.glyph-chunk") throw new Error("unexpected native archive reply");
      return reply.payload;
    });
    if (!chunk.exists) return undefined;
    if (chunk.byteLength > 0) {
      const decoded = base64ToBytes(chunk.data);
      if (decoded.byteLength !== chunk.byteLength) {
        throw new Error("native glyph chunk length mismatch");
      }
      chunks.push(decoded);
      total += decoded.byteLength;
      offset += decoded.byteLength;
    }
    if (chunk.eof || chunk.byteLength === 0) break;
  }
  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  const result = new Uint8Array(total);
  let pos = 0;
  for (const part of chunks) {
    result.set(part, pos);
    pos += part.byteLength;
  }
  return result;
}

export async function hasNativeGlyphAsset(
  version: string,
  assetKey: string,
  getClient: ClientProvider = () => waitForShellArchiveBridge(),
): Promise<boolean> {
  if (!GLYPH_VERSION_PATTERN.test(version) || !SHA256_HEX_PATTERN.test(assetKey)) return false;
  return await archiveRequest(getClient, async (client) => {
    const reply = await client.request("archive.glyph-read", { version, assetKey, offset: 0 });
    if (reply.type !== "archive.glyph-chunk") throw new Error("unexpected native archive reply");
    return reply.payload.exists;
  });
}

export async function writeNativeGlyphAsset(
  version: string,
  assetKey: string,
  bytes: Uint8Array,
  getClient: ClientProvider = () => waitForShellArchiveBridge(),
): Promise<void> {
  if (!GLYPH_VERSION_PATTERN.test(version) || !SHA256_HEX_PATTERN.test(assetKey)) {
    throw new Error("invalid offline glyph identifier");
  }
  if (bytes.byteLength === 0) {
    await archiveRequest(getClient, async (client) => {
      const reply = await client.request(
        "archive.glyph-write",
        { version, assetKey, offset: 0, data: "", byteLength: 0, eof: true },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
      if (reply.type !== "archive.ok") throw new Error("unexpected native archive reply");
    });
    return;
  }
  for (let offset = 0; offset < bytes.byteLength; offset += ARCHIVE_CHUNK_BYTES) {
    const end = Math.min(bytes.byteLength, offset + ARCHIVE_CHUNK_BYTES);
    const slice = bytes.subarray(offset, end);
    const eof = end === bytes.byteLength;
    const encoded = bytesToBase64(slice);
    await archiveRequest(getClient, async (client) => {
      const reply = await client.request(
        "archive.glyph-write",
        {
          version,
          assetKey,
          offset,
          data: encoded,
          byteLength: slice.byteLength,
          eof,
        },
        { timeoutMs: WRITE_TIMEOUT_MS },
      );
      if (reply.type !== "archive.ok") throw new Error("unexpected native archive reply");
    });
  }
}

export async function deleteNativeGlyphVersion(
  version: string,
  getClient: ClientProvider = () => waitForShellArchiveBridge(),
): Promise<void> {
  if (!GLYPH_VERSION_PATTERN.test(version)) return;
  await archiveRequest(getClient, async (client) => {
    const reply = await client.request(
      "archive.glyph-delete",
      { version },
      { timeoutMs: WRITE_TIMEOUT_MS },
    );
    if (reply.type !== "archive.ok") throw new Error("unexpected native archive reply");
  });
}
