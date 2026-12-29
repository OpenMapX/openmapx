import "fake-indexeddb/auto";
import { type LngLat, prefixedStorageKey } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { idbClear, idbGet, idbKeys, idbSet } from "../idbStore";
import { withOfflinePackageLock } from "../offlineAreas/packageLock";
import { OfflinePackageOpenError } from "../offlineAreas/packageResolver";
import { type DownloadedArea, downloadedAreas } from "./mapTile.fixtures";
import { deleteOrphanedNames, deleteStoredNames, OfflineNameIndex } from "./nameIndex";

const PREFIX = prefixedStorageKey("offlineSearchIndex", "");

/** Berlin and Hamburg, each about 2 km wide. */
const BERLIN: DownloadedArea = {
  id: "berlin",
  bbox: { west: 13.38, south: 52.51, east: 13.41, north: 52.53 },
  layers: {
    place: [{ id: 11, tags: { name: "Berlin", class: "city" }, at: [13.395, 52.517] }],
    transportation_name: [
      {
        tags: { name: "Torstraße", class: "secondary" },
        at: [
          [13.39, 52.5285],
          [13.4, 52.5285],
        ],
      },
    ],
  },
};
const HAMBURG: DownloadedArea = {
  id: "hamburg",
  bbox: { west: 9.98, south: 53.54, east: 10.01, north: 53.56 },
  layers: {
    place: [{ id: 21, tags: { name: "Hamburg", class: "city" }, at: [10, 53.55] }],
  },
};

const placeNames = async (index: OfflineNameIndex) =>
  (await index.readyBlocks()).flatMap(({ places }) => places.map(({ names }) => names.name));

/** An area `count` blocks wide, with one shop in the middle of each. */
function rowOfBlocks(count: number): DownloadedArea {
  // A block is one zoom-10 tile wide.
  const middle = (column: number) => ((column + 0.5) / 1024) * 360 - 180;
  const shop = (_: unknown, column: number) => ({
    id: column * 10 + 1,
    tags: { name: `Shop ${column}`, class: "shop" },
    at: [middle(column), 52.52] as LngLat,
  });
  return {
    id: "row",
    bbox: { west: middle(0), south: 52.519, east: middle(count - 0.6), north: 52.521 },
    layers: { poi: Array.from({ length: count }, shop) },
  };
}

beforeEach(async () => {
  await idbClear();
});

