import "fake-indexeddb/auto";
import { prefixedStorageKey } from "@openmapx/core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { idbClear, idbGet, idbKeys, idbSet } from "../idbStore";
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

const placeNames = (index: OfflineNameIndex) =>
  index.readyBlocks().flatMap(({ places }) => places.map(({ names }) => names.name));

beforeEach(async () => {
  await idbClear();
});

describe("OfflineNameIndex", () => {
  it("makes the areas searchable, closest first, and reports how far it is", async () => {
    const { resolver } = downloadedAreas([BERLIN, HAMBURG]);
    const index = new OfflineNameIndex(resolver);
    const onProgress = vi.fn();

    expect(await index.prepare([10, 53.5], { onProgress })).toBe(true);

    expect(placeNames(index)).toEqual(["Hamburg", "Berlin"]);
    const total = index.readyBlocks().length;
    expect(onProgress.mock.calls.map(([step]) => step)).toEqual(
      Array.from({ length: total }, (_, step) => ({ done: step + 1, total })),
    );
  });

  it("reads each tile once and keeps the names for the next visit", async () => {
    const { resolver, read } = downloadedAreas([BERLIN]);
    await new OfflineNameIndex(resolver).prepare(null);
    expect(new Set(read).size).toBe(read.length);

    read.length = 0;
    const next = new OfflineNameIndex(resolver);
    await next.prepare(null);
    expect(read).toEqual([]);
    expect(placeNames(next)).toEqual(["Berlin"]);
  });

  it("reads the tiles again when the stored names have another form", async () => {
    const { resolver, read } = downloadedAreas([BERLIN]);
    await new OfflineNameIndex(resolver).prepare(null);
    const key = `${PREFIX}berlin/10/550/335`;
    expect(await idbGet(key)).toBeDefined();
    await idbSet(key, { ...(await idbGet<object>(key)), version: "0" });

    read.length = 0;
    const next = new OfflineNameIndex(resolver);
    await next.prepare(null);
    expect(read.length).toBeGreaterThan(0);
    expect(placeNames(next)).toEqual(["Berlin"]);
  });

  it("reads the most detailed tiles of an area that ends before zoom 14", async () => {
    const { resolver, read } = downloadedAreas([{ ...BERLIN, maxZoom: 12 }]);
    const index = new OfflineNameIndex(resolver);
    await index.prepare(null);
    expect(read.every((tile) => tile.startsWith("berlin/12/"))).toBe(true);
    expect(placeNames(index)).toEqual(["Berlin"]);
  });

  it("reads the least detailed tiles of an area that starts after zoom 14", async () => {
    const { resolver, read } = downloadedAreas([{ ...BERLIN, minZoom: 15, maxZoom: 16 }]);
    const index = new OfflineNameIndex(resolver);
    await index.prepare(null);
    expect(placeNames(index)).toEqual(["Berlin"]);
    expect(read.every((tile) => tile.startsWith("berlin/15/"))).toBe(true);
  });

  it("searches the other areas when one cannot be read", async () => {
    const { resolver } = downloadedAreas([BERLIN, HAMBURG]);
    const { openReader } = resolver;
    resolver.openReader = async (id) => {
      if (id === "berlin") throw new Error("archive is damaged");
      return openReader(id);
    };
    const index = new OfflineNameIndex(resolver);
    expect(await index.prepare(null)).toBe(false);
    expect(placeNames(index)).toEqual(["Hamburg"]);
  });

  it("forgets an area that was removed", async () => {
    const areas = [BERLIN, HAMBURG];
    const { resolver } = downloadedAreas(areas);
    const index = new OfflineNameIndex(resolver);
    await index.prepare(null);

    areas.splice(0, 1);
    await index.prepare(null);

    expect(placeNames(index)).toEqual(["Hamburg"]);
  });

  it("stops when the search is left", async () => {
    const { resolver } = downloadedAreas([BERLIN, HAMBURG]);
    const index = new OfflineNameIndex(resolver);
    const leave = new AbortController();
    expect(
      await index.prepare(null, { onProgress: () => leave.abort(), signal: leave.signal }),
    ).toBe(false);
    expect(index.readyBlocks()).toHaveLength(1);
  });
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
