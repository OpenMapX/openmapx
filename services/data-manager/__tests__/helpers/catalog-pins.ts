/** A catalog pin store for a test: Data Manager reads it at CATALOG_PINS_DIR. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CatalogPinSet,
  createCatalogPinSet,
  initializeCatalogPins,
  type TransitousLock,
} from "@openmapx/core/catalog-pins";

export const FIXTURE_TRANSITOUS_LOCK: TransitousLock = {
  ref: `main@${"a".repeat(40)}`,
  submodules: {},
  lockedAt: "2026-04-20T12:00:00.000Z",
  lockedBy: "test",
};
export function fixtureCatalogPins(transitous: TransitousLock = FIXTURE_TRANSITOUS_LOCK) {
  return createCatalogPinSet(transitous, {
    schemaVersion: 1,
    source: "mobilitydata-gbfs",
    commit: "b".repeat(40),
    url: `https://raw.githubusercontent.com/MobilityData/gbfs/${"b".repeat(40)}/systems.csv`,
    sha256: "c".repeat(64),
    lockedAt: "2026-04-20T12:00:00.000Z",
    lockedBy: "test",
  });
}

/** Selects `pins` in a fresh store and points CATALOG_PINS_DIR at it until `release`. */
export async function useCatalogPins(pins: CatalogPinSet = fixtureCatalogPins()) {
  const root = mkdtempSync(join(tmpdir(), "openmapx-catalog-pins-")),
    pinsDir = join(root, "catalog-pins"),
    previous = process.env.CATALOG_PINS_DIR;
  await initializeCatalogPins(pinsDir, pins);
  process.env.CATALOG_PINS_DIR = pinsDir;
  return {
    pinsDir,
    pins,
    release() {
      if (previous === undefined) delete process.env.CATALOG_PINS_DIR;
      else process.env.CATALOG_PINS_DIR = previous;
      rmSync(root, { recursive: true, force: true });
    },
  };
}
