import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AnchoredDirectory, loadConfiguredResourceAuthority } from "@openmapx/core/build-artifacts";
import {
  type DatasetType,
  dataRevisionSchema,
  generationHardlinksPlanSchema,
  regionSchema,
} from "@openmapx/core/data-manager-contracts";
import { applyHardlinkPlan } from "@openmapx/hardlinks";
import type { StateStore } from "./state.js";

const CONFIGURATION_ROOT = "/var/lib/openmapx";
function readPlan(infraDir: string) {
  try {
    const raw = JSON.parse(
      readFileSync(join(infraDir, "state/data-manager/applied/plan.json"), "utf8"),
    );
    return {
      revisionId: dataRevisionSchema.parse(raw.revisionId),
      region: regionSchema.nullable().parse(raw.region),
      plan: generationHardlinksPlanSchema.shape.plan.parse(raw.plan),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export function dataOperationDefaults(countries: string[], infraDir = CONFIGURATION_ROOT) {
  const current = readPlan(infraDir);
  const revisionId = current?.revisionId ?? null;
  const region = current?.region || process.env.OPENMAPX_REGION || "europe/germany";
  return {
    region,
    revisionId,
    countries: countries.map((c) => c.toUpperCase()),
    allowedCountries: [...loadConfiguredResourceAuthority().countries],
  };
}

export function currentPlan(revisionId: string, infraDir = CONFIGURATION_ROOT) {
  const current = readPlan(infraDir);
  if (current?.revisionId !== revisionId) throw Error("Hardlink generation conflict");
  return current.plan;
}
export function linkCurrent(dataRoot: string, revisionId: string, infraDir = CONFIGURATION_ROOT) {
  const plan = currentPlan(revisionId, infraDir);
  const { linked, skipped, pruned } = applyHardlinkPlan(plan, { rootDir: dataRoot, prune: true });
  return {
    applied: true as const,
    entries: plan.length,
    linked,
    skipped,
    pruned,
    via: "data-manager" as const,
  };
}

// Only named dataset trees. Never delete the mount, control files, retained
// generations, active transit slots or arbitrary directories under /data.
const paths = {
  "osm-pbf": ["osm", "nominatim/osm-pbf", "regol-server/osm-pbf", "valhalla/osm-pbf"],
  "osm-pbf-bz2": ["osm-bz2", "overpass/osm-pbf-bz2"],
  gtfs: ["gtfs"],
  "tile-fonts": ["tile-fonts", "tileserver/tile-fonts"],
  "tile-mbtiles": ["tile-mbtiles", "tileserver/tile-mbtiles"],
  "osrm-graph": ["osrm-graph", "osrm/osrm-graph"],
  "otp-graph": ["otp-graph", "otp/otp-graph"],
  "pelias-placeholder-data": ["pelias/placeholder", "pelias-placeholder/pelias-placeholder-data"],
  "pelias-whosonfirst-data": ["pelias/whosonfirst", "pelias-pip/pelias-whosonfirst-data"],
} satisfies Partial<Record<DatasetType, string[]>>;
type Target = keyof typeof paths;
const aliases: Record<string, Target[]> = {
  osm: ["osm-pbf"],
  "osm-bz2": ["osm-pbf-bz2"],
  overpass: ["osm-pbf-bz2"],
  fonts: ["tile-fonts"],
  mbtiles: ["tile-mbtiles"],
  tiles: ["tile-mbtiles", "tile-fonts"],
};
export function cleanupTypes(target: string, state: StateStore) {
  const types =
    target === "all"
      ? (Object.keys(paths) as Target[])
      : Object.hasOwn(paths, target)
        ? [target as Target]
        : Object.hasOwn(aliases, target)
          ? aliases[target]
          : undefined;
  if (!types) throw Error("Unknown cleanup target");
  if (state.getLoadDiagnostics().status === "corrupt")
    throw Error("Cannot clean datasets with unreadable state");
  return types;
}
export function cleanData(dataRoot: string, target: string, state: StateStore) {
  const types = cleanupTypes(target, state);
  const root = new AnchoredDirectory(dataRoot, undefined, "shared-data");
  try {
    for (const type of types) {
      for (const path of paths[type]) {
        const [first, second] = path.split("/");
        if (!first) throw Error("Invalid dataset path");
        if (!second) rmSync(root.name(first), { force: true, recursive: true });
        else {
          let parent: AnchoredDirectory;
          try {
            parent = root.directory(first);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw error;
          }
          try {
            rmSync(parent.name(second), { force: true, recursive: true });
          } finally {
            parent.close();
          }
        }
      }
      state.replaceType(type, []);
    }
  } finally {
    root.close();
  }
}
