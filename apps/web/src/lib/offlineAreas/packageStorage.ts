import { INDEXED_DB_DATABASES, validateOfflineMapPackageManifest } from "@openmapx/core";
import { archivePackageRecordSchema } from "@openmapx/core/navigation";
import { sharedDatabase } from "../idbConnection";
import { isInstalledShell } from "../mobile/mobileShellEnvironment";
import {
  ARCHIVE_CORRUPT_MESSAGE,
  ARCHIVE_MISSING_MESSAGE,
  NativeOfflinePackageStorage,
} from "./nativeArchiveStorage";
import type {
  BrowserPackageRecord,
  OfflineArchiveFile,
  OfflinePackageEntry,
  OfflinePackageRecord,
  OfflinePackageStorage,
  OfflinePackageStorageEstimate,
} from "./types";

const DB_NAME = INDEXED_DB_DATABASES.offlinePackages;
const DB_VERSION = 1;
const PACKAGE_STORE = "packages";
const ARCHIVE_STORE = "archives";
const OPFS_DIRECTORY = "offline-packages";
const PACKAGE_ID_PATTERN = /^omp2-[0-9a-f]{64}$/;

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  copy.set(bytes);
  return copy.buffer;
}

interface StoredArchive {
  key: string;
  blob: Blob;
}

function assertPackageId(packageId: string): void {
  if (!PACKAGE_ID_PATTERN.test(packageId)) throw new Error("invalid offline package id");
}

function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

function opfsAvailable(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

const connectDatabase = () =>
  sharedDatabase(DB_NAME, DB_VERSION, (database) => {
    if (!database.objectStoreNames.contains(PACKAGE_STORE)) {
      database.createObjectStore(PACKAGE_STORE, { keyPath: "id" });
    }
    if (!database.objectStoreNames.contains(ARCHIVE_STORE)) {
      database.createObjectStore(ARCHIVE_STORE, { keyPath: "key" });
    }
  });
let openDatabase = connectDatabase();

async function idbRequest<T>(
  storeName: string,
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const database = await openDatabase();
  return await new Promise<T>((resolve, reject) => {
    const transaction = database.transaction(storeName, mode);
    const request = operation(transaction.objectStore(storeName));
    let result: T;
    request.onsuccess = () => {
      result = request.result;
    };
    request.onerror = () => reject(request.error ?? new Error("offline database request failed"));
    transaction.oncomplete = () => resolve(result);
    transaction.onerror = () =>
      reject(transaction.error ?? new Error("offline database transaction failed"));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error("offline database transaction aborted"));
  });
}

async function readArchiveBlob(key: string): Promise<Blob | undefined> {
  const value = await idbRequest<StoredArchive | undefined>(ARCHIVE_STORE, "readonly", (store) =>
    store.get(key),
  );
  return value?.blob;
}

async function writeArchiveBlob(key: string, blob: Blob): Promise<void> {
  await idbRequest(ARCHIVE_STORE, "readwrite", (store) =>
    store.put({ key, blob } satisfies StoredArchive),
  );
}

async function deleteArchiveBlob(key: string): Promise<void> {
  await idbRequest(ARCHIVE_STORE, "readwrite", (store) => store.delete(key));
}

class BlobArchiveFile implements OfflineArchiveFile {
  private readonly chunks: Uint8Array[];
  private readonly chunkEnds: number[];
  private currentSize: number;
  private closed = false;
  private dirty = false;

  constructor(
    initial: Uint8Array,
    private readonly persist: (bytes: Uint8Array) => Promise<void>,
  ) {
    if (initial.byteLength > 0) {
      this.chunks = [initial.slice()];
      this.chunkEnds = [initial.byteLength];
      this.currentSize = initial.byteLength;
    } else {
      this.chunks = [];
      this.chunkEnds = [];
      this.currentSize = 0;
    }
  }

