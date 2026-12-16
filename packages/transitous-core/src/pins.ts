import { readFileSync } from "node:fs";
import {
  decodeGbfsCatalogLock,
  decodeTransitousLock,
  type GbfsCatalogLock,
  type TransitousLock,
} from "./catalog-pins.js";

/**
 * The catalog pins a release ships (`@openmapx/transitous-core/pins`). Data
 * Manager selects them when its pin store is still empty.
 *
 * They are read through literal `new URL(…, import.meta.url)` references: a
 * runtime bundle or image carries copies of the repository's
 * `infra/docker/transitous.lock.json` and `gbfs-catalog.lock.json` and reads
 * those, never the host's; run from source, they are the checkout's own files.
 */

/** The release's Transitous catalog pin. */
export function releaseTransitousPin(): TransitousLock {
  return decodeTransitousLock(
    JSON.parse(
      readFileSync(new URL("../../../infra/docker/transitous.lock.json", import.meta.url), "utf8"),
    ),
    "The release's Transitous catalog pin",
  );
}

/** The release's GBFS registry pin. */
export function releaseGbfsCatalogPin(): GbfsCatalogLock {
  return decodeGbfsCatalogLock(
    JSON.parse(
      readFileSync(
        new URL("../../../infra/docker/gbfs-catalog.lock.json", import.meta.url),
        "utf8",
      ),
    ),
    "The release's GBFS catalog pin",
  );
}
