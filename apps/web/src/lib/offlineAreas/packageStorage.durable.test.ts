import { Blob } from "node:buffer";
import { locks } from "node:worker_threads";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nth } from "@/test";
import { createPlatformOpfs } from "../../test/platformOpfs";
import { clearPrivateDeviceData } from "../accountDeletionCleanup";
import { idbKeys, idbSet } from "../idbStore";
import { createOfflinePackageApi } from "./packageApi";
import { downloadOfflinePackage } from "./packageDownload";
import {
  createOfflinePackageStorage,
  IndexedDbOfflinePackageStorage,
  MemoryOfflinePackageStorage,
  resetOfflinePackageStorageForTests,
} from "./packageStorage";
import { ensureOfflinePackageRuntime, resetOfflinePackageRuntime } from "./runtime";
import type { OfflinePackageRecord } from "./types";

const packageId = `omp2-${"a".repeat(64)}`;
function record(id = packageId): OfflinePackageRecord {
  return {
    id,
    name: "Fixture",
    status: "paused",
    bytesReceived: 3,
    bytesTotal: 3,
    verifiedPrefixBytes: 3,
    createdAt: 1,
    updatedAt: 2,
    manifest: {
      schemaVersion: 2,
      packageId: id,
      requestKey: "fixture",
      dataset: {
        id: "openmapx",
        version: "dataset-v1",
        generatedAt: "2026-08-03T00:00:00.000Z",
        sourceMaxZoom: 14,
        tileSchema: "openmaptiles",
      },
      coverage: { bbox: { west: 0, south: 0, east: 1, north: 1 }, minZoom: 1, maxZoom: 14 },
      archive: {
        url: `/api/offline/packages/${id}/archive`,
        contentType: "application/vnd.pmtiles",
        byteLength: 3,
        sha256: "a".repeat(64),
        etag: `sha256-${"a".repeat(64)}`,
      },
      glyphs: {
        version: "glyphs-v1",
        urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
      },
      attribution: ["© OpenStreetMap contributors"],
    },
  };
}

const connections: IDBDatabase[] = [];
function reopen() {
  for (const database of connections.splice(0)) database.close();
  resetOfflinePackageStorageForTests();
  return new IndexedDbOfflinePackageStorage();
}