describe("OfflineNameIndex", () => {
  it("makes the areas searchable, closest first, and reports how far it is", async () => {
    const { resolver, isStored } = downloadedAreas([BERLIN, HAMBURG]);
    const index = new OfflineNameIndex(resolver, isStored);
    const onProgress = vi.fn();

    expect(await index.prepare([10, 53.5], { onProgress })).toBe(true);

    expect(await placeNames(index)).toEqual(["Hamburg", "Berlin"]);
    const total = (await index.readyBlocks()).length;
    expect(onProgress.mock.calls.map(([step]) => step)).toEqual(
      Array.from({ length: total }, (_, step) => ({ done: step + 1, total })),
    );
  });

  it("reads each tile once and keeps the names for the next visit", async () => {
    const { resolver, read, isStored } = downloadedAreas([BERLIN]);
    await new OfflineNameIndex(resolver, isStored).prepare(null);
    expect(new Set(read).size).toBe(read.length);

    read.length = 0;
    const next = new OfflineNameIndex(resolver, isStored);
    await next.prepare(null);
    expect(read).toEqual([]);
    expect(await placeNames(next)).toEqual(["Berlin"]);
  });

  it("reads the tiles again when the stored names have another form", async () => {
    const { resolver, read, isStored } = downloadedAreas([BERLIN]);
    await new OfflineNameIndex(resolver, isStored).prepare(null);
    const key = `${PREFIX}berlin/10/550/335/places`;
    expect(await idbGet(key)).toBeDefined();
    await idbSet(key, { ...(await idbGet<object>(key)), version: "0" });

    read.length = 0;
    const next = new OfflineNameIndex(resolver, isStored);
    await next.prepare(null);
    expect(read.length).toBeGreaterThan(0);
    expect(await placeNames(next)).toEqual(["Berlin"]);
  });

  it("reads the most detailed tiles of an area that ends before zoom 14", async () => {
    const { resolver, read, isStored } = downloadedAreas([{ ...BERLIN, maxZoom: 12 }]);
    const index = new OfflineNameIndex(resolver, isStored);
    await index.prepare(null);
    expect(read.every((tile) => tile.startsWith("berlin/12/"))).toBe(true);
    expect(await placeNames(index)).toEqual(["Berlin"]);
  });

  it("reads the least detailed tiles of an area that starts after zoom 14", async () => {
    const { resolver, read, isStored } = downloadedAreas([{ ...BERLIN, minZoom: 15, maxZoom: 16 }]);
    const index = new OfflineNameIndex(resolver, isStored);
    await index.prepare(null);
    expect(await placeNames(index)).toEqual(["Berlin"]);
    expect(read.every((tile) => tile.startsWith("berlin/15/"))).toBe(true);
  });

  it("keeps later blocks of the same download searchable and retries only the failed block", async () => {
    const { resolver, isStored, read } = downloadedAreas([rowOfBlocks(3)]);
    const reader = await resolver.openReader("row");
    const { tile } = reader;
    let damaged = true;
    reader.tile = async (z, x, y) => {
      if (damaged && x === 8) throw new Error("unreadable tile");
      return tile(z, x, y);
    };
    resolver.openReader = async () => reader;
    const index = new OfflineNameIndex(resolver, isStored);
    const names = async () =>
      Promise.all((await index.readyBlocks()).map((block) => index.names(block)));

    expect(await index.prepare(null)).toBe(false);
    expect(await names()).toEqual([
      expect.stringContaining("Shop 1"),
      expect.stringContaining("Shop 2"),
    ]);

    damaged = false;
    read.length = 0;
    expect(await index.prepare(null)).toBe(true);
    expect(await names()).toContainEqual(expect.stringContaining("Shop 0"));
    expect(read.length).toBeGreaterThan(0);
    expect(read.every((path) => Number(path.split("/")[2]) < 16)).toBe(true);
  });

  it("stops a pass when an open file goes offline and retries it on the next visit", async () => {
    const { resolver, isStored } = downloadedAreas([rowOfBlocks(3)]);
    const reader = await resolver.openReader("row");
    resolver.openReader = async () => reader;
    const read = vi.spyOn(reader, "tile").mockRejectedValue(new Error("storage unavailable"));
    const header = vi.spyOn(reader, "canReadHeader").mockResolvedValue(false);
    const index = new OfflineNameIndex(resolver, isStored);

    expect(await index.prepare(null)).toBe(false);
    // Only the first concurrent wave of block 0 is attempted before stopping the pass.
    expect(read.mock.calls.length).toBeGreaterThan(0);
    expect(read.mock.calls.length).toBeLessThanOrEqual(16);
    expect(read.mock.calls.every(([, x]) => x < 16)).toBe(true);
    expect(header).toHaveBeenCalledTimes(1);

    read.mockRestore();
    header.mockRestore();
    expect(await index.prepare(null)).toBe(true);
    expect(await index.readyBlocks()).toHaveLength(3);
  });

  it("does not keep reopening an unavailable archive for every block", async () => {
    const { resolver, isStored } = downloadedAreas([rowOfBlocks(3)]);
    const open = vi
      .spyOn(resolver, "openReader")
      .mockRejectedValue(new OfflinePackageOpenError("unavailable"));
    const index = new OfflineNameIndex(resolver, isStored);
    expect(await index.prepare(null)).toBe(false);
    expect(open).toHaveBeenCalledTimes(1);
    expect(await index.readyBlocks()).toEqual([]);
  });

  it("searches the other areas when one cannot be read", async () => {
    const { resolver, isStored } = downloadedAreas([BERLIN, HAMBURG]);
    const { openReader } = resolver;
    resolver.openReader = async (id) => {
      if (id === "berlin") throw new Error("archive is damaged");
      return openReader(id);
    };
    const index = new OfflineNameIndex(resolver, isStored);
    expect(await index.prepare(null)).toBe(false);
    expect(await placeNames(index)).toEqual(["Hamburg"]);
  });

  it("forgets an area that was removed, also in another tab", async () => {
    const areas = [BERLIN, HAMBURG];
    const { resolver, isStored } = downloadedAreas(areas);
    const known = resolver.compatiblePackageIds();
    resolver.compatiblePackageIds = () => known;
    const index = new OfflineNameIndex(resolver, isStored);
    await index.prepare(null);

    areas.splice(0, 1);

    expect(await placeNames(index)).toEqual(["Hamburg"]);
    expect(await index.packageIds()).toEqual(["hamburg"]);
    expect(await index.prepare(null)).toBe(true);
  });

  it("stores no names of an area that another tab removes while it is read", async () => {
    const areas = [BERLIN];
    const { resolver, isStored } = downloadedAreas(areas);
    const reader = await resolver.openReader("berlin");
    const { tile } = reader;
    reader.tile = async (...address) => {
      // The file that is open here stays readable.
      if (areas.pop()) await deleteStoredNames("berlin");
      return tile(...address);
    };
    resolver.openReader = async () => reader;
    const storedAtCheck: string[] = [];
    const index = new OfflineNameIndex(resolver, async (id) => {
      storedAtCheck.push(...(await idbKeys(PREFIX)));
      return isStored(id);
    });

    expect(await index.prepare(null)).toBe(true);

    // Not even for the moment until the check: this tab can be closed during it.
    expect(storedAtCheck).toEqual([]);
    expect(await idbKeys(PREFIX)).toEqual([]);
    expect(await placeNames(index)).toEqual([]);
  });

  it("stores no names while the area is downloaded or removed", async () => {
    const { resolver, isStored } = downloadedAreas([BERLIN]);
    const index = new OfflineNameIndex(resolver, isStored);
    await withOfflinePackageLock("berlin", "remove", () => index.prepare(null));
    expect(await idbKeys(PREFIX)).toEqual([]);
    expect(await placeNames(index)).toEqual(["Berlin"]);

    await new OfflineNameIndex(resolver, isStored).prepare(null);
    expect(await idbKeys(PREFIX)).toHaveLength(2);
  });

  it("stops when the search is left", async () => {
    const { resolver, isStored } = downloadedAreas([BERLIN, HAMBURG]);
    const index = new OfflineNameIndex(resolver, isStored);
    const leave = new AbortController();
    expect(
      await index.prepare(null, { onProgress: () => leave.abort(), signal: leave.signal }),
    ).toBe(false);
    expect(await index.readyBlocks()).toHaveLength(1);
  });

  it("stops reading tiles once nobody waits for them", async () => {
    const { resolver, isStored, read } = downloadedAreas([rowOfBlocks(1)]);
    const reader = await resolver.openReader("row");
    const { tile } = reader;
    const [first, second] = [new AbortController(), new AbortController()];
    reader.tile = async (...address) => {
      // The second search joins the first and leaves after it.
      if (read.length === 1) first.abort();
      if (read.length === 3) second.abort();
      return tile(...address);
    };
    resolver.openReader = async () => reader;
    const index = new OfflineNameIndex(resolver, isStored);

    const searches = [first, second].map(({ signal }) => index.prepare(null, { signal }));
    expect(await Promise.all(searches)).toEqual([false, false]);
    expect(read).toHaveLength(4);

    expect(await index.prepare(null)).toBe(true);
  });

  it("keeps the names of the closest blocks at hand", async () => {
    vi.stubGlobal("indexedDB", undefined);
    const { resolver, isStored, read } = downloadedAreas([rowOfBlocks(50)]);
    const index = new OfflineNameIndex(resolver, isStored);
    await index.prepare([-180, 52.52]);

    read.length = 0;
    const [closest] = await index.readyBlocks();
    expect(closest && (await index.names(closest))).toContain("Shop 0");
    expect(read).toEqual([]);
    vi.unstubAllGlobals();
  });

  it("reads only the settlements again at the next visit", async () => {
    const { resolver, isStored } = downloadedAreas([BERLIN]);
    await new OfflineNameIndex(resolver, isStored).prepare(null);
    const get = vi.spyOn(IDBObjectStore.prototype, "get");
    const index = new OfflineNameIndex(resolver, isStored);
    await index.prepare(null);
    expect(get.mock.calls).toEqual([[`${PREFIX}berlin/10/550/335/places`]]);

    const [block] = await index.readyBlocks();
    expect(block && (await index.names(block))).toContain("Torstraße");
    get.mockRestore();
  });

  it("reads block tiles concurrently in bounded waves while preserving row-major output order", async () => {
    const area: DownloadedArea = {
      id: "grid",
      bbox: { west: 13.36, south: 52.49, east: 13.45, north: 52.56 },
      layers: {
        place: [
          { id: 11, tags: { name: "NorthWest", class: "suburb" }, at: [13.37, 52.55] },
          { id: 21, tags: { name: "NorthEast", class: "suburb" }, at: [13.44, 52.55] },
          { id: 31, tags: { name: "SouthWest", class: "suburb" }, at: [13.37, 52.5] },
          { id: 41, tags: { name: "SouthEast", class: "suburb" }, at: [13.44, 52.5] },
        ],
      },
    };
    const { resolver, isStored } = downloadedAreas([area]);
    const baseReader = await resolver.openReader("grid");
    let inFlight = 0;
    let peakInFlight = 0;
    let callIndex = 0;
    resolver.openReader = async () =>
      ({
        tile: async (z: number, x: number, y: number) => {
          const order = callIndex++;
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          // Resolve earlier tiles slower than later tiles to verify deterministic row-major output.
          const delayMs = (16 - (order % 16)) * 2;
          await new Promise((resolve) => setTimeout(resolve, delayMs));
          inFlight--;
          return baseReader.tile(z, x, y);
        },
      }) as Awaited<ReturnType<typeof resolver.openReader>>;

    const index = new OfflineNameIndex(resolver, isStored);
    expect(await index.prepare(null)).toBe(true);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(peakInFlight).toBeLessThanOrEqual(16);
    expect(await placeNames(index)).toEqual(["NorthWest", "NorthEast", "SouthWest", "SouthEast"]);
  });

  it("drains every in-flight wave read before advancing across damaged blocks or aborting", async () => {
    const { resolver, isStored } = downloadedAreas([rowOfBlocks(5)]);
    const baseReader = await resolver.openReader("row");
    let inFlight = 0;
    let peakInFlight = 0;
    const pendingByBlock = new Map<number, Array<() => void>>();

    resolver.openReader = async () =>
      ({
        canReadHeader: async () => true,
        tile: (z: number, x: number, y: number) => {
          const blockX = x >> 4;
          const isDamagedTile = x % 16 === 0 && blockX < 4;
          inFlight++;
          peakInFlight = Math.max(peakInFlight, inFlight);
          if (isDamagedTile) {
            return Promise.reject(new Error(`damaged tile in block ${blockX}`)).finally(() => {
              inFlight--;
            });
          }
          return new Promise<Uint8Array | undefined>((resolve, reject) => {
            const list = pendingByBlock.get(blockX) ?? [];
            list.push(() => {
              baseReader.tile(z, x, y).then(resolve, reject);
            });
            pendingByBlock.set(blockX, list);
          }).finally(() => {
            inFlight--;
          });
        },
      }) as Awaited<ReturnType<typeof resolver.openReader>>;

    const index = new OfflineNameIndex(resolver, isStored);
    const preparePromise = index.prepare(null);

    // Flush one block wave at a time; next damaged block must never start before prior wave drains.
    for (let blockX = 0; blockX < 5; blockX++) {
      await vi.waitFor(() => {
        expect((pendingByBlock.get(blockX) ?? []).length).toBeGreaterThan(0);
      });
      // Next block must not have started any reads yet while this wave is pending.
      expect(pendingByBlock.get(blockX + 1)).toBeUndefined();
      expect(inFlight).toBeLessThanOrEqual(16);
      const release = pendingByBlock.get(blockX) ?? [];
      pendingByBlock.delete(blockX);
      for (const finish of release) finish();
    }

    expect(await preparePromise).toBe(false);
    expect(peakInFlight).toBeLessThanOrEqual(16);
    expect(inFlight).toBe(0);

    // Also verify synchronous mid-wave abort drains already-started reads before returning.
    const abortController = new AbortController();
    let abortInFlight = 0;
    const abortPending: Array<() => void> = [];
    let abortCalls = 0;
    resolver.openReader = async () =>
      ({
        canReadHeader: async () => true,
        tile: (z: number, x: number, y: number) => {
          abortCalls++;
          abortInFlight++;
          if (abortCalls === 3) abortController.abort();
          return new Promise<Uint8Array | undefined>((resolve, reject) => {
            abortPending.push(() => {
              baseReader.tile(z, x, y).then(resolve, reject);
            });
          }).finally(() => {
            abortInFlight--;
          });
        },
      }) as Awaited<ReturnType<typeof resolver.openReader>>;

    const abortIndex = new OfflineNameIndex(resolver, isStored);
    let settledAbort = false;
    const abortPrepare = abortIndex.prepare(null, { signal: abortController.signal }).then((v) => {
      settledAbort = true;
      return v;
    });
    await vi.waitFor(() => expect(abortPending.length).toBe(3));
    await Promise.resolve();
    expect(settledAbort).toBe(false);
    for (const finish of abortPending) finish();
    expect(await abortPrepare).toBe(false);
    expect(abortInFlight).toBe(0);
  });
});

