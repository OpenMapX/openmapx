import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { type OfflineMapPackageManifest, validateOfflineMapPackageManifest } from "@openmapx/core";
import { BridgeError, NativeCommandError } from "../mobile/bridgeClient";
import { ARCHIVE_CORRUPT_MESSAGE, NativeOfflinePackageStorage } from "./nativeArchiveStorage";
import { type OfflinePackageApi, OfflinePackageApiError } from "./packageApi";
import { withOfflinePackageLock } from "./packageLock";
import { type OfflinePackageMetric, recordOfflinePackageMetric } from "./packageMetrics";
import { hasOfflineGlyphAssets } from "./packageStyle";
import { validateLocalPmtilesArchive } from "./pmtilesReader";
import { resetOfflinePackageRuntime } from "./runtime";
import type {
  OfflineArchiveFile,
  OfflinePackageDownloadProgress,
  OfflinePackageRecord,
  OfflinePackageStorage,
} from "./types";

const PROGRESS_BYTES = 4 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 1_000;
/** Failures of a complete archive that only lacks fonts, styles or sprites. */
const ASSET_FAILURES = ["OFFLINE_ASSETS_UNAVAILABLE", "OFFLINE_ASSETS_QUOTA"];
const downloadFlights = new Map<
  string,
  { signal?: AbortSignal; result: Promise<OfflinePackageRecord> }
>();

export const OFFLINE_PACKAGE_CHANGED_EVENT = "openmapx:offline-package-changed";

/** Notify map/navigation consumers that package metadata or readiness changed. */
export function notifyOfflinePackageChanged(packageId: string): void {
  resetOfflinePackageRuntime();
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OFFLINE_PACKAGE_CHANGED_EVENT, { detail: { packageId } }));
}

export function hasActiveOfflinePackageDownload(): boolean {
  return downloadFlights.size > 0;
}

/** What went wrong, in one word that is stored with the area and chooses the text people see. */
export function offlineErrorCode(error: unknown): string {
  if (error instanceof OfflinePackageApiError) return error.code;
  if (error instanceof NativeCommandError && error.code === "archive-limit") return "ARCHIVE_LIMIT";
  if (error instanceof DOMException && error.name === "AbortError") return "ABORTED";
  if (
    error &&
    typeof error === "object" &&
    /quota/i.test(
      `${"name" in error ? String(error.name) : ""}${"message" in error ? String(error.message) : ""}`,
    )
  ) {
    return "QUOTA";
  }
  return "DOWNLOAD_FAILED";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}

function throwIfPaused(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
}

function parseRangeStart(value: string | null): number | undefined {
  const match = /^bytes (\d+)-\d+\/\d+$/.exec(value ?? "");
  return match ? Number(match[1]) : undefined;
}

/** An incremental SHA-256 of the archive bytes received so far. */
type ArchiveHash = ReturnType<typeof sha256.create>;

async function hashPrefix(
  file: {
    read(offset: number, length: number): Promise<Uint8Array>;
  },
  length: number,
  signal?: AbortSignal,
): Promise<ArchiveHash> {
  throwIfPaused(signal);
  const hash = sha256.create();
  for (let offset = 0; offset < length; ) {
    const chunk = await file.read(offset, Math.min(1024 * 1024, length - offset));
    throwIfPaused(signal);
    if (chunk.byteLength === 0) throw new Error("offline package partial archive is truncated");
    hash.update(chunk);
    offset += chunk.byteLength;
  }
  return hash;
}

