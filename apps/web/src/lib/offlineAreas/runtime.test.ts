import type { OfflineMapPackageManifest } from "@openmapx/core";
import { beforeEach, expect, it, vi } from "vitest";
import {
  ensureOfflinePackageRuntime,
  refreshOfflinePackageRuntime,
  resetOfflinePackageRuntime,
} from "./runtime";
import type { OfflinePackageRecord } from "./types";

const area = (id: string) =>
  ({
    id,
    status: "ready",
    manifest: {
      packageId: id,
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
  }) as OfflinePackageRecord;

const list = vi.fn(async (): Promise<OfflinePackageRecord[]> => []);
vi.mock("./packageStorage", () => ({
  createOfflinePackageStorage: () => ({ list, put: async () => {} }),
}));
const known = async () => (await ensureOfflinePackageRuntime())?.compatiblePackageIds() ?? [];

beforeEach(() => {
  resetOfflinePackageRuntime();
  list.mockReset().mockResolvedValue([]);
  vi.stubGlobal("caches", { open: async () => ({ match: async () => new Response() }) });
});

it("finds areas that another window has downloaded or removed, once it looks again", async () => {
  expect(await known()).toEqual([]);
  list.mockResolvedValue([area("berlin")]);
  expect(await known()).toEqual([]);
  await refreshOfflinePackageRuntime();
  expect(await known()).toEqual(["berlin"]);

  list.mockResolvedValue([area("berlin"), area("hamburg")]);
  await refreshOfflinePackageRuntime();
  expect(await known()).toEqual(["berlin", "hamburg"]);

  list.mockResolvedValue([area("hamburg")]);
  await refreshOfflinePackageRuntime();
  expect(await known()).toEqual(["hamburg"]);
});

it("keeps the areas it knows while they cannot be listed", async () => {
  list.mockResolvedValue([area("berlin")]);
  await known();
  list.mockRejectedValue(new Error("bridge closed"));
  await refreshOfflinePackageRuntime();
  expect(await known()).toEqual(["berlin"]);
});