it("deletes more than one concurrency batch of stored and orphaned names", async () => {
  for (let i = 0; i < 35; i++) {
    await idbSet(`${PREFIX}pkg-del/10/${i}/0`, "names");
    await idbSet(`${PREFIX}pkg-orphan/10/${i}/0`, "names");
  }
  await idbSet(`${PREFIX}pkg-keep/10/0/0`, "keep");
  await idbSet("openmapx:other", "keep");

  await deleteStoredNames("pkg-del");
  expect(await idbKeys(`${PREFIX}pkg-del/`)).toEqual([]);

  await deleteOrphanedNames(["pkg-keep"]);
  expect((await idbKeys("openmapx:")).sort()).toEqual(
    [`${PREFIX}pkg-keep/10/0/0`, "openmapx:other"].sort(),
  );
});

it("deletes the stored names of one area", async () => {
  const kept = [`${PREFIX}area-10/10/1/1`, "openmapx:something-else"];
  for (const key of [`${PREFIX}area-1/10/1/1`, `${PREFIX}area-1/10/1/2`, ...kept])
    await idbSet(key, "names");
  await deleteStoredNames("area-1");
  expect(await idbGet(`${PREFIX}area-1/10/1/1`)).toBeUndefined();
  expect(await idbGet(`${PREFIX}area-1/10/1/2`)).toBeUndefined();
  for (const key of kept) expect(await idbGet(key)).toBe("names");
});

it("deletes names whose area is gone", async () => {
  await idbSet("openmapx:something-else", "kept");
  for (const id of ["area-1", "area-10", "gone"]) await idbSet(`${PREFIX}${id}/10/1/1`, "names");
  await deleteOrphanedNames(["area-1", "area-10"]);
  expect((await idbKeys("openmapx:")).sort()).toEqual(
    [`${PREFIX}area-1/10/1/1`, `${PREFIX}area-10/10/1/1`, "openmapx:something-else"].sort(),
  );
});
