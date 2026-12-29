import { Blob } from "node:buffer";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { OfflineMapPackageManifest, OfflinePackageCompatibility } from "@openmapx/core";
import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createPlatformOpfs } from "../../test/platformOpfs";
import { NativeCommandError } from "../mobile/bridgeClient";
import type { OfflinePackageApi } from "./packageApi";
import { createOfflinePackageApi, OfflinePackageApiError } from "./packageApi";
import {
  downloadOfflinePackage,
  hasActiveOfflinePackageDownload,
  OFFLINE_PACKAGE_CHANGED_EVENT,
  offlineErrorCode,
} from "./packageDownload";
import type { OfflinePackageResolver } from "./packageResolver";
import { createOfflinePackageResolver } from "./packageResolver";
import {
  IndexedDbOfflinePackageStorage,
  MemoryOfflinePackageStorage,
  resetOfflinePackageStorageForTests,
} from "./packageStorage";
import type { OfflinePackageStorage } from "./types";

vi.mock("./pmtilesReader", () => ({
  validateLocalPmtilesArchive: vi.fn(async () => ({ minZoom: 1, maxZoom: 14 })),
}));

const packageId = `omp2-${"c".repeat(64)}`;
const originalDateNow = Date.now;

afterEach(() => {
  Date.now = originalDateNow;
  resetOfflinePackageStorageForTests();
  vi.unstubAllGlobals();
});

function hash(bytes: Uint8Array): string {
  return bytesToHex(sha256(bytes));
}

function manifest(bytes: Uint8Array, sha = hash(bytes)): OfflineMapPackageManifest {
  return {
    schemaVersion: 2,
    packageId,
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
      url: `/api/offline/packages/${packageId}/archive`,
      contentType: "application/vnd.pmtiles",
      byteLength: bytes.byteLength,
      sha256: sha,
      etag: `sha256-${sha}`,
    },
    glyphs: {
      version: "glyphs-v1",
      urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
    },
    attribution: ["© OpenStreetMap contributors"],
  };
}

function apiFor(response: Response): OfflinePackageApi {
  return {
    openArchive: vi.fn(async () => response),
  } as unknown as OfflinePackageApi;
}

function response(bytes: Uint8Array, status = 200, headers: Record<string, string> = {}): Response {
  const body = new Uint8Array(new ArrayBuffer(bytes.byteLength));
  body.set(bytes);
  return new Response(body.buffer, { status, headers });
}

async function storeCompleteRecord(
  storage: OfflinePackageStorage,
  current: OfflineMapPackageManifest,
  status: "verifying" | "ready" = "ready",
): Promise<void> {
  const byteLength = current.archive.byteLength;
  await storage.put({
    id: packageId,
    name: "Fixture",
    manifest: current,
    status,
    bytesReceived: byteLength,
    bytesTotal: byteLength,
    verifiedPrefixBytes: byteLength,
    createdAt: 1,
    updatedAt: 1,
  });
}

async function resolverFor(storage: OfflinePackageStorage): Promise<OfflinePackageResolver> {
  const compatibility: OfflinePackageCompatibility = { tileSchema: "openmaptiles" };
  const resolver = createOfflinePackageResolver(storage, compatibility);
  await resolver.refresh();
  return resolver;
}

/** Refresh `resolver` from every package-changed event, the way the app does. */
function trackPackageChanges(resolver: OfflinePackageResolver): {
  events: string[];
  settle(): Promise<void>;
} {
  const events: string[] = [];
  const refreshes: Promise<void>[] = [];
  const listener = (event: Event) => {
    events.push((event as CustomEvent<{ packageId: string }>).detail.packageId);
    refreshes.push(resolver.refresh());
  };
  window.addEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, listener);
  return {
    events,
    async settle() {
      window.removeEventListener(OFFLINE_PACKAGE_CHANGED_EVENT, listener);
      await Promise.all(refreshes);
    },
  };
}

async function failure(task: () => Promise<unknown>): Promise<Error> {
  try {
    await task();
  } catch (reason) {
    return reason as Error;
  }
  throw new Error("expected task to fail");
}

