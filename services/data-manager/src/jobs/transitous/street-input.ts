import { lstatSync } from "node:fs";
import { join } from "node:path";

/** Downloads replace the regional file atomically. Legacy manual installations
 * may still have the only copy in the producer or active slot. */
export function streetInput(dataDir: string, liveDir: string | undefined, name: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.osm\.pbf$/.test(name))
    throw Error("Expected a plain street extract filename ending in .osm.pbf");
  for (const [source, dir] of [
    ["regional", join(dataDir, "osm")],
    ["out", join(dataDir, "gtfs")],
    ["live", liveDir],
  ] as const) {
    if (!dir) continue;
    const directory = lstatSync(dir, { throwIfNoEntry: false });
    if (!directory) continue;
    if (!directory.isDirectory()) throw Error("Invalid street input directory");
    const path = join(dir, name);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || !stat.size) throw Error(`Invalid street extract ${name} in ${source}`);
    return { source, path, stat };
  }
  return undefined;
}