  async size(): Promise<number> {
    this.assertOpen();
    return this.currentSize;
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
    const end = Math.min(this.currentSize, offset + length);
    if (offset >= end) return new Uint8Array(0);
    const result = new Uint8Array(end - offset);
    let lo = 0;
    let hi = this.chunkEnds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.chunkEnds[mid] ?? 0) <= offset) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    let pos = offset;
    let destOffset = 0;
    for (let i = lo; i < this.chunks.length && pos < end; i++) {
      const chunk = this.chunks[i];
      const chunkEnd = this.chunkEnds[i];
      if (!chunk || chunkEnd === undefined) break;
      const chunkStart = chunkEnd - chunk.byteLength;
      const sliceStart = pos - chunkStart;
      const sliceEnd = Math.min(chunk.byteLength, end - chunkStart);
      result.set(chunk.subarray(sliceStart, sliceEnd), destOffset);
      const copied = sliceEnd - sliceStart;
      pos += copied;
      destOffset += copied;
    }
    return result;
  }

  async append(chunk: Uint8Array): Promise<void> {
    this.assertOpen();
    if (chunk.byteLength === 0) return;
    this.chunks.push(chunk.slice());
    this.currentSize += chunk.byteLength;
    this.chunkEnds.push(this.currentSize);
    this.dirty = true;
  }

  async truncate(size: number): Promise<void> {
    this.assertOpen();
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid offline archive size");
    if (size >= this.currentSize) {
      this.dirty = true;
      return;
    }
    if (size === 0) {
      this.chunks.length = 0;
      this.chunkEnds.length = 0;
      this.currentSize = 0;
      this.dirty = true;
      return;
    }
    let lo = 0;
    let hi = this.chunkEnds.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if ((this.chunkEnds[mid] ?? 0) < size) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const chunk = this.chunks[lo];
    const chunkEnd = this.chunkEnds[lo];
    if (chunk && chunkEnd !== undefined) {
      const chunkStart = chunkEnd - chunk.byteLength;
      const keep = size - chunkStart;
      this.chunks.length = lo + 1;
      this.chunkEnds.length = lo + 1;
      if (keep < chunk.byteLength) {
        this.chunks[lo] = chunk.slice(0, keep);
        this.chunkEnds[lo] = size;
      }
    }
    this.currentSize = size;
    this.dirty = true;
  }

  async flush(): Promise<void> {
    this.assertOpen();
    if (!this.dirty) return;
    await this.persist(this.toBytes());
    this.dirty = false;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
  }

  private toBytes(): Uint8Array {
    const result = new Uint8Array(this.currentSize);
    let offset = 0;
    for (const chunk of this.chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("offline archive file is closed");
  }
}

class IndexedDbBlobArchiveFile implements OfflineArchiveFile {
  private readonly pendingChunks: ArrayBuffer[] = [];
  private currentSize: number;
  private closed = false;
  private dirty = false;

  constructor(
    private blob: Blob,
    private readonly persist: (blob: Blob) => Promise<void>,
  ) {
    this.currentSize = blob.size;
  }

  async size(): Promise<number> {
    this.assertOpen();
    return this.currentSize;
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
    const blob = this.materializeBlob();
    return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer());
  }

  async append(chunk: Uint8Array): Promise<void> {
    this.assertOpen();
    if (chunk.byteLength === 0) return;
    this.pendingChunks.push(toArrayBuffer(chunk));
    this.currentSize += chunk.byteLength;
    this.dirty = true;
  }

  async truncate(size: number): Promise<void> {
    this.assertOpen();
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid offline archive size");
    this.blob = this.materializeBlob().slice(0, size);
    this.currentSize = this.blob.size;
    this.dirty = true;
  }

  async flush(): Promise<void> {
    this.assertOpen();
    if (!this.dirty) return;
    await this.persist(this.materializeBlob());
    this.dirty = false;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
  }

  private materializeBlob(): Blob {
    if (this.pendingChunks.length > 0) {
      this.blob =
        this.blob.size > 0
          ? new Blob([this.blob, ...this.pendingChunks])
          : new Blob(this.pendingChunks);
      this.pendingChunks.length = 0;
    }
    return this.blob;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("offline archive file is closed");
  }
}

