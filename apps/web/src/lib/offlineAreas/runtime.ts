import { recordOfflinePackageMetric } from "./packageMetrics";
import type { OfflinePackageResolver } from "./packageResolver";
import {
  configureDefaultOfflinePackageResolver,
  getDefaultOfflinePackageResolver,
} from "./packageResolver";
import { createOfflinePackageStorage } from "./packageStorage";
import { hasOfflineGlyphAssets } from "./packageStyle";

let initialization: Promise<OfflinePackageResolver | undefined> | undefined;

/** Discover the current server dataset and prepare the page-side package resolver. */
export function ensureOfflinePackageRuntime(): Promise<OfflinePackageResolver | undefined> {
  if (initialization) return initialization;
  const started = (async () => {
    const storage = createOfflinePackageStorage();
    const localRecords = await storage.list();
    for (const record of localRecords) {
      if (record.status !== "ready" || (await hasOfflineGlyphAssets(record.manifest))) continue;
      const reconcileFrom = record.updatedAt;
      record.status = "error";
      record.lastError = {
        code: "OFFLINE_ASSETS_UNAVAILABLE",
        message: "The offline glyph cache is missing and must be downloaded again.",
      };
      record.updatedAt = Date.now();
      await storage.put(record, reconcileFrom);
    }
    const ready = localRecords.find((record) => record.status === "ready");
    if (ready?.status !== "ready") {
      const unreadable = localRecords.some(
        (record) => record.status === "error" && record.lastError?.code === "STORAGE_UNAVAILABLE",
      );
      if (unreadable) throw new Error("The downloaded areas cannot be read right now.");
      recordOfflinePackageMetric({
        event: "cold-reload",
        status: "no-local-package",
        browserCapability: {
          indexedDb: typeof indexedDB !== "undefined",
          opfs:
            typeof navigator !== "undefined" &&
            typeof navigator.storage?.getDirectory === "function",
          cacheStorage: typeof caches !== "undefined",
        },
      });
      return undefined;
    }
    recordOfflinePackageMetric({
      event: "cold-reload",
      packageId: ready.id,
      status: "local-package",
      datasetVersion: ready.manifest.dataset.version,
      glyphsVersion: ready.manifest.glyphs.version,
      byteLength: ready.manifest.archive.byteLength,
    });
    const resolver = configureDefaultOfflinePackageResolver({
      tileSchema: "openmaptiles",
    });
    await resolver.refresh();
    return resolver;
  })().catch(() => {
    // Whether the device has areas is still unknown, so the next caller looks again.
    if (initialization === started) initialization = undefined;
    return undefined;
  });
  initialization = started;
  return started;
}

export function resetOfflinePackageRuntime(): void {
  initialization = undefined;
}

/**
 * Looks at the device again, whose areas another window can have changed. The
 * areas known so far stay while they cannot be listed.
 */
export async function refreshOfflinePackageRuntime(): Promise<void> {
  const last = initialization;
  const resolver = await last;
  if (resolver) await resolver.refresh().catch(() => {});
  else if (initialization === last) resetOfflinePackageRuntime();
}

export function currentOfflinePackageResolver(): OfflinePackageResolver | undefined {
  return getDefaultOfflinePackageResolver();
}
