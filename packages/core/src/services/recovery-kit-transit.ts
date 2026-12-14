import { parseFeedOverlay } from "@openmapx/transitous-core";
import { AnchoredDirectory, withDirectories } from "../build-artifacts/filesystem";
import { parseCatalogPinSet } from "../catalog-pins/generation";
import { MAX_CATALOG_PIN_BYTES } from "../catalog-pins/schemas";
import { readCatalogPinSetFromInfra } from "../catalog-pins/store";
import type { CatalogPinSet } from "../catalog-pins/types";
import type { RecoveryKitEntry } from "./recovery-kit";

export const FEED_OVERLAY_PATH = "data/overrides/feeds-overlay.json";
export const CATALOG_PAIR_PATH = "catalog-pins.json";
const MAX_OVERLAY_BYTES = 4 * 1024 * 1024;

function validateOverlay(bytes: Buffer): void {
  if (bytes.length > MAX_OVERLAY_BYTES) throw new Error("Oversized feed overlay");
  parseFeedOverlay(JSON.parse(bytes.toString("utf8")));
}

/** Only this instance-relative file belongs to the kit. Never follow a configured provider path. */
export function readRecoveryFeedOverlay(infraDir: string): Buffer | null {
  const root = new AnchoredDirectory(infraDir);
  try {
    const bytes = withDirectories(root, ["data", "overrides"], false, (directory) =>
      directory.read("feeds-overlay.json", MAX_OVERLAY_BYTES, false),
    );
    validateOverlay(bytes);
    return bytes;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    // Feed validation errors can include private URLs and source names.
    throw new Error("Cannot back up the local transit feed overlay");
  } finally {
    root.close();
  }
}

/** Copy one immutable selection. The new host supplies its own leases and commit records. */
export function transitRecoveryEntries(infraDir: string): RecoveryKitEntry[] {
  const entries: RecoveryKitEntry[] = [];
  const overlay = readRecoveryFeedOverlay(infraDir);
  if (overlay) entries.push({ path: FEED_OVERLAY_PATH, mode: 0o600, bytes: overlay });
  try {
    const pair = readCatalogPinSetFromInfra(infraDir);
    if (pair)
      entries.push({
        path: CATALOG_PAIR_PATH,
        mode: 0o600,
        bytes: Buffer.from(JSON.stringify(pair)),
      });
  } catch {
    throw new Error("Cannot back up the selected transit catalogues");
  }
  return entries;
}

export function readRecoveryTransit(
  entries: ReadonlyMap<string, RecoveryKitEntry>,
): CatalogPinSet | null {
  const overlay = entries.get(FEED_OVERLAY_PATH);
  const catalog = entries.get(CATALOG_PAIR_PATH);
  if (overlay) {
    try {
      validateOverlay(overlay.bytes);
    } catch {
      throw new Error(`The recovery kit's ${FEED_OVERLAY_PATH} is invalid`);
    }
  }
  if (!catalog) return null;
  try {
    if (catalog.bytes.length <= MAX_CATALOG_PIN_BYTES)
      return parseCatalogPinSet(JSON.parse(catalog.bytes.toString("utf8")));
  } catch {
    // The error must not echo any part of the untrusted file.
  }
  throw new Error(`The recovery kit's ${CATALOG_PAIR_PATH} is invalid`);
}