beforeEach(() => {
  resetOfflinePackageStorageForTests();
  const factory = new IDBFactory();
  const open = factory.open.bind(factory);
  vi.spyOn(factory, "open").mockImplementation((name, version) => {
    const request = open(name as string, version as number | undefined);
    request.addEventListener("success", () => connections.push(request.result));
    return request;
  });
  vi.stubGlobal("indexedDB", factory);
  vi.stubGlobal("Blob", Blob);
  vi.stubGlobal("navigator", { storage: {} });
});
afterEach(() => {
  resetOfflinePackageRuntime();
  reopen();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

for (const backend of ["blob", "opfs-move", "opfs-copy"] as const) {
  describe(`durable storage: ${backend}`, () => {
    let opfs: ReturnType<typeof createPlatformOpfs>;
    beforeEach(() => {
      opfs = createPlatformOpfs(backend === "opfs-move");
      if (backend !== "blob") vi.stubGlobal("navigator", { storage: opfs.storage });
    });

    it("persists independent metadata snapshots across database reopen", async () => {
      const storage = new IndexedDbOfflinePackageStorage();
      const original = record();
      await storage.put(original);
      original.name = "mutated";
      const fresh = reopen();
      expect(await fresh.get(packageId)).toEqual(record());
      const result = nth(await fresh.list(), 0);
      result.name = "also mutated";
      expect((await fresh.get(packageId))?.name).toBe("Fixture");
    });

    it("flushes append, reopens, truncates and finalizes exact bytes", async () => {
      let storage = new IndexedDbOfflinePackageStorage();
      await storage.put(record());
      const partial = await storage.openPartial(packageId);
      await partial.append(new Uint8Array([10, 20]));
      await partial.flush();
      await expect(storage.openReady(packageId)).rejects.toThrow();
      await partial.append(new Uint8Array([30, 40]));
      await partial.close();
      storage = reopen();
      const resumed = await storage.openPartial(packageId);
      expect(await resumed.read(0, 10)).toEqual(new Uint8Array([10, 20, 30, 40]));
      await resumed.truncate(3);
      await resumed.close();
      await storage.finalize(packageId);
      storage = reopen();
      const ready = await storage.openReady(packageId);
      expect(await ready.size()).toBe(3);
      expect(await ready.read(1, 20)).toEqual(new Uint8Array([20, 30]));
      await ready.close();
      expect(await (await storage.openPartial(packageId)).size()).toBe(0);
    });

    it("deletes metadata and both partial and ready bytes", async () => {
      const storage = new IndexedDbOfflinePackageStorage();
      await storage.put(record());
      const partial = await storage.openPartial(packageId);
      await partial.append(new Uint8Array([1, 2, 3]));
      await partial.close();
      await storage.finalize(packageId);
      const nextPartial = await storage.openPartial(packageId);
      await nextPartial.append(new Uint8Array([4]));
      await nextPartial.close();
      await storage.delete(packageId);
      const fresh = reopen();
      expect(await fresh.get(packageId)).toBeUndefined();
      expect(await fresh.list()).toEqual([]);
      await expect(fresh.openReady(packageId)).rejects.toThrow();
      await fresh.put(record());
      expect(await (await fresh.openPartial(packageId)).size()).toBe(0);
    });

    it.each([2, 4])("rejects a ready archive with %i bytes instead of three", async (length) => {
      const storage = new IndexedDbOfflinePackageStorage();
      await storage.put({ ...record(), status: "ready" });
      const partial = await storage.openPartial(packageId);
      await partial.append(new Uint8Array(length));
      await partial.close();
      await storage.finalize(packageId);

      expect(await reopen().list()).toMatchObject([
        {
          status: "error",
          bytesReceived: 0,
          verifiedPrefixBytes: 0,
          lastError: { code: "ARCHIVE_CORRUPT" },
        },
      ]);
      expect((await reopen().get(packageId))?.status).toBe("error");
    });

    it.each([0, 1])(
      "frees a listed corrupt archive before checking space and keeps a %i byte prefix",
      async (prefix) => {
        const storage = new IndexedDbOfflinePackageStorage();
        const area = record();
        await storage.put({ ...area, status: "ready", downloadedAt: 2 });
        const file = await storage.openPartial(packageId);
        await file.append(new Uint8Array(4));
        await file.close();
        await storage.finalize(packageId);
        if (prefix) {
          const partial = await storage.openPartial(packageId);
          await partial.append(new Uint8Array([7]));
          await partial.close();
        }
        expect(await storage.list()).toMatchObject([
          { lastError: { code: "ARCHIVE_CORRUPT" }, bytesReceived: prefix },
        ]);

        const retry = reopen();
        const estimate = vi.spyOn(retry, "estimate").mockImplementation(async () => {
          await expect(retry.openReady(packageId)).rejects.toMatchObject({ name: "NotFoundError" });
          return { available: area.bytesTotal - prefix };
        });
        const api = createOfflinePackageApi();
        const open = vi
          .spyOn(api, "openArchive")
          .mockResolvedValue(new Response(null, { status: 503 }));
        await expect(downloadOfflinePackage(api, retry, area.manifest)).rejects.toMatchObject({
          status: 503,
        });
        expect(estimate).toHaveBeenCalledOnce();
        expect(open).toHaveBeenCalledWith(
          packageId,
          prefix ? { start: prefix, etag: area.manifest.archive.etag } : undefined,
          undefined,
        );
        expect(await reopen().get(packageId)).toMatchObject({
          name: area.name,
          createdAt: area.createdAt,
          verifiedPrefixBytes: prefix,
          downloadedAt: undefined,
        });
      },
    );

    it("reconciles missing ready archives and clamps verified prefix to durable partial", async () => {
      const storage = new IndexedDbOfflinePackageStorage();
      await storage.put({ ...record(), status: "ready" });
      const partial = await storage.openPartial(packageId);
      await partial.append(new Uint8Array([7, 8]));
      await partial.close();
      expect(await storage.list()).toEqual([
        expect.objectContaining({
          status: "error",
          bytesReceived: 2,
          verifiedPrefixBytes: 2,
          lastError: expect.objectContaining({ code: "ARCHIVE_MISSING" }),
        }),
      ]);
      expect((await reopen().get(packageId))?.status).toBe("error");
    });

    if (backend === "opfs-copy") {
      it.each(["create", "write", "close"] as const)(
        "preserves resumable bytes and hides ready archive after rejected copy %s",
        async (failure) => {
          const storage = new IndexedDbOfflinePackageStorage();
          await storage.put(record());
          const partial = await storage.openPartial(packageId);
          await partial.append(new Uint8Array([1, 2, 3]));
          await partial.close();
          opfs.failures.set(`${packageId}.pmtiles`, failure);
          await expect(storage.finalize(packageId)).rejects.toThrow();
          const fresh = reopen();
          await expect(fresh.openReady(packageId)).rejects.toThrow();
          expect(await (await fresh.openPartial(packageId)).read(0, 3)).toEqual(
            new Uint8Array([1, 2, 3]),
          );
        },
      );
    }

    if (backend === "opfs-copy") {
      it("retains an existing ready archive when replacing it fails", async () => {
        const storage = new IndexedDbOfflinePackageStorage();
        await storage.put(record());
        const partial = await storage.openPartial(packageId);
        await partial.append(new Uint8Array([1, 2]));
        await partial.close();
        await storage.finalize(packageId);
        const replacement = await storage.openPartial(packageId);
        await replacement.append(new Uint8Array([9]));
        await replacement.close();
        opfs.failures.set(`${packageId}.pmtiles`, "write");
        await expect(storage.finalize(packageId)).rejects.toThrow();
        expect(await (await reopen().openReady(packageId)).read(0, 3)).toEqual(
          new Uint8Array([1, 2]),
        );
      });
    }

    if (backend === "opfs-move") {
      it("retains partial bytes when the atomic move rejects", async () => {
        const storage = new IndexedDbOfflinePackageStorage();
        await storage.put(record());
        const partial = await storage.openPartial(packageId);
        await partial.append(new Uint8Array([4, 5]));
        await partial.close();
        opfs.failures.set(`${packageId}.pmtiles.part`, "move");
        await expect(storage.finalize(packageId)).rejects.toThrow("move rejected");
        const fresh = reopen();
        await expect(fresh.openReady(packageId)).rejects.toThrow();
        expect(await (await fresh.openPartial(packageId)).read(0, 3)).toEqual(
          new Uint8Array([4, 5]),
        );
      });
    }

    if (backend === "blob") {
      it("buffers many appended chunks without nested Blob stack overflows and isolates mutations", async () => {
        const storage = new IndexedDbOfflinePackageStorage();
        await storage.put(record());
        const partial = await storage.openPartial(packageId);

        const chunkCount = 1500;
        const chunkSize = 16;
        const expected = new Uint8Array(chunkCount * chunkSize);
        const scratch = new Uint8Array(chunkSize);
        for (let i = 0; i < chunkCount; i++) {
          for (let j = 0; j < chunkSize; j++) {
            scratch[j] = (i * 13 + j) & 0xff;
          }
          expected.set(scratch, i * chunkSize);
          await partial.append(scratch);
          // Mutate caller buffer immediately after append
          scratch.fill(0xff);
        }

        expect(await partial.size()).toBe(expected.byteLength);
        expect(await partial.read(0, 32)).toEqual(expected.subarray(0, 32));
        expect(await partial.read(12_000, 64)).toEqual(expected.subarray(12_000, 12_064));
        expect(await partial.read(expected.byteLength - 20, 40)).toEqual(
          expected.subarray(expected.byteLength - 20),
        );

        await partial.truncate(expected.byteLength + 100);
        expect(await partial.size()).toBe(expected.byteLength);

        await partial.truncate(100);
        expect(await partial.size()).toBe(100);
        await partial.append(new Uint8Array([9, 8, 7]));
        await partial.close();

        const fresh = reopen();
        const resumed = await fresh.openPartial(packageId);
        expect(await resumed.size()).toBe(103);
        expect(await resumed.read(96, 10)).toEqual(
          new Uint8Array([...expected.subarray(96, 100), 9, 8, 7]),
        );
        await resumed.close();
      });
    }

    if (backend !== "blob") {
      it("preserves committed partial bytes when writable close rejects", async () => {
        const storage = new IndexedDbOfflinePackageStorage();
        await storage.put(record());
        const partial = await storage.openPartial(packageId);
        await partial.append(new Uint8Array([1]));
        await partial.flush();
        await partial.append(new Uint8Array([2]));
        opfs.failures.set(`${packageId}.pmtiles.part`, "close");
        await expect(partial.close()).rejects.toThrow("close rejected");
        const fresh = reopen();
        await expect(fresh.openReady(packageId)).rejects.toThrow();
        expect(await (await fresh.openPartial(packageId)).read(0, 3)).toEqual(new Uint8Array([1]));
      });
    }
  });
}

it("account cleanup deletes the names another tab stored meanwhile", async () => {
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
  await createOfflinePackageStorage().put(record());
  await idbSet(`openmapx:offline:search-index:${packageId}/14/0/0`, {});
  const failures = await clearPrivateDeviceData({
    queryClient: { clear: vi.fn() },
    // Finished before the other tab stored them.
    clearIdb: async () => {},
    clearExtensionDatabases: async () => {},
  });
  expect(failures).toEqual({ failures: 0 });
  expect(await idbKeys("openmapx:")).toEqual([]);
});

it.each([true, false])(
  "reports incomplete account cleanup during a download (Web Locks: %s)",
  async (webLocks) => {
    if (webLocks) vi.stubGlobal("navigator", { storage: {}, locks });
    const storage = createOfflinePackageStorage();
    const other = record(`omp2-${"b".repeat(64)}`);
    await storage.put(other);
    const cleanup = () =>
      clearPrivateDeviceData({
        queryClient: { clear: vi.fn() },
        clearIdb: async () => {},
        clearExtensionDatabases: async () => {},
      });
    let duringDownload: { failures: number } | undefined;
    const api = createOfflinePackageApi();
    api.openArchive = async () => {
      duringDownload = await cleanup();
      return new Response(null, { status: 503 });
    };
    await expect(downloadOfflinePackage(api, storage, record().manifest)).rejects.toMatchObject({
      status: 503,
    });
    expect(duringDownload).toEqual({ failures: 1 });
    expect(await storage.get(other.id)).toBeUndefined();
    expect((await storage.get(packageId))?.status).toBe("error");
    expect(await cleanup()).toEqual({ failures: 0 });
    expect(await reopen().get(packageId)).toBeUndefined();
  },
);

it("uses durable factory only when IndexedDB is available", () => {
  expect(createOfflinePackageStorage()).toBeInstanceOf(IndexedDbOfflinePackageStorage);
  resetOfflinePackageStorageForTests();
  vi.stubGlobal("indexedDB", undefined);
  expect(createOfflinePackageStorage()).toBeInstanceOf(MemoryOfflinePackageStorage);
});

it("rejects invalid IDs, invalid manifests and mismatched record IDs", async () => {
  const storage = new IndexedDbOfflinePackageStorage();
  for (const method of ["get", "delete", "openPartial", "openReady", "finalize"] as const) {
    await expect(storage[method]("../invalid")).rejects.toThrow("invalid offline package id");
  }
  await expect(
    storage.put({
      ...record(),
      manifest: { ...record().manifest, schemaVersion: 1 },
    } as unknown as OfflinePackageRecord),
  ).rejects.toThrow();
  await expect(storage.put({ ...record(), id: `omp2-${"b".repeat(64)}` })).rejects.toThrow(
    "mismatch",
  );
  expect(await storage.list()).toEqual([]);
});

it("rejects metadata transactions aborted after request success without committing", async () => {
  const original = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = original.call(this, value, key as IDBValidKey | undefined);
    request.addEventListener("success", () => this.transaction.abort());
    return request;
  });
  const storage = new IndexedDbOfflinePackageStorage();
  await expect(storage.put(record())).rejects.toThrow("aborted");
  expect(await storage.get(packageId)).toBeUndefined();
});

