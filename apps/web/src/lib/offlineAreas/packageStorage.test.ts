import type { OfflineMapPackageManifest } from "@openmapx/core";
import { describe, expect, it } from "vitest";
import { MemoryOfflinePackageStorage } from "./packageStorage";

const packageId = `omp2-${"a".repeat(64)}`;
const manifest: OfflineMapPackageManifest = {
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
    byteLength: 3,
    sha256: "a".repeat(64),
    etag: `sha256-${"a".repeat(64)}`,
  },
  glyphs: {
    version: "glyphs-v1",
    urlTemplate: "/api/offline/packages/glyphs/glyphs-v1/{fontstack}/{range}.pbf",
  },
  attribution: ["© OpenStreetMap contributors"],
};

describe("MemoryOfflinePackageStorage", () => {
  it("keeps a partial archive inaccessible until finalization", async () => {
    const storage = new MemoryOfflinePackageStorage();
    await storage.put({
      id: packageId,
      name: "Fixture",
      manifest,
      status: "downloading",
      bytesReceived: 3,
      bytesTotal: 3,
      verifiedPrefixBytes: 3,
      createdAt: 1,
      updatedAt: 1,
    });
    const partial = await storage.openPartial(packageId);
    await partial.append(new TextEncoder().encode("abc"));
    await partial.close();
    let error: unknown;
    try {
      await storage.openReady(packageId);
    } catch (reason) {
      error = reason;
    }
    expect(error).toBeDefined();
    expect(String((error as Error).message)).toContain("not ready");
    await storage.finalize(packageId);
    const ready = await storage.openReady(packageId);
    expect(new TextDecoder().decode(await ready.read(0, 3))).toBe("abc");
  });

  it("deletes metadata and both archive states", async () => {
    const storage = new MemoryOfflinePackageStorage();
    await storage.put({
      id: packageId,
      name: "Fixture",
      manifest,
      status: "paused",
      bytesReceived: 0,
      bytesTotal: 3,
      verifiedPrefixBytes: 0,
      createdAt: 1,
      updatedAt: 1,
    });
    const partial = await storage.openPartial(packageId);
    await partial.append(new Uint8Array([1]));
    await partial.close();
    await storage.delete(packageId);
    const freshPartial = await storage.openPartial(packageId);
    expect(await freshPartial.size()).toBe(0);
    let error: unknown;
    try {
      await storage.openReady(packageId);
    } catch (reason) {
      error = reason;
    }
    expect(error).toBeDefined();
    expect(String((error as Error).message)).toContain("not ready");
    expect(await storage.list()).toEqual([]);
  });

  it("reads accurately across chunk boundaries, clamps EOF, and isolates mutations", async () => {
    const storage = new MemoryOfflinePackageStorage();
    const partial = await storage.openPartial(packageId);

    const chunk1 = new Uint8Array([0, 1, 2, 3]);
    const chunk2 = new Uint8Array([4, 5, 6]);
    const chunk3 = new Uint8Array([7, 8, 9, 10, 11]);
    await partial.append(chunk1);
    await partial.append(new Uint8Array(0));
    await partial.append(chunk2);
    await partial.append(chunk3);

    // Mutating caller buffers after append must not corrupt stored chunks.
    chunk1.fill(99);
    chunk2.fill(99);

    expect(await partial.size()).toBe(12);
    // Single-chunk read
    expect(await partial.read(1, 2)).toEqual(new Uint8Array([1, 2]));
    // Cross two chunks
    expect(await partial.read(2, 4)).toEqual(new Uint8Array([2, 3, 4, 5]));
    // Cross all three chunks
    const full = await partial.read(1, 10);
    expect(full).toEqual(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]));
    // Mutating returned slice must not mutate stored archive.
    full.fill(0);
    expect(await partial.read(1, 4)).toEqual(new Uint8Array([1, 2, 3, 4]));
    // Clamped past EOF, exact EOF, past EOF, zero length
    expect(await partial.read(9, 100)).toEqual(new Uint8Array([9, 10, 11]));
    expect(await partial.read(12, 5)).toEqual(new Uint8Array(0));
    expect(await partial.read(99, 5)).toEqual(new Uint8Array(0));
    expect(await partial.read(3, 0)).toEqual(new Uint8Array(0));

    // Invalid ranges
    await expect(partial.read(-1, 2)).rejects.toThrow("invalid offline archive range");
    await expect(partial.read(0, -1)).rejects.toThrow("invalid offline archive range");
    await expect(partial.read(1.5, 2)).rejects.toThrow("invalid offline archive range");

    await partial.close();
    await expect(partial.read(0, 1)).rejects.toThrow("closed");
  });

  it("maintains chunk offsets across truncate and subsequent appends", async () => {
    const storage = new MemoryOfflinePackageStorage();
    const partial = await storage.openPartial(packageId);

    await partial.append(new Uint8Array([10, 11, 12, 13]));
    await partial.append(new Uint8Array([14, 15, 16]));
    await partial.append(new Uint8Array([17, 18, 19]));

    // Truncate larger than current size keeps bytes intact
    await partial.truncate(50);
    expect(await partial.size()).toBe(10);
    expect(await partial.read(0, 10)).toEqual(
      new Uint8Array([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]),
    );

    // Truncate mid-second-chunk
    await partial.truncate(6);
    expect(await partial.size()).toBe(6);
    expect(await partial.read(0, 10)).toEqual(new Uint8Array([10, 11, 12, 13, 14, 15]));

    // Append after mid-chunk truncate and read across new boundary
    await partial.append(new Uint8Array([20, 21, 22]));
    expect(await partial.size()).toBe(9);
    expect(await partial.read(4, 5)).toEqual(new Uint8Array([14, 15, 20, 21, 22]));

    // Truncate on exact first chunk boundary
    await partial.truncate(4);
    expect(await partial.size()).toBe(4);
    expect(await partial.read(0, 10)).toEqual(new Uint8Array([10, 11, 12, 13]));

    // Truncate to zero and append fresh bytes
    await partial.truncate(0);
    expect(await partial.size()).toBe(0);
    expect(await partial.read(0, 4)).toEqual(new Uint8Array(0));
    await partial.append(new Uint8Array([42, 43]));
    await partial.close();

    await storage.finalize(packageId);
    const ready = await storage.openReady(packageId);
    expect(await ready.read(0, 4)).toEqual(new Uint8Array([42, 43]));
  });
});