/** Read a finalized IndexedDB Blob in bounded slices instead of copying it all into RAM. */
class ReadonlyBlobArchiveFile implements OfflineArchiveFile {
  private closed = false;

  constructor(private readonly blob: Blob) {}

  async size(): Promise<number> {
    this.assertOpen();
    return this.blob.size;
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
    return new Uint8Array(await this.blob.slice(offset, offset + length).arrayBuffer());
  }

  async append(): Promise<void> {
    throw new Error("finalized offline archive is read-only");
  }

  async truncate(): Promise<void> {
    throw new Error("finalized offline archive is read-only");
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

type OpfsFileHandle = FileSystemFileHandle & {
  move?: (name: string) => Promise<void>;
};

class OpfsArchiveFile implements OfflineArchiveFile {
  private writable: FileSystemWritableFileStream | undefined;
  private currentSizePromise: Promise<number>;
  private closed = false;

  constructor(private readonly handle: OpfsFileHandle) {
    this.currentSizePromise = this.handle.getFile().then((file) => file.size);
  }

  async size(): Promise<number> {
    this.assertOpen();
    return await this.currentSizePromise;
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
    const file = await this.handle.getFile();
    return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  }

  async append(chunk: Uint8Array): Promise<void> {
    this.assertOpen();
    if (chunk.byteLength === 0) return;
    const writer = await this.getWritable();
    const offset = await this.currentSizePromise;
    await writer.seek(offset);
    await writer.write(toArrayBuffer(chunk));
    this.currentSizePromise = Promise.resolve(offset + chunk.byteLength);
  }

  async truncate(size: number): Promise<void> {
    this.assertOpen();
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid offline archive size");
    const writer = await this.getWritable();
    await writer.truncate(size);
    this.currentSizePromise = Promise.resolve(size);
  }

  async flush(): Promise<void> {
    this.assertOpen();
    if (!this.writable) return;
    const writer = this.writable;
    this.writable = undefined;
    await writer.close();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.flush();
    this.closed = true;
  }

  private async getWritable(): Promise<FileSystemWritableFileStream> {
    if (!this.writable) {
      this.writable = await this.handle.createWritable({ keepExistingData: true });
    }
    return this.writable;
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("offline archive file is closed");
  }
}

function stillReady(record: OfflinePackageRecord | undefined, updatedAt: number) {
  return record?.status === "ready" && record.updatedAt === updatedAt;
}

export class MemoryOfflinePackageStorage implements OfflinePackageStorage {
  private readonly records = new Map<string, OfflinePackageRecord>();
  private readonly partial = new Map<string, Uint8Array>();
  private readonly ready = new Map<string, Uint8Array>();

  async list(): Promise<OfflinePackageRecord[]> {
    return [...this.records.values()]
      .map((record) => structuredClone(record))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async get(packageId: string): Promise<OfflinePackageRecord | undefined> {
    const record = this.records.get(packageId);
    return record ? structuredClone(record) : undefined;
  }

  async put(record: OfflinePackageRecord, reconcileFrom?: number): Promise<void> {
    validateOfflineMapPackageManifest(record.manifest);
    if (reconcileFrom !== undefined && !stillReady(this.records.get(record.id), reconcileFrom))
      return;
    this.records.set(record.id, structuredClone(record));
  }

  async delete(packageId: string): Promise<void> {
    this.records.delete(packageId);
    this.partial.delete(packageId);
    this.ready.delete(packageId);
  }

  async openPartial(packageId: string): Promise<OfflineArchiveFile> {
    assertPackageId(packageId);
    const existing = this.partial.get(packageId) ?? new Uint8Array();
    return new BlobArchiveFile(existing, async (bytes) => {
      this.partial.set(packageId, bytes);
    });
  }

  async finalize(packageId: string): Promise<void> {
    assertPackageId(packageId);
    const bytes = this.partial.get(packageId);
    if (!bytes) throw new Error("offline package partial archive is missing");
    this.ready.set(packageId, bytes);
    this.partial.delete(packageId);
  }

  async openReady(packageId: string): Promise<OfflineArchiveFile> {
    assertPackageId(packageId);
    const bytes = this.ready.get(packageId);
    if (!bytes) throw new DOMException("offline package archive is not ready", "NotFoundError");
    return new BlobArchiveFile(bytes, async () => {});
  }

  async estimate(): Promise<OfflinePackageStorageEstimate> {
    return {};
  }
}

function decodeBrowserRecord(value: BrowserPackageRecord): OfflinePackageRecord | undefined {
  const { recordVersion, byteStore, ...record } = value;
  if (recordVersion !== 1 || (byteStore !== "indexeddb" && byteStore !== "opfs")) return;
  const parsed = archivePackageRecordSchema.safeParse(record);
  return parsed.success ? record : undefined;
}

function isMissing(error: unknown) {
  return error instanceof DOMException && error.name === "NotFoundError";
}

export class IndexedDbOfflinePackageStorage implements OfflinePackageStorage {
  async list(): Promise<OfflinePackageEntry[]> {
    const records = await idbRequest<BrowserPackageRecord[]>(PACKAGE_STORE, "readonly", (store) =>
      store.getAll(),
    );
    const reconciled = await Promise.all(
      records.map(async (value): Promise<OfflinePackageEntry | undefined> => {
        const record = decodeBrowserRecord(value);
        if (!record)
          return {
            status: "unsupported",
            id: value.id,
            name: typeof value.name === "string" && value.name ? value.name : String(value.id),
            updatedAt: 0,
            bytesReceived: 0,
          };
        if (record.status !== "ready") return record;
        let readySize: number;
        let partialSize: number;
        try {
          readySize = await this.archiveSize(value, "ready");
          if (readySize === record.manifest.archive.byteLength) return record;
          partialSize = await this.archiveSize(value, "partial");
        } catch {
          // A permission change or temporary I/O failure is not evidence of eviction.
          return {
            ...record,
            status: "error",
            lastError: { code: "STORAGE_UNAVAILABLE", message: "Cannot access map storage." },
          };
        }
        const next: OfflinePackageRecord = {
          ...record,
          status: "error",
          bytesReceived: partialSize,
          verifiedPrefixBytes: Math.min(record.verifiedPrefixBytes, partialSize),
          updatedAt: Date.now(),
          lastError: readySize
            ? { code: "ARCHIVE_CORRUPT", message: ARCHIVE_CORRUPT_MESSAGE }
            : { code: "ARCHIVE_MISSING", message: ARCHIVE_MISSING_MESSAGE },
        };
        return this.write(next, record.updatedAt);
      }),
    );
    return reconciled
      .filter((entry) => entry !== undefined)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private async stored(packageId: string) {
    return idbRequest<BrowserPackageRecord | undefined>(PACKAGE_STORE, "readonly", (store) =>
      store.get(packageId),
    );
  }

  async get(packageId: string): Promise<OfflinePackageRecord | undefined> {
    assertPackageId(packageId);
    const value = await this.stored(packageId);
    if (!value) return;
    const record = decodeBrowserRecord(value);
    if (!record) throw new Error("Unsupported offline package record");
    return record;
  }

  private async usesOpfs(packageId: string) {
    const value = await this.stored(packageId);
    if (!value || !decodeBrowserRecord(value))
      throw new Error("Missing or unsupported offline package record");
    return value.byteStore === "opfs";
  }

  async put(record: OfflinePackageRecord, reconcileFrom?: number): Promise<void> {
    await this.write(record, reconcileFrom);
  }

  private async write(record: OfflinePackageRecord, reconcileFrom?: number) {
    assertPackageId(record.id);
    archivePackageRecordSchema.parse(record);
    // Inspect and replace in one transaction so another tab cannot race an upgrade.
    let unsupported = false;
    let result: OfflinePackageRecord | undefined = record;
    await idbRequest(PACKAGE_STORE, "readwrite", (store) => {
      const request = store.get(record.id);
      request.addEventListener("success", () => {
        const existing: BrowserPackageRecord | undefined = request.result;
        const current = existing && decodeBrowserRecord(existing);
        if (existing && !current) {
          unsupported = true;
          return;
        }
        // A file or font check can finish after another tab removes or replaces this area.
        if (reconcileFrom !== undefined && !stillReady(current, reconcileFrom)) {
          result = current;
          return;
        }
        store.put({
          ...record,
          recordVersion: 1,
          byteStore: existing?.byteStore ?? (opfsAvailable() ? "opfs" : "indexeddb"),
        } satisfies BrowserPackageRecord);
      });
      return request;
    });
    if (unsupported) throw new Error("Unsupported offline package record");
    return result;
  }

  async delete(packageId: string): Promise<void> {
    const value = await this.stored(packageId);
    if (!value) {
      assertPackageId(packageId);
      return;
    }
    // Only safe identifiers may become filenames, even for an unknown format.
    const safeName = /^[a-zA-Z0-9_-]+$/.test(packageId);
    if (
      safeName &&
      (value.byteStore === "opfs" || (value.byteStore !== "indexeddb" && opfsAvailable()))
    ) {
      const directory = await this.getOpfsDirectory();
      for (const name of [`${packageId}.pmtiles`, `${packageId}.pmtiles.part`]) {
        try {
          await directory.removeEntry(name);
        } catch (error) {
          if (!isMissing(error)) throw error;
        }
      }
    }
    if (value.byteStore !== "opfs") {
      await Promise.all([
        deleteArchiveBlob(this.archiveKey(packageId, "ready")),
        deleteArchiveBlob(this.archiveKey(packageId, "partial")),
      ]);
    }
    await idbRequest(PACKAGE_STORE, "readwrite", (store) => store.delete(packageId));
  }

  async discardArchiveFile(packageId: string, stage: "ready" | "partial"): Promise<void> {
    assertPackageId(packageId);
    if (await this.usesOpfs(packageId)) {
      const directory = await this.getOpfsDirectory();
      try {
        await directory.removeEntry(`${packageId}.pmtiles${stage === "partial" ? ".part" : ""}`);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    } else {
      await deleteArchiveBlob(this.archiveKey(packageId, stage));
    }
  }

  async openPartial(packageId: string): Promise<OfflineArchiveFile> {
    assertPackageId(packageId);
    if (await this.usesOpfs(packageId)) {
      const directory = await this.getOpfsDirectory();
      const handle = (await directory.getFileHandle(`${packageId}.pmtiles.part`, {
        create: true,
      })) as OpfsFileHandle;
      return new OpfsArchiveFile(handle);
    }
    const blob = (await readArchiveBlob(this.archiveKey(packageId, "partial"))) ?? new Blob();
    return new IndexedDbBlobArchiveFile(blob, async (next) => {
      await writeArchiveBlob(this.archiveKey(packageId, "partial"), next);
    });
  }

  async finalize(packageId: string): Promise<void> {
    assertPackageId(packageId);
    if (await this.usesOpfs(packageId)) {
      const directory = await this.getOpfsDirectory();
      const partial = (await directory.getFileHandle(
        `${packageId}.pmtiles.part`,
      )) as OpfsFileHandle;
      const move = partial.move;
      if (typeof move === "function") {
        await move.call(partial, `${packageId}.pmtiles`);
        return;
      }
      const source = await partial.getFile();
      const targetName = `${packageId}.pmtiles`;
      let target: FileSystemFileHandle;
      let targetCreated = false;
      try {
        target = await directory.getFileHandle(targetName);
      } catch (error) {
        if (!(error instanceof DOMException) || error.name !== "NotFoundError") throw error;
        target = await directory.getFileHandle(targetName, { create: true });
        targetCreated = true;
      }
      let writable: FileSystemWritableFileStream | undefined;
      try {
        writable = await target.createWritable();
        await writable.write(source);
        await writable.close();
      } catch (error) {
        // Creating the target exposes an empty file before the copy commits.
        // Keep the partial resumable and remove the failed ready target.
        await writable?.abort().catch(() => {});
        if (targetCreated) await directory.removeEntry(targetName).catch(() => {});
        throw error;
      }
      await directory.removeEntry(`${packageId}.pmtiles.part`);
      return;
    }
    const blob = await readArchiveBlob(this.archiveKey(packageId, "partial"));
    if (!blob) throw new Error("offline package partial archive is missing");
    await writeArchiveBlob(this.archiveKey(packageId, "ready"), blob);
    await deleteArchiveBlob(this.archiveKey(packageId, "partial"));
  }

  async openReady(packageId: string): Promise<OfflineArchiveFile> {
    assertPackageId(packageId);
    if (await this.usesOpfs(packageId)) {
      const directory = await this.getOpfsDirectory();
      const handle = await directory.getFileHandle(`${packageId}.pmtiles`);
      return new ReadonlyBlobArchiveFile(await handle.getFile());
    }
    const blob = await readArchiveBlob(this.archiveKey(packageId, "ready"));
    if (!blob) throw new DOMException("offline package archive is not ready", "NotFoundError");
    return new ReadonlyBlobArchiveFile(blob);
  }

  async estimate(): Promise<OfflinePackageStorageEstimate> {
    if (typeof navigator === "undefined" || !navigator.storage?.estimate) return {};
    const estimate = await navigator.storage.estimate();
    return {
      usage: estimate.usage,
      quota: estimate.quota,
      available:
        estimate.quota !== undefined && estimate.usage !== undefined
          ? Math.max(0, estimate.quota - estimate.usage)
          : undefined,
    };
  }

  private async getOpfsDirectory(): Promise<FileSystemDirectoryHandle> {
    if (!opfsAvailable()) throw new Error("OPFS unavailable");
    try {
      const root = await navigator.storage.getDirectory();
      return await root.getDirectoryHandle(OPFS_DIRECTORY, { create: true });
    } catch (error) {
      // Only a missing file inside an accessible directory establishes eviction.
      if (isMissing(error)) throw new Error("OPFS directory unavailable", { cause: error });
      throw error;
    }
  }

  private archiveKey(packageId: string, state: "ready" | "partial"): string {
    return `${packageId}:${state}`;
  }

  private async archiveSize(
    record: BrowserPackageRecord,
    state: "ready" | "partial",
  ): Promise<number> {
    if (record.byteStore === "indexeddb")
      return (await readArchiveBlob(this.archiveKey(record.id, state)))?.size ?? 0;
    const directory = await this.getOpfsDirectory();
    try {
      const handle = await directory.getFileHandle(
        `${record.id}.pmtiles${state === "partial" ? ".part" : ""}`,
      );
      return (await handle.getFile()).size;
    } catch (error) {
      if (!isMissing(error)) throw error;
      return 0;
    }
  }
}

let defaultStorage: OfflinePackageStorage | undefined;

export function createOfflinePackageStorage(): OfflinePackageStorage {
  if (defaultStorage) return defaultStorage;
  if (isInstalledShell()) {
    defaultStorage = new NativeOfflinePackageStorage();
  } else if (!idbAvailable()) {
    defaultStorage = new MemoryOfflinePackageStorage();
  } else {
    defaultStorage = new IndexedDbOfflinePackageStorage();
  }
  return defaultStorage;
}

export function resetOfflinePackageStorageForTests(): void {
  defaultStorage = undefined;
  openDatabase = connectDatabase();
}
