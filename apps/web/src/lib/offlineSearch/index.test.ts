import "fake-indexeddb/auto";
import type { OfflineMapPackageManifest } from "@openmapx/core";
import { prefixedStorageKey } from "@openmapx/core";
import { beforeEach, expect, it, vi } from "vitest";
import { idbKeys, idbSet } from "../idbStore";
import { resetOfflinePackageRuntime } from "../offlineAreas/runtime";
import type { OfflinePackageEntry, OfflinePackageRecord } from "../offlineAreas/types";
import { openOfflineNames } from ".";

const area = {
  id: "berlin",
  status: "ready",
  manifest: {
    packageId: "berlin",
    dataset: {
      id: "openmapx",
      tileSchema: "openmaptiles",
      version: "1",
      generatedAt: "2026-12-01",
    },
    coverage: { bbox: { west: 13, south: 52, east: 14, north: 53 }, minZoom: 0, maxZoom: 14 },
    archive: { byteLength: 1 },
    glyphs: { version: "1" },
  } as OfflineMapPackageManifest,
} as OfflinePackageRecord;

const unreadable = (record: OfflinePackageRecord): OfflinePackageEntry => ({
  ...record,
  status: "error",
  lastError: { code: "STORAGE_UNAVAILABLE", message: "Cannot access map storage." },
});

const storage = {
  list: vi.fn(async (): Promise<OfflinePackageEntry[]> => [{ ...area }]),
  get: async () => area,
  put: vi.fn(async () => {}),
};
vi.mock("../offlineAreas/packageStorage", () => ({ createOfflinePackageStorage: () => storage }));

const openCache = vi.fn(async () => ({ match: async () => new Response() }));
const names = (id: string) => `${prefixedStorageKey("offlineSearchIndex", "")}${id}/10/1/1`;

beforeEach(async () => {
  resetOfflinePackageRuntime();
  vi.stubGlobal("caches", { open: openCache });
  await idbSet(names("berlin"), "names");
  await idbSet(names("gone"), "names");
});

it.each([
  ["the areas cannot be listed", () => storage.list.mockRejectedValue(new Error("bridge closed"))],
  ["the only area cannot be read", () => storage.list.mockResolvedValue([unreadable(area)])],
  ["their fonts cannot be checked", () => openCache.mockRejectedValue(new Error("cache busy"))],
])("finds the downloaded areas again after a moment in which %s", async (_moment, fail) => {
  const failure = fail();
  expect(await openOfflineNames()).toBeUndefined();
  expect(await idbKeys(names("berlin"))).toHaveLength(1);
  expect(storage.put).not.toHaveBeenCalled();

  failure.mockReset();
  expect(await (await openOfflineNames())?.packageIds()).toEqual(["berlin"]);
  expect(await idbKeys(names("berlin"))).toHaveLength(1);
  expect(await idbKeys(names("gone"))).toEqual([]);
});

it("keeps the names of an area that cannot be read next to one that can", async () => {
  // Closes the names of the test before, as loading the page again does.
  storage.list.mockRejectedValueOnce(new Error("bridge closed"));
  await openOfflineNames();

  await idbSet(names("hamburg"), "names");
  storage.list.mockResolvedValue([area, unreadable({ ...area, id: "hamburg" })]);
  expect(await (await openOfflineNames())?.packageIds()).toEqual(["berlin"]);
  expect(await idbKeys(names("hamburg"))).toHaveLength(1);
  expect(await idbKeys(names("gone"))).toEqual([]);
});