describe("downloadOfflinePackage", () => {
  it("fetches only the local archive, never hosted vector tiles", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const fetchArchive = vi.fn(async (_url: string) =>
      response(bytes, 200, { etag: current.archive.etag }),
    );
    vi.stubGlobal("fetch", fetchArchive);
    await downloadOfflinePackage(
      createOfflinePackageApi(),
      new MemoryOfflinePackageStorage(),
      current,
      { name: "Local" },
    );
    expect(fetchArchive.mock.calls.map(([url]) => url)).toEqual([current.archive.url]);
  });

  it("streams, verifies, and atomically finalizes a fresh archive", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const metrics: string[] = [];
    const result = await downloadOfflinePackage(api, storage, current, {
      name: "Fixture",
      onMetric: (metric) => metrics.push(`${metric.event}:${metric.status}`),
    });
    expect(result.status).toBe("ready");
    expect(result.bytesReceived).toBe(bytes.byteLength);
    expect(metrics).toContain("download:started");
    expect(metrics).toContain("verify:started");
    expect(metrics).toContain("download:ready");
    const file = await storage.openReady(packageId);
    expect(Array.from(await file.read(0, bytes.byteLength))).toEqual(Array.from(bytes));
  });

  it.each(["verifying", "styles"])(
    "pauses during %s and resumes without another archive request",
    async (stage) => {
      const bytes = new TextEncoder().encode("abcdef");
      const current = manifest(bytes);
      const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
      const storage = new MemoryOfflinePackageStorage();
      const controller = new AbortController();
      const validateStyles = vi.fn(async () => controller.abort());
      const paused = await downloadOfflinePackage(api, storage, current, {
        signal: controller.signal,
        onProgress: ({ status }) => {
          if (stage === "verifying" && status === "verifying") controller.abort();
        },
        validateStyles,
      });

      expect(paused).toMatchObject({ status: "paused", verifiedPrefixBytes: bytes.length });
      expect(validateStyles).toHaveBeenCalledTimes(stage === "styles" ? 1 : 0);
      await expect(storage.openReady(packageId)).rejects.toThrow();
      const retry = vi.fn(async () => {});
      expect(
        (await downloadOfflinePackage(api, storage, current, { validateStyles: retry })).status,
      ).toBe("ready");
      expect(retry).toHaveBeenCalledOnce();
      expect(api.openArchive).toHaveBeenCalledOnce();
    },
  );

  it("leaves an existing map ready when its style check is paused", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const previous = await downloadOfflinePackage(api, storage, current);
    const controller = new AbortController();
    await expect(
      downloadOfflinePackage(api, storage, current, {
        signal: controller.signal,
        validateStyles: async () => {
          controller.abort();
          controller.signal.throwIfAborted();
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(await storage.get(packageId)).toEqual(previous);
    expect(api.openArchive).toHaveBeenCalledOnce();
  });

  async function pausedDownload() {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    await storage.put({
      id: packageId,
      name: "Fixture",
      manifest: current,
      status: "paused",
      bytesReceived: 3,
      bytesTotal: 6,
      verifiedPrefixBytes: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    const partial = await storage.openPartial(packageId);
    await partial.append(bytes.subarray(0, 3));
    await partial.close();
    return { bytes, current, storage };
  }

  it("resumes only from a matching ETag and verified prefix", async () => {
    const { bytes, current, storage } = await pausedDownload();
    const api = {
      openArchive: vi.fn(async (...args: unknown[]) => {
        const range = args[1] as { start: number; etag: string } | undefined;
        expect(range).toEqual({ start: 3, etag: current.archive.etag });
        return response(bytes.subarray(3), 206, {
          etag: current.archive.etag,
          "content-range": "bytes 3-5/6",
        });
      }),
    } as unknown as OfflinePackageApi;
    const result = await downloadOfflinePackage(api, storage, current);
    expect(result.status).toBe("ready");
    expect(api.openArchive).toHaveBeenCalledTimes(1);
  });

  it("reports a storage error when the partial archive cannot be opened", async () => {
    const { current, storage } = await pausedDownload();
    const error = new DOMException("Device full", "QuotaExceededError");
    vi.spyOn(storage, "openPartial").mockRejectedValueOnce(error);
    const api = apiFor(response(new Uint8Array()));
    const onProgress = vi.fn();
    await expect(downloadOfflinePackage(api, storage, current, { onProgress })).rejects.toBe(error);
    expect(api.openArchive).not.toHaveBeenCalled();
    expect(await storage.get(packageId)).toMatchObject({
      status: "error",
      lastError: { code: "QUOTA" },
      verifiedPrefixBytes: 3,
    });
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }));
  });

  it("closes the partial file if reading its size fails", async () => {
    const { current, storage } = await pausedDownload();
    const partial = await storage.openPartial(packageId);
    vi.spyOn(storage, "openPartial").mockResolvedValueOnce(partial);
    vi.spyOn(partial, "size").mockRejectedValueOnce(new Error("Cannot read size"));
    const close = vi.spyOn(partial, "close");
    const api = apiFor(response(new Uint8Array()));
    await expect(downloadOfflinePackage(api, storage, current)).rejects.toThrow("Cannot read size");
    expect(close).toHaveBeenCalledOnce();
    expect(await storage.get(packageId)).toMatchObject({ status: "error", verifiedPrefixBytes: 3 });
  });

  it("resumes at the last saved byte after a failed flush", async () => {
    const { bytes, current, storage } = await pausedDownload();
    const partial = await storage.openPartial(packageId);
    vi.spyOn(storage, "openPartial").mockResolvedValueOnce(partial);
    // A failed writer close can leave no active writer. A second flush then does nothing.
    vi.spyOn(partial, "flush")
      .mockRejectedValueOnce(new Error("Write failed"))
      .mockResolvedValue(undefined);
    const resume = () =>
      apiFor(
        response(bytes.subarray(3), 206, {
          etag: current.archive.etag,
          "content-range": "bytes 3-5/6",
        }),
      );
    await expect(downloadOfflinePackage(resume(), storage, current)).rejects.toThrow(
      "Write failed",
    );
    expect(await storage.get(packageId)).toMatchObject({
      status: "error",
      bytesReceived: 3,
      verifiedPrefixBytes: 3,
    });
    const retry = resume();
    expect((await downloadOfflinePackage(retry, storage, current)).status).toBe("ready");
    expect(retry.openArchive).toHaveBeenCalledWith(
      packageId,
      { start: 3, etag: current.archive.etag },
      undefined,
    );
  });

  it("cancels the response if a chunk cannot be written", async () => {
    const { bytes, current, storage } = await pausedDownload();
    const partial = await storage.openPartial(packageId);
    vi.spyOn(storage, "openPartial").mockResolvedValueOnce(partial);
    vi.spyOn(partial, "append").mockRejectedValueOnce(new Error("Write failed"));
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(3));
      },
      cancel,
    });
    const api = apiFor(
      new Response(body, {
        status: 206,
        headers: { etag: current.archive.etag, "content-range": "bytes 3-5/6" },
      }),
    );
    await expect(downloadOfflinePackage(api, storage, current)).rejects.toThrow("Write failed");
    expect(cancel).toHaveBeenCalledOnce();
    expect(await storage.get(packageId)).toMatchObject({ status: "error", verifiedPrefixBytes: 3 });
  });

  it("stops before writing past the declared archive size", async () => {
    const { current, storage } = await pausedDownload();
    const api = apiFor(
      response(new TextEncoder().encode("def!"), 206, {
        etag: current.archive.etag,
        "content-range": "bytes 3-5/6",
      }),
    );
    await expect(downloadOfflinePackage(api, storage, current)).rejects.toThrow("length mismatch");
    const partial = await storage.openPartial(packageId);
    expect(await partial.size()).toBe(3);
    await partial.close();
    expect(await storage.get(packageId)).toMatchObject({ status: "error", verifiedPrefixBytes: 3 });
  });

  it("saves the last chunk on pause before the next progress update", async () => {
    const { bytes, current, storage } = await pausedDownload();
    const controller = new AbortController();
    const body = new ReadableStream({
      start(stream) {
        stream.enqueue(bytes.subarray(3, 5));
      },
      pull() {
        controller.abort();
      },
    });
    const api = apiFor(
      new Response(body, {
        status: 206,
        headers: { etag: current.archive.etag, "content-range": "bytes 3-5/6" },
      }),
    );
    await expect(
      downloadOfflinePackage(api, storage, current, { signal: controller.signal }),
    ).resolves.toMatchObject({
      status: "paused",
      bytesReceived: 5,
      verifiedPrefixBytes: 5,
    });
    const partial = await storage.openPartial(packageId);
    expect(Array.from(await partial.read(0, 5))).toEqual(Array.from(bytes.subarray(0, 5)));
    await partial.close();
  });

  it.each([429, 503])(
    "keeps the verified prefix after a resume returns HTTP %i",
    async (status) => {
      const { bytes, current, storage } = await pausedDownload();
      const api = apiFor(response(new Uint8Array(), status));
      await expect(downloadOfflinePackage(api, storage, current)).rejects.toMatchObject({ status });
      expect(await storage.get(packageId)).toMatchObject({
        status: "error",
        lastError: { code: `HTTP_${status}` },
        bytesReceived: 3,
        verifiedPrefixBytes: 3,
      });
      expect(api.openArchive).toHaveBeenCalledTimes(1);

      const retry = apiFor(
        response(bytes.subarray(3), 206, {
          etag: current.archive.etag,
          "content-range": "bytes 3-5/6",
        }),
      );
      expect((await downloadOfflinePackage(retry, storage, current)).status).toBe("ready");
      expect(retry.openArchive).toHaveBeenCalledWith(
        packageId,
        { start: 3, etag: current.archive.etag },
        undefined,
      );
    },
  );

  it.each([200, 206, 416])(
    "restarts when HTTP %i cannot supply the requested range",
    async (status) => {
      const { bytes, current, storage } = await pausedDownload();
      const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
      vi.mocked(api.openArchive).mockResolvedValueOnce(
        response(bytes, status, {
          etag: current.archive.etag,
          "content-range": "bytes 0-5/6",
        }),
      );
      expect((await downloadOfflinePackage(api, storage, current)).status).toBe("ready");
      expect(api.openArchive).toHaveBeenNthCalledWith(2, packageId, undefined, undefined);
    },
  );

  it("does not mark a checksum failure as ready", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes, "d".repeat(64));
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const error = await failure(() => downloadOfflinePackage(api, storage, current));
    expect(error.message).toContain("checksum");
    expect((await storage.get(packageId))?.status).toBe("error");
    const readyError = await failure(() => storage.openReady(packageId));
    expect(readyError.message).toContain("not ready");
  });

  it.each([0, 3])("redownloads after a checksum failure with %i resumed bytes", async (prefix) => {
    const bytes = new TextEncoder().encode("abcdef");
    const bad = new TextEncoder().encode("abcdeg");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    if (prefix) {
      await storage.put({
        id: packageId,
        name: "Fixture",
        manifest: current,
        status: "paused",
        bytesReceived: prefix,
        bytesTotal: 6,
        verifiedPrefixBytes: prefix,
        createdAt: 1,
        updatedAt: 1,
      });
      const file = await storage.openPartial(packageId);
      await file.append(bad.subarray(0, prefix));
      await file.close();
    }
    let attempts = 0;
    const openArchive = vi.fn(async () => {
      attempts += 1;
      return attempts === 1
        ? response(bad.subarray(prefix), prefix ? 206 : 200, {
            etag: current.archive.etag,
            ...(prefix ? { "content-range": "bytes 3-5/6" } : {}),
          })
        : response(bytes, 200, { etag: current.archive.etag });
    });
    const api = { openArchive } as unknown as OfflinePackageApi;

    expect((await failure(() => downloadOfflinePackage(api, storage, current))).message).toContain(
      "checksum",
    );
    expect(await storage.get(packageId)).toMatchObject({
      status: "error",
      bytesReceived: 0,
      verifiedPrefixBytes: 0,
    });
    const result = await downloadOfflinePackage(api, storage, current);
    expect(result.status).toBe("ready");
    expect(openArchive.mock.calls[1]).toEqual([packageId, undefined, undefined]);
    const file = await storage.openReady(packageId);
    expect(Array.from(await file.read(0, 6))).toEqual([97, 98, 99, 100, 101, 102]);
  });

  it("reports an HTTP error without confusing it with a successful package", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(new Uint8Array(), 503));
    const storage = new MemoryOfflinePackageStorage();
    const error = await failure(() => downloadOfflinePackage(api, storage, current));
    expect(error.name).toBe(new OfflinePackageApiError("x", 503, "x").name);
    expect((await storage.get(packageId))?.status).toBe("error");
  });

  it("fails before the network request when browser storage cannot hold the archive", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    storage.estimate = async () => ({ available: bytes.byteLength - 1 });

    const error = await failure(() => downloadOfflinePackage(api, storage, current));
    expect(error.name).toBe("QuotaExceededError");
    expect(api.openArchive).not.toHaveBeenCalled();
    expect((await storage.get(packageId))?.lastError?.code).toBe("QUOTA");
  });

  it.each([
    ["OFFLINE_ASSETS_UNAVAILABLE", new Error("glyph cache missing")],
    ["OFFLINE_ASSETS_QUOTA", new DOMException("glyph cache is full", "QuotaExceededError")],
  ])(
    "repairs glyph assets after %s without downloading a valid ready archive again",
    async (code, reason) => {
      const bytes = new TextEncoder().encode("abcdef");
      const current = manifest(bytes);
      const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
      const storage = new MemoryOfflinePackageStorage();
      await downloadOfflinePackage(api, storage, current);
      let validationAttempts = 0;
      const validateStyles = async (): Promise<void> => {
        validationAttempts += 1;
        if (validationAttempts === 1) throw reason;
      };

      const error = await failure(() =>
        downloadOfflinePackage(api, storage, current, { validateStyles }),
      );
      expect(error.message).toContain(reason.message);
      expect(offlineErrorCode(error)).toBe(code);
      expect((await storage.get(packageId))?.lastError?.code).toBe(code);

      const repaired = await downloadOfflinePackage(api, storage, current, { validateStyles });
      expect(repaired.status).toBe("ready");
      expect(api.openArchive).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps a ready area available if refreshing styles fails with complete fonts", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const ready = await downloadOfflinePackage(api, storage, current);
    const match = vi.fn().mockResolvedValue(new Response("complete"));
    vi.stubGlobal("caches", { open: async () => ({ match }) });
    const validateStyles = vi.fn().mockRejectedValue(new Error("Sprite unavailable"));
    await expect(downloadOfflinePackage(api, storage, current, { validateStyles })).rejects.toThrow(
      "Sprite unavailable",
    );
    expect(match).toHaveBeenCalledWith(expect.stringContaining("/glyphs-v1/complete"));
    expect(await storage.get(packageId)).toEqual(ready);
    expect(api.openArchive).toHaveBeenCalledTimes(1);
  });

  it("does not mistake an unrelated storage abort for a user pause", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const error = new DOMException("Transaction failed", "AbortError");
    vi.spyOn(storage, "finalize").mockRejectedValueOnce(error);
    await expect(
      downloadOfflinePackage(api, storage, current, {
        signal: new AbortController().signal,
      }),
    ).rejects.toBe(error);
    expect((await storage.get(packageId))?.status).toBe("error");
  });

  it("waits for a stopping download before resuming the same area", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const controller = new AbortController();
    const lookup = Promise.withResolvers<undefined>();
    vi.spyOn(storage, "get").mockReturnValueOnce(lookup.promise);

    const previous = downloadOfflinePackage(api, storage, current, { signal: controller.signal });
    controller.abort();
    const resumed = downloadOfflinePackage(api, storage, current);
    const joined = downloadOfflinePackage(api, storage, current);
    expect(api.openArchive).not.toHaveBeenCalled();
    lookup.resolve(undefined);

    await expect(previous).rejects.toMatchObject({ name: "AbortError" });
    await expect(resumed).resolves.toMatchObject({ status: "ready" });
    await expect(joined).resolves.toMatchObject({ status: "ready" });
    expect(api.openArchive).toHaveBeenCalledOnce();
    expect(hasActiveOfflinePackageDownload()).toBe(false);
  });

  it("shares one same-package download and keeps active state until it settles", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    let markArchiveOpened: (() => void) | undefined;
    const archiveOpened = new Promise<void>((resolve) => {
      markArchiveOpened = resolve;
    });
    const api = {
      openArchive: vi.fn(async () => {
        markArchiveOpened?.();
        return new Response(body, { headers: { etag: current.archive.etag } });
      }),
    } as unknown as OfflinePackageApi;
    const storage = new MemoryOfflinePackageStorage();

    const first = downloadOfflinePackage(api, storage, current);
    const second = downloadOfflinePackage(api, storage, current);
    await archiveOpened;
    expect(api.openArchive).toHaveBeenCalledTimes(1);
    expect(hasActiveOfflinePackageDownload()).toBe(true);

    streamController?.enqueue(bytes);
    streamController?.close();
    const [firstResult, secondResult] = await Promise.all([first, second]);

    expect(firstResult.status).toBe("ready");
    expect(secondResult.status).toBe("ready");
    expect(api.openArchive).toHaveBeenCalledTimes(1);
    expect(hasActiveOfflinePackageDownload()).toBe(false);
  });

  it("pauses while checking an existing prefix without reading the rest or restarting", async () => {
    const { bytes, current, storage } = await pausedDownload();
    const controller = new AbortController();
    const file = await storage.openPartial(packageId);
    const read = file.read.bind(file);
    const reads = vi.spyOn(file, "read").mockImplementation(async (offset) => {
      controller.abort();
      return await read(offset, 1);
    });
    vi.spyOn(storage, "openPartial").mockResolvedValueOnce(file);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));

    const result = await downloadOfflinePackage(api, storage, current, {
      signal: controller.signal,
    });

    expect(reads).toHaveBeenCalledOnce();
    expect(api.openArchive).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: "paused", bytesReceived: 3, verifiedPrefixBytes: 3 });
    expect(await storage.get(packageId)).toEqual(result);
  });

  it("keeps the prefix when paused as the server declines a range request", async () => {
    const { current, storage } = await pausedDownload();
    const controller = new AbortController();
    const body = new ReadableStream({ cancel: () => controller.abort() });
    const api = apiFor(new Response(body, { status: 200 }));

    const result = await downloadOfflinePackage(api, storage, current, {
      signal: controller.signal,
    });

    expect(api.openArchive).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "paused", bytesReceived: 3, verifiedPrefixBytes: 3 });
    const file = await storage.openPartial(packageId);
    expect(await file.size()).toBe(3);
    await file.close();
  });

  it("calculates resumed transfer speed from bytes received in the current attempt", async () => {
    const { bytes, current, storage } = await pausedDownload();
    let now = 1_000;
    Date.now = () => now;
    const api = {
      openArchive: vi.fn(async () => {
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            now = 2_000;
            controller.enqueue(bytes.subarray(3));
            controller.close();
          },
        });
        return new Response(body, {
          status: 206,
          headers: {
            etag: current.archive.etag,
            "content-range": "bytes 3-5/6",
          },
        });
      }),
    } as unknown as OfflinePackageApi;
    const progress: Array<{ status: string; speedBytesPerSecond: number }> = [];

    await downloadOfflinePackage(api, storage, current, {
      onProgress: (update) => progress.push(update),
    });

    expect(progress.at(-1)).toEqual({
      packageId,
      status: "ready",
      bytesReceived: 6,
      bytesTotal: 6,
      speedBytesPerSecond: 3,
    });
  });

  it("runs the durable download inside an exclusive Web Lock when available", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    const storage = new MemoryOfflinePackageStorage();
    const originalGet = storage.get.bind(storage);
    let lockHeld = false;
    storage.get = async (id: string) => {
      expect(lockHeld).toBe(true);
      return await originalGet(id);
    };
    const lockRequests: Array<{ name: string; options: LockOptions }> = [];
    const locks = {
      request: async (
        name: string,
        options: LockOptions,
        callback: (lock: Lock) => Promise<unknown>,
      ) => {
        lockRequests.push({ name, options });
        lockHeld = true;
        try {
          return await callback({ name, mode: "exclusive" } as Lock);
        } finally {
          lockHeld = false;
        }
      },
    } as unknown as LockManager;
    vi.stubGlobal("navigator", { ...navigator, locks });

    const result = await downloadOfflinePackage(api, storage, current);

    expect(result.status).toBe("ready");
    expect(lockRequests).toEqual([
      { name: `openmapx-offline-package:${packageId}`, options: { mode: "exclusive" } },
    ]);
  });

  it("withdraws a queued download on pause while another tab holds the lock", async () => {
    const { current, storage } = await pausedDownload();
    const controller = new AbortController();
    const request = vi.fn(async (_name: string, options: LockOptions) => {
      controller.abort();
      options.signal?.throwIfAborted();
      throw new Error("The request stayed in the queue");
    });
    vi.stubGlobal("navigator", { ...navigator, locks: { request } });
    const get = vi.spyOn(storage, "get");
    const api = apiFor(response(new Uint8Array(), 503));

    await expect(
      downloadOfflinePackage(api, storage, current, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(get).not.toHaveBeenCalled();
    expect(hasActiveOfflinePackageDownload()).toBe(false);
  });

  it.each(["verifying", "error"])(
    "reuses a finalized file when the ready write was interrupted at %s",
    async (status) => {
      const bytes = new TextEncoder().encode("abcdef");
      const current = manifest(bytes);
      const storage = new MemoryOfflinePackageStorage();
      const put = storage.put.bind(storage);
      storage.put = async (record) => {
        if (record.status === "ready" || (record.status === "error" && status === "verifying"))
          throw new DOMException("Cannot save the record", "QuotaExceededError");
        await put(record);
      };
      const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
      await failure(() => downloadOfflinePackage(api, storage, current, { name: "Home" }));
      expect((await storage.get(packageId))?.status).toBe(status);
      storage.put = put;

      const retry = apiFor(response(bytes, 503));
      const validateStyles = vi.fn(async () => {});
      const result = await downloadOfflinePackage(retry, storage, current, { validateStyles });
      expect(retry.openArchive).not.toHaveBeenCalled();
      expect(validateStyles).toHaveBeenCalledOnce();
      expect(result).toMatchObject({
        status: "ready",
        name: "Home",
        bytesReceived: bytes.byteLength,
        downloadedAt: expect.any(Number),
      });
    },
  );

  it.each(["blob", "opfs-copy", "opfs-move"])(
    "cleans up the original partial after verifying an interrupted %s finalization",
    async (backend) => {
      const bytes = new TextEncoder().encode("abcdef");
      const current = manifest(bytes);
      const opfs = createPlatformOpfs(backend === "opfs-move");
      vi.stubGlobal("navigator", { storage: backend === "blob" ? {} : opfs.storage });
      vi.stubGlobal("indexedDB", new IDBFactory());
      vi.stubGlobal("Blob", Blob);
      resetOfflinePackageStorageForTests();
      const storage = new IndexedDbOfflinePackageStorage();
      await storeCompleteRecord(storage, current, "verifying");
      const partial = await storage.openPartial(packageId);
      await partial.append(bytes);
      await partial.close();

      if (backend === "opfs-move") {
        await storage.finalize(packageId);
      } else {
        // Interrupt finalize after the copy commits, before the partial disappears.
        const remove =
          backend === "blob"
            ? vi.spyOn(IDBObjectStore.prototype, "delete").mockImplementationOnce(() => {
                throw new Error("interrupted");
              })
            : vi
                .spyOn(await opfs.storage.getDirectory(), "removeEntry")
                .mockRejectedValueOnce(new Error("interrupted"));
        try {
          await expect(storage.finalize(packageId)).rejects.toThrow("interrupted");
        } finally {
          remove.mockRestore();
        }
      }

      resetOfflinePackageStorageForTests();
      const retry = new IndexedDbOfflinePackageStorage();
      const api = apiFor(response(bytes, 503));
      const controller = new AbortController();
      await expect(
        downloadOfflinePackage(api, retry, current, {
          signal: controller.signal,
          onProgress: ({ status }) => {
            if (status === "verifying") controller.abort();
          },
        }),
      ).rejects.toMatchObject({ name: "AbortError" });
      if (backend !== "opfs-move")
        expect(await (await retry.openPartial(packageId)).size()).toBe(bytes.length);
      expect((await downloadOfflinePackage(api, retry, current)).status).toBe("ready");
      expect(Array.from(await (await retry.openReady(packageId)).read(0, bytes.length))).toEqual(
        Array.from(bytes),
      );
      expect(await (await retry.openPartial(packageId)).size()).toBe(0);
      expect(api.openArchive).not.toHaveBeenCalled();
    },
  );

  it("keeps the recovered archive through a pause and an unavailable style", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, current, "verifying");
    const partial = await storage.openPartial(packageId);
    await partial.append(bytes);
    await partial.close();
    await storage.finalize(packageId);
    const controller = new AbortController();
    const ready = await storage.openReady(packageId);
    vi.spyOn(ready, "read").mockImplementationOnce(async () => {
      controller.abort();
      return bytes;
    });
    vi.spyOn(storage, "openReady").mockResolvedValueOnce(ready);
    const retry = apiFor(response(bytes, 503));
    await expect(
      downloadOfflinePackage(retry, storage, current, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect((await storage.get(packageId))?.status).toBe("verifying");
    await expect(
      downloadOfflinePackage(retry, storage, current, {
        validateStyles: async () => {
          throw new Error("Missing font");
        },
      }),
    ).rejects.toMatchObject({ code: "OFFLINE_ASSETS_UNAVAILABLE" });
    const result = await downloadOfflinePackage(retry, storage, current);
    expect(result).toMatchObject({ status: "ready", downloadedAt: expect.any(Number) });
    expect(retry.openArchive).not.toHaveBeenCalled();
  });

  it("keeps the complete partial if verification stopped before the rename", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, current, "verifying");
    const partial = await storage.openPartial(packageId);
    await partial.append(bytes);
    await partial.close();
    const retry = apiFor(response(bytes, 503));
    expect((await downloadOfflinePackage(retry, storage, current)).status).toBe("ready");
    expect(retry.openArchive).not.toHaveBeenCalled();
  });

  it.each(["wrong size", "wrong digest"])(
    "recovers the good partial without fetching when the finalized OPFS copy has the %s",
    async (damage) => {
      const bytes = new TextEncoder().encode("abcdef");
      const current = manifest(bytes);
      const opfs = createPlatformOpfs(false);
      vi.stubGlobal("navigator", { storage: opfs.storage });
      vi.stubGlobal("indexedDB", new IDBFactory());
      resetOfflinePackageStorageForTests();
      const storage = new IndexedDbOfflinePackageStorage();
      await storeCompleteRecord(storage, current, "verifying");
      const name = `${packageId}.pmtiles`;
      opfs.files.set(
        name,
        damage === "wrong size" ? bytes.slice(0, 3) : new Uint8Array(bytes.length),
      );
      opfs.files.set(`${name}.part`, bytes);
      const api = apiFor(response(bytes, 503));
      vi.spyOn(storage, "estimate").mockImplementation(async () => {
        expect(opfs.files.has(name)).toBe(false);
        return { available: 0 };
      });

      expect((await downloadOfflinePackage(api, storage, current)).status).toBe("ready");
      expect(Array.from(opfs.files.get(name) ?? [])).toEqual(Array.from(bytes));
      expect(opfs.files.has(`${name}.part`)).toBe(false);
      expect(api.openArchive).not.toHaveBeenCalled();
    },
  );

  it("checks the contents before trusting a file found after interrupted verification", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    vi.stubGlobal("navigator", { storage: {} });
    vi.stubGlobal("indexedDB", new IDBFactory());
    vi.stubGlobal("Blob", Blob);
    resetOfflinePackageStorageForTests();
    const storage = new IndexedDbOfflinePackageStorage();
    await storeCompleteRecord(storage, current, "verifying");
    const partial = await storage.openPartial(packageId);
    await partial.append(new TextEncoder().encode("abcXYZ"));
    await partial.close();
    await storage.finalize(packageId);
    // Only the space occupied by the damaged file is available for a retry.
    vi.spyOn(storage, "estimate").mockImplementation(async () => ({
      available: await storage.openReady(packageId).then(
        () => 0,
        () => bytes.length,
      ),
    }));
    const retry = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    expect((await downloadOfflinePackage(retry, storage, current)).status).toBe("ready");
    expect(retry.openArchive).toHaveBeenCalledOnce();
  });

  it("keeps a ready archive when the replacement is paused during the storage lookup", async () => {
    const controller = new AbortController();
    const bytes = new TextEncoder().encode("abcdef");
    const previous = manifest(bytes, "a".repeat(64));
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, previous);
    const get = storage.get.bind(storage);
    vi.spyOn(storage, "get").mockImplementationOnce(async (id) => {
      controller.abort();
      return await get(id);
    });
    const remove = vi.spyOn(storage, "delete");
    const api = apiFor(response(new Uint8Array(), 503));

    await expect(
      downloadOfflinePackage(api, storage, manifest(bytes), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(remove).not.toHaveBeenCalled();
    expect(await storage.get(packageId)).toMatchObject({ status: "ready", manifest: previous });
    expect(api.openArchive).not.toHaveBeenCalled();
  });

  it("announces the deletion of a record replaced by a new archive ETag", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const stale = manifest(bytes, "a".repeat(64));
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, stale);
    const resolver = await resolverFor(storage);
    expect(resolver.packageForCoordinate([0.5, 0.5])?.id).toBe(packageId);
    const changes = trackPackageChanges(resolver);

    // The replacement download fails, so the only event can be the deletion.
    const api = apiFor(response(new Uint8Array(), 503));
    await failure(() => downloadOfflinePackage(api, storage, current));
    await changes.settle();

    expect(changes.events).toEqual([packageId]);
    expect(resolver.packageForCoordinate([0.5, 0.5])).toBeUndefined();
    expect(resolver.compatiblePackageIds()).toEqual([]);
  });

  it("downloads a replacement when the ready archive has the wrong length", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, current);
    const file = await storage.openPartial(packageId);
    await file.append(new Uint8Array([...bytes, 0]));
    await file.close();
    await storage.finalize(packageId);

    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));
    await downloadOfflinePackage(api, storage, current);
    expect(api.openArchive).toHaveBeenCalledOnce();
    const ready = await storage.openReady(packageId);
    expect(await ready.size()).toBe(bytes.length);
    expect(Array.from(await ready.read(0, bytes.length))).toEqual(Array.from(bytes));
    await ready.close();
  });

  it("leaves an archive in place if paused during the length check", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const controller = new AbortController();
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, current);
    const file = await storage.openPartial(packageId);
    vi.spyOn(file, "size").mockImplementation(async () => {
      controller.abort();
      return bytes.length - 1;
    });
    vi.spyOn(storage, "openReady").mockResolvedValue(file);
    const remove = vi.spyOn(storage, "delete");
    const api = apiFor(response(bytes, 200, { etag: current.archive.etag }));

    await expect(
      downloadOfflinePackage(api, storage, current, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(remove).not.toHaveBeenCalled();
    expect(api.openArchive).not.toHaveBeenCalled();
  });

  it("does not replace a ready archive when storage is inaccessible", async () => {
    const current = manifest(new TextEncoder().encode("abcdef"));
    const storage = new MemoryOfflinePackageStorage();
    await storeCompleteRecord(storage, current);
    vi.spyOn(storage, "openReady").mockRejectedValue(new Error("access denied"));
    const api = apiFor(response(new Uint8Array(), 503));
    await expect(downloadOfflinePackage(api, storage, current)).rejects.toThrow("access denied");
    expect((await storage.get(packageId))?.status).toBe("ready");
  });

  it("announces the deletion of a ready record whose archive is no longer usable", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    // A record left behind after the browser evicted the finalized archive.
    await storeCompleteRecord(storage, current);
    const resolver = await resolverFor(storage);
    expect(resolver.packageForCoordinate([0.5, 0.5])?.id).toBe(packageId);
    const changes = trackPackageChanges(resolver);

    const api = apiFor(response(new Uint8Array(), 503));
    const error = await failure(() => downloadOfflinePackage(api, storage, current));
    await changes.settle();

    expect(error.name).toBe(new OfflinePackageApiError("x", 503, "x").name);
    expect(changes.events).toEqual([packageId]);
    expect(resolver.packageForCoordinate([0.5, 0.5])).toBeUndefined();
    expect(resolver.compatiblePackageIds()).toEqual([]);
  });

  it("does not announce a deletion when nothing was stored for the package", async () => {
    const bytes = new TextEncoder().encode("abcdef");
    const current = manifest(bytes);
    const storage = new MemoryOfflinePackageStorage();
    const resolver = await resolverFor(storage);
    const changes = trackPackageChanges(resolver);

    const api = apiFor(response(new Uint8Array(), 503));
    await failure(() => downloadOfflinePackage(api, storage, current));
    await changes.settle();

    expect(changes.events).toEqual([]);
  });
});

it("keeps the reason when the phone app holds as many areas as it can", () => {
  expect(offlineErrorCode(new NativeCommandError("archive-limit"))).toBe("ARCHIVE_LIMIT");
});
