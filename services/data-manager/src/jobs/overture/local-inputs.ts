/** Bounded local producer metadata. Polling never hashes/parses the parquet body. */
import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { regionSchema } from "@openmapx/core/data-manager-contracts";
import { AnchoredDirectory } from "../../../../../packages/core/src/build-artifacts/filesystem";
import {
  assertValidOvertureRelease,
  OvertureCatalogueRefusedError,
  validateOverturePullContract,
} from "./stac.js";

function availableFile(directory: AnchoredDirectory, name: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(directory.name(name), constants.O_RDONLY | constants.O_NOFOLLOW);
    const stat = fstatSync(fd);
    return stat.isFile() && stat.size > 0;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function osmExtractIn(root: AnchoredDirectory, slug: string): boolean {
  let osm: AnchoredDirectory | undefined;
  try {
    osm = new AnchoredDirectory(root.name("osm"), root, "shared-data", true);
    return availableFile(osm, `${slug}.osm.pbf`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  } finally {
    osm?.close();
  }
}

/** Whether the region's OSM extract is there with content, as the Overture jobs require. */
export function osmExtractAvailable(dataDir: string, selectedRegion: string): boolean {
  const slug = regionSchema.parse(selectedRegion).replaceAll("/", "-"),
    root = new AnchoredDirectory(realpathSync(dataDir), undefined, "shared-data", true);
  try {
    return osmExtractIn(root, slug);
  } finally {
    root.close();
  }
}

export function inspectOvertureLocalInputs(dataDir: string, selectedRegion: string) {
  const region = regionSchema.parse(selectedRegion),
    slug = region.replaceAll("/", "-"),
    root = new AnchoredDirectory(realpathSync(dataDir), undefined, "shared-data", true);
  const opened: AnchoredDirectory[] = [root];
  try {
    const osmAvailable = osmExtractIn(root, slug);
    let downloadedRelease: string | null = null,
      catalogueRefusal: string | null = null,
      metadataBytes = 0;
    try {
      const directory = new AnchoredDirectory(root.name("overture"), root, false, true);
      opened.push(directory);
      const releases = directory
        .listBounded(512)
        .filter((name) => {
          try {
            assertValidOvertureRelease(name);
            return true;
          } catch {
            return false;
          }
        })
        .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
      for (const release of releases) {
        const snapshot = new AnchoredDirectory(directory.name(release), directory, false, true);
        let fd: number | undefined;
        try {
          const filename = `${slug}.parquet`;
          if (!availableFile(snapshot, filename)) continue;
          fd = openSync(snapshot.name(filename), constants.O_RDONLY | constants.O_NOFOLLOW);
          const before = fstatSync(fd, { bigint: true });
          const bytes = snapshot.read(`${slug}.contract.json`, 16 * 1024 * 1024, false);
          metadataBytes += bytes.length;
          if (metadataBytes > 64 * 1024 * 1024)
            throw Object.assign(Error("Overture inspection metadata budget exceeded"), {
              code: "E2BIG",
            });
          const contract = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
          validateOverturePullContract(contract, dataDir, release, region);
          const after = fstatSync(fd, { bigint: true }),
            named = lstatSync(snapshot.name(filename), { bigint: true });
          snapshot.check();
          if (
            before.dev !== named.dev ||
            before.ino !== named.ino ||
            before.size !== after.size ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs
          )
            throw Error("Overture partition changed during inspection");
          downloadedRelease = release;
          break;
        } catch (error) {
          // A complete pull whose places cannot be credited is reported, never
          // skipped in favour of an older release.
          if (error instanceof OvertureCatalogueRefusedError) {
            catalogueRefusal = error.message;
            break;
          }
          // Incomplete/malformed pulls cannot enable ingest. No content is exposed.
          const code = (error as NodeJS.ErrnoException).code;
          if (code && code !== "ENOENT") throw error;
        } finally {
          if (fd !== undefined) closeSync(fd);
          snapshot.close();
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    return { osmAvailable, downloadedRelease, catalogueRefusal };
  } finally {
    for (const directory of opened.reverse()) directory.close();
  }
}