it("rejects a quota error during Blob finalization and retains the durable partial", async () => {
  const storage = new IndexedDbOfflinePackageStorage();
  await storage.put(record());
  const partial = await storage.openPartial(packageId);
  await partial.append(new Uint8Array([1, 2, 3]));
  await partial.close();
  const original = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    if (this.name === "archives" && (value as { key?: string }).key === `${packageId}:ready`)
      throw new DOMException("quota", "QuotaExceededError");
    return original.call(this, value, key as IDBValidKey | undefined);
  });
  await expect(storage.finalize(packageId)).rejects.toMatchObject({ name: "QuotaExceededError" });
  const fresh = reopen();
  await expect(fresh.openReady(packageId)).rejects.toThrow();
  expect(await (await fresh.openPartial(packageId)).read(0, 3)).toEqual(new Uint8Array([1, 2, 3]));
});

it("retains Blob partial bytes when the ready transaction aborts after write success", async () => {
  const storage = new IndexedDbOfflinePackageStorage();
  await storage.put(record());
  const partial = await storage.openPartial(packageId);
  await partial.append(new Uint8Array([6, 7]));
  await partial.close();
  const original = IDBObjectStore.prototype.put;
  vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (
    this: IDBObjectStore,
    value,
    key,
  ) {
    const request = original.call(this, value, key as IDBValidKey | undefined);
    if (this.name === "archives" && (value as { key?: string }).key === `${packageId}:ready`) {
      request.addEventListener("success", () => this.transaction.abort());
    }
    return request;
  });
  await expect(storage.finalize(packageId)).rejects.toThrow("aborted");
  const fresh = reopen();
  await expect(fresh.openReady(packageId)).rejects.toThrow();
  expect(await (await fresh.openPartial(packageId)).read(0, 3)).toEqual(new Uint8Array([6, 7]));
});