function baseRecord(
  manifest: OfflineMapPackageManifest,
  name: string,
  now: number,
): OfflinePackageRecord {
  return {
    id: manifest.packageId,
    name,
    manifest,
    status: "queued",
    bytesReceived: 0,
    bytesTotal: manifest.archive.byteLength,
    verifiedPrefixBytes: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function downloadOfflinePackage(
  api: OfflinePackageApi,
  storage: OfflinePackageStorage,
  rawManifest: OfflineMapPackageManifest,
  options: {
    name?: string;
    signal?: AbortSignal;
    onProgress?: (progress: OfflinePackageDownloadProgress) => void;
    validateStyles?: () => Promise<void>;
    onMetric?: (metric: OfflinePackageMetric) => void;
  } = {},
): Promise<OfflinePackageRecord> {
  const packageId = rawManifest.packageId;
  const existing = downloadFlights.get(packageId);
  if (existing && !existing.signal?.aborted) return existing.result;

  const start = () =>
    withOfflinePackageLock(
      packageId,
      "download",
      () => downloadOfflinePackageImpl(api, storage, rawManifest, options),
      options.signal,
    );
  // A paused transfer can still be flushing its prefix. Wait for it to release
  // the lock before resuming, whether it returns a paused record or aborts.
  const operation = existing ? existing.result.then(start, start) : start();
  const tracked = operation.finally(() => {
    if (downloadFlights.get(packageId)?.result === tracked) downloadFlights.delete(packageId);
  });
  downloadFlights.set(packageId, { signal: options.signal, result: tracked });
  return tracked;
}

async function downloadOfflinePackageImpl(
  api: OfflinePackageApi,
  storage: OfflinePackageStorage,
  rawManifest: OfflineMapPackageManifest,
  options: {
    name?: string;
    signal?: AbortSignal;
    onProgress?: (progress: OfflinePackageDownloadProgress) => void;
    validateStyles?: () => Promise<void>;
    onMetric?: (metric: OfflinePackageMetric) => void;
  } = {},
): Promise<OfflinePackageRecord> {
  const manifest = validateOfflineMapPackageManifest(rawManifest);
  throwIfPaused(options.signal);
  const existing = await storage.get(manifest.packageId);
  // A pause during the lookup must leave the previous archive in place.
  throwIfPaused(options.signal);
  let record = existing ?? baseRecord(manifest, options.name ?? "Offline map", Date.now());
  if (record.manifest.archive.etag !== manifest.archive.etag) {
    // Only a stored record can carry a different ETag, so this always drops one:
    // tell consumers now instead of leaving stale coverage visible until the
    // replacement download finishes.
    await storage.delete(manifest.packageId);
    notifyOfflinePackageChanged(manifest.packageId);
    record = baseRecord(manifest, options.name ?? record.name, Date.now());
  }
  // list() may already have demoted a wrong-sized archive. Free its space
  // before the quota check, keeping the area and any resumable prefix.
  if (
    record.status === "error" &&
    record.lastError?.code === "ARCHIVE_CORRUPT" &&
    storage.discardArchiveFile
  ) {
    await storage.discardArchiveFile(manifest.packageId, "ready");
    record.downloadedAt = undefined;
    notifyOfflinePackageChanged(manifest.packageId);
  }
  record.manifest = manifest;
  record.bytesTotal = manifest.archive.byteLength;
  let attemptStartBytes = 0;

  const report = (
    status: OfflinePackageDownloadProgress["status"],
    startedAt: number,
    error?: { code: string; message: string },
  ) => {
    const elapsed = Math.max(1, Date.now() - startedAt);
    options.onProgress?.({
      packageId: manifest.packageId,
      status,
      bytesReceived: record.bytesReceived,
      bytesTotal: record.bytesTotal,
      speedBytesPerSecond: Math.round(
        (Math.max(0, record.bytesReceived - attemptStartBytes) * 1000) / elapsed,
      ),
      ...(error ? { error } : {}),
    });
  };

  const metric = (input: Parameters<typeof recordOfflinePackageMetric>[0]) => {
    options.onMetric?.(recordOfflinePackageMetric(input));
  };

  const validateStyles = async () => {
    throwIfPaused(options.signal);
    try {
      await options.validateStyles?.();
    } catch (error) {
      // Cache writes can reject with a network error when their response stream is aborted.
      throwIfPaused(options.signal);
      throw error;
    }
    throwIfPaused(options.signal);
  };

  const now = Date.now();
  const recheckReady =
    record.status === "ready" || ASSET_FAILURES.includes(record.lastError?.code ?? "");
  // Native get() recovers an interrupted rename. On either platform the
  // subsequent ready write can fail and leave an error with downloadedAt.
  const native = storage instanceof NativeOfflinePackageStorage;
  const recoverFinalized =
    !recheckReady &&
    ((!native && record.status === "verifying") ||
      (record.status === "error" && record.downloadedAt !== undefined));
  if (record.bytesReceived === record.bytesTotal && (recheckReady || recoverFinalized)) {
    if (recoverFinalized) {
      attemptStartBytes = record.bytesReceived;
      report("verifying", now);
      throwIfPaused(options.signal);
    }
    let readyFile: Awaited<ReturnType<OfflinePackageStorage["openReady"]>> | undefined;
    const wasReady = record.status === "ready";
    let archiveValid = false;
    let archiveMismatch = false;
    try {
      readyFile = await storage.openReady(manifest.packageId);
      archiveMismatch = (await readyFile.size()) !== manifest.archive.byteLength;
      if (archiveMismatch) throw new Error(ARCHIVE_CORRUPT_MESSAGE);
      throwIfPaused(options.signal);
      // Native openReady already checks the digest without streaming bytes over the bridge.
      if (recoverFinalized && !native) {
        const hash = await hashPrefix(readyFile, record.bytesTotal, options.signal);
        archiveMismatch = bytesToHex(hash.digest()) !== manifest.archive.sha256;
        if (archiveMismatch) throw new Error(ARCHIVE_CORRUPT_MESSAGE);
      }
      await validateLocalPmtilesArchive(readyFile, {
        bounds: manifest.coverage.bbox,
        minZoom: manifest.coverage.minZoom,
        maxZoom: manifest.coverage.maxZoom,
      });
      await readyFile.close();
      readyFile = undefined;
      if (recoverFinalized) {
        throwIfPaused(options.signal);
        // A copy can commit before the original partial is removed.
        await storage.discardArchiveFile?.(manifest.packageId, "partial");
        record.downloadedAt ??= Date.now();
        throwIfPaused(options.signal);
      }
      archiveValid = true;
      await validateStyles();
      const becameReady = record.status !== "ready";
      throwIfPaused(options.signal);
      record.status = "ready";
      record.lastError = undefined;
      record.updatedAt = Date.now();
      await storage.put(record);
      if (becameReady) notifyOfflinePackageChanged(manifest.packageId);
      metric({
        event: "download",
        packageId: manifest.packageId,
        status: "ready",
        byteLength: manifest.archive.byteLength,
        durationMs: 0,
      });
      if (recoverFinalized) report("ready", now);
      return record;
    } catch (error) {
      await readyFile?.close().catch(() => {});
      if (isAbort(error) || error instanceof BridgeError || error instanceof NativeCommandError)
        throw error;
      if (archiveValid) {
        const failure = {
          code:
            offlineErrorCode(error) === "QUOTA"
              ? "OFFLINE_ASSETS_QUOTA"
              : "OFFLINE_ASSETS_UNAVAILABLE",
          message: errorMessage(error),
        };
        // A transient sprite or style request can fail even though this
        // area still has the complete font set it already uses offline.
        if (wasReady && (await hasOfflineGlyphAssets(manifest))) {
          throw new OfflinePackageApiError(failure.code, 0, failure.message);
        }
        record.status = "error";
        record.lastError = failure;
        record.updatedAt = Date.now();
        await storage.put(record);
        throw new OfflinePackageApiError(failure.code, 0, failure.message);
      }
      // Opening the store can fail temporarily. Only confirmed absence or
      // invalid archive contents justify discarding the ready copy.
      if (
        !native &&
        (!readyFile || error instanceof DOMException) &&
        !(error instanceof DOMException && error.name === "NotFoundError")
      )
        throw error;
      // An interruption before the move leaves the verified bytes in the
      // partial file. Preserve it when freeing a mismatched recovery file.
      throwIfPaused(options.signal);
      if (recheckReady) {
        await storage.delete(manifest.packageId);
        notifyOfflinePackageChanged(manifest.packageId);
        record = baseRecord(manifest, options.name ?? record.name, Date.now());
      } else if (archiveMismatch) {
        await storage.discardArchiveFile?.(manifest.packageId, "ready");
        record.downloadedAt = undefined;
      }
    }
  }
  record.status = "downloading";
  record.lastError = undefined;
  record.updatedAt = now;
  await storage.put(record);
  const startedAt = now;
  let verificationStarted = false;
  metric({
    event: "download",
    packageId: manifest.packageId,
    status: "started",
    byteLength: manifest.archive.byteLength,
    retry: record.verifiedPrefixBytes > 0,
  });
  let file: OfflineArchiveFile | undefined;
  let pendingBytes = 0;
  const flushProgress = async (archive: OfflineArchiveFile) => {
    // Closing an OPFS writer can fail and leave the next flush with no
    // writer. Only count these bytes if this flush succeeds.
    const bytes = pendingBytes;
    pendingBytes = 0;
    await archive.flush();
    record.verifiedPrefixBytes += bytes;
    record.bytesReceived = record.verifiedPrefixBytes;
  };

  try {
    file = await storage.openPartial(manifest.packageId);
    const existingSize = await file.size();
    let prefix = Math.min(record.verifiedPrefixBytes, existingSize, manifest.archive.byteLength);
    record.verifiedPrefixBytes = prefix;
    record.bytesReceived = prefix;
    attemptStartBytes = prefix;
    if (existingSize !== prefix) await file.truncate(prefix);
    if (prefix > 0) {
      metric({
        event: "resume",
        packageId: manifest.packageId,
        status: "started",
        byteLength: manifest.archive.byteLength,
        retry: true,
      });
    }

    const estimate = await storage.estimate();
    const remainingArchiveBytes = manifest.archive.byteLength - prefix;
    if (estimate.available !== undefined && estimate.available < remainingArchiveBytes) {
      throw new DOMException(
        `Offline map needs ${remainingArchiveBytes} more archive bytes but only ${estimate.available} are available`,
        "QuotaExceededError",
      );
    }
    let hash = await hashPrefix(file, prefix, options.signal);
    if (prefix < manifest.archive.byteLength) {
      let response = await api.openArchive(
        manifest.packageId,
        prefix > 0 ? { start: prefix, etag: manifest.archive.etag } : undefined,
        options.signal,
      );
      const rangeStart = parseRangeStart(response.headers.get("content-range"));
      const resumeAccepted =
        prefix > 0 &&
        response.status === 206 &&
        rangeStart === prefix &&
        response.headers.get("etag") === manifest.archive.etag;
      // Only an ignored, mismatched or unsatisfiable range warrants starting over.
      // Other HTTP errors leave the verified prefix available for the next retry.
      if (prefix > 0 && !resumeAccepted && [200, 206, 416].includes(response.status)) {
        await response.body?.cancel();
        throwIfPaused(options.signal);
        await file.truncate(0);
        prefix = 0;
        record.bytesReceived = 0;
        record.verifiedPrefixBytes = 0;
        attemptStartBytes = 0;
        await file.flush();
        await storage.put(record);
        hash = sha256.create();
        response = await api.openArchive(manifest.packageId, undefined, options.signal);
      }
      if (
        !response.ok ||
        (prefix > 0 && response.status !== 206) ||
        (prefix === 0 && response.status !== 200)
      ) {
        await response.body?.cancel();
        throw new OfflinePackageApiError(
          `HTTP_${response.status}`,
          response.status,
          `Archive download returned HTTP ${response.status}`,
        );
      }
      if (response.headers.get("etag") !== manifest.archive.etag) {
        await response.body?.cancel();
        throw new Error("offline package archive ETag mismatch");
      }

      let lastPersistedAt = Date.now();
      report("downloading", startedAt);
      if (!response.body) throw new Error("offline package archive response has no body");
      const reader = response.body.getReader();
      try {
        while (true) {
          throwIfPaused(options.signal);
          const item = await reader.read();
          if (item.done) break;
          const chunk = item.value instanceof Uint8Array ? item.value : new Uint8Array(item.value);
          if (
            record.bytesReceived + pendingBytes + chunk.byteLength >
            manifest.archive.byteLength
          ) {
            throw new Error("offline package archive length mismatch");
          }
          await file.append(chunk);
          hash.update(chunk);
          pendingBytes += chunk.byteLength;
          if (
            pendingBytes >= PROGRESS_BYTES ||
            Date.now() - lastPersistedAt >= PROGRESS_INTERVAL_MS
          ) {
            await flushProgress(file);
            record.status = "downloading";
            record.updatedAt = Date.now();
            await storage.put(record);
            lastPersistedAt = Date.now();
            report("downloading", startedAt);
          }
        }
      } catch (error) {
        await reader.cancel().catch(() => {});
        throw error;
      } finally {
        reader.releaseLock();
      }
    }
    await flushProgress(file);
    if (record.bytesReceived !== manifest.archive.byteLength) {
      throw new Error("offline package archive length mismatch");
    }
    if (bytesToHex(hash.digest()) !== manifest.archive.sha256) {
      // None of this prefix is trustworthy after the whole-archive check fails.
      // Reset the durable counters even if truncating/flushing itself fails;
      // the next attempt will truncate the file to that zero-byte prefix.
      record.bytesReceived = 0;
      record.verifiedPrefixBytes = 0;
      await file.truncate(0);
      await file.flush();
      throw new Error("offline package archive checksum mismatch");
    }

    record.status = "verifying";
    verificationStarted = true;
    record.updatedAt = Date.now();
    await storage.put(record);
    metric({
      event: "verify",
      packageId: manifest.packageId,
      status: "started",
      byteLength: manifest.archive.byteLength,
      durationMs: Date.now() - startedAt,
    });
    report("verifying", startedAt);
    throwIfPaused(options.signal);
    await validateLocalPmtilesArchive(file, {
      bounds: manifest.coverage.bbox,
      minZoom: manifest.coverage.minZoom,
      maxZoom: manifest.coverage.maxZoom,
    });
    await validateStyles();
    await file.close();
    throwIfPaused(options.signal);
    await storage.finalize(manifest.packageId);
    record.status = "ready";
    record.bytesReceived = manifest.archive.byteLength;
    record.verifiedPrefixBytes = manifest.archive.byteLength;
    record.downloadedAt = Date.now();
    record.updatedAt = Date.now();
    await storage.put(record);
    notifyOfflinePackageChanged(manifest.packageId);
    metric({
      event: "download",
      packageId: manifest.packageId,
      status: "ready",
      byteLength: manifest.archive.byteLength,
      durationMs: record.downloadedAt ? record.downloadedAt - startedAt : Date.now() - startedAt,
    });
    report("ready", startedAt);
    return record;
  } catch (error) {
    if (file) {
      if (pendingBytes > 0) await flushProgress(file).catch(() => {});
      await file.close().catch(() => {});
    }
    const code = offlineErrorCode(error);
    const message = errorMessage(error);
    if (options.signal?.aborted && isAbort(error)) {
      record.status = "paused";
      record.updatedAt = Date.now();
      await storage.put(record);
      metric({
        event: "download",
        packageId: manifest.packageId,
        status: "paused",
        byteLength: manifest.archive.byteLength,
        durationMs: Date.now() - startedAt,
        errorCode: "ABORTED",
      });
      report("paused", startedAt, { code: "ABORTED", message: "Download paused" });
      return record;
    }
    record.status = "error";
    record.lastError = { code, message };
    record.updatedAt = Date.now();
    await storage.put(record);
    metric({
      event:
        code === "QUOTA"
          ? "quota"
          : /checksum/i.test(message)
            ? "checksum"
            : verificationStarted
              ? "verify"
              : "download",
      packageId: manifest.packageId,
      status: "error",
      byteLength: manifest.archive.byteLength,
      durationMs: Date.now() - startedAt,
      errorCode: code,
    });
    report("error", startedAt, record.lastError);
    throw error;
  }
}