it("resumes, verifies and deletes a blob after OPFS becomes available", async () => {
  const storage = reopen();
  await storage.put(record());
  const file = await storage.openPartial(packageId);
  await file.append(new Uint8Array([1, 2, 3]));
  await file.close();
  const opfs = createPlatformOpfs(true);
  vi.stubGlobal("navigator", { storage: opfs.storage });
  const fresh = reopen();
  await fresh.put({ ...record(), status: "ready" });
  expect(await (await fresh.openPartial(packageId)).size()).toBe(3);
  await fresh.finalize(packageId);
  expect(await fresh.list()).toEqual([{ ...record(), status: "ready" }]);
  expect(await (await fresh.openReady(packageId)).size()).toBe(3);
  await fresh.delete(packageId);
  expect(opfs.files.size).toBe(0);
  vi.stubGlobal("navigator", { storage: {} });
  await fresh.put(record());
  await expect(fresh.openReady(packageId)).rejects.toMatchObject({ name: "NotFoundError" });
});

it.each(["removed", "replaced", "paused"])(
  "does not restore an area %s while checking its archive",
  async (change) => {
    const opfs = createPlatformOpfs(true);
    vi.stubGlobal("navigator", { storage: opfs.storage });
    const storage = new IndexedDbOfflinePackageStorage();
    const other = new IndexedDbOfflinePackageStorage();
    await storage.put({ ...record(), status: "ready" });
    const replacement: OfflinePackageRecord =
      change === "paused"
        ? record()
        : { ...record(), status: "ready", updatedAt: 3, name: "Replacement" };
    const directory = await opfs.storage.getDirectory();
    vi.spyOn(opfs.storage, "getDirectory").mockImplementationOnce(async () => {
      if (change === "removed") await other.delete(packageId);
      else await other.put(replacement);
      return directory;
    });

    const expected = change === "removed" ? [] : [replacement];
    const listed = await storage.list();
    expect(await reopen().get(packageId)).toEqual(expected[0]);
    expect(listed).toEqual(expected);
  },
);

it.each(["removed", "unchanged"])(
  "only marks missing fonts for the area it checked (%s)",
  async (change) => {
    const storage = createOfflinePackageStorage();
    await storage.put({ ...record(), status: "ready" });
    const file = await storage.openPartial(packageId);
    await file.append(new Uint8Array([1, 2, 3]));
    await file.close();
    await storage.finalize(packageId);
    const other = new IndexedDbOfflinePackageStorage();
    const match = vi.fn(async () => {
      if (change === "removed") await other.delete(packageId);
      return undefined;
    });
    vi.stubGlobal("caches", { open: async () => ({ match }) });

    expect(await ensureOfflinePackageRuntime()).toBeUndefined();
    expect(match).toHaveBeenCalledOnce();
    const stored = await reopen().get(packageId);
    if (change === "removed") expect(stored).toBeUndefined();
    else
      expect(stored).toMatchObject({
        status: "error",
        lastError: { code: "OFFLINE_ASSETS_UNAVAILABLE" },
      });
  },
);

it("retains OPFS metadata through transient access failures and retries", async () => {
  const opfs = createPlatformOpfs(true);
  vi.stubGlobal("navigator", { storage: opfs.storage });
  const storage = reopen();
  await storage.put({ ...record(), status: "ready" });
  opfs.files.set(`${packageId}.pmtiles`, new Uint8Array([1, 2, 3]));
  vi.stubGlobal("navigator", {
    storage: {
      getDirectory: async () => {
        throw new DOMException("denied", "NotAllowedError");
      },
    },
  });
  const fresh = reopen();
  expect(await fresh.list()).toMatchObject([{ lastError: { code: "STORAGE_UNAVAILABLE" } }]);
  await expect(fresh.delete(packageId)).rejects.toThrow("denied");
  expect((await fresh.get(packageId))?.status).toBe("ready");
  vi.stubGlobal("navigator", { storage: opfs.storage });
  expect(await fresh.list()).toMatchObject([{ status: "ready" }]);
});

it.each([{ recordVersion: 2 }, { manifest: { schemaVersion: 3 } }])(
  "keeps unsupported metadata visible only for cleanup (%#)",
  async (unknownFields) => {
    const storage = reopen();
    await storage.put(record());
    const database = nth(connections, 0);
    const transaction = database.transaction("packages", "readwrite");
    transaction
      .objectStore("packages")
      .put({ ...record(), recordVersion: 1, byteStore: "indexeddb", ...unknownFields });
    expect(await storage.list()).toMatchObject([
      { id: packageId, name: "Fixture", status: "unsupported" },
    ]);
    await expect(storage.get(packageId)).rejects.toThrow("Unsupported");
    await expect(storage.put(record())).rejects.toThrow("Unsupported");
    await expect(storage.openPartial(packageId)).rejects.toThrow();
    await storage.delete(packageId);
    expect(await storage.list()).toEqual([]);
  },
);
