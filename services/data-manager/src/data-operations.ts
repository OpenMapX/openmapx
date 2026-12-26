import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AnchoredDirectory, loadConfiguredResourceAuthority } from "@openmapx/core/build-artifacts";
import {
  type DatasetType,
  dataRevisionSchema,
  dataUpdateFactsSchema,
  generationHardlinksPlanSchema,
  regionSchema,
} from "@openmapx/core/data-manager-contracts";
import {
  applyHardlinkPlan,
  managedValhallaInputs,
  refreshSourceIdentity,
} from "@openmapx/hardlinks";
import type { StateStore } from "./state.js";

const CONFIGURATION_ROOT = "/var/lib/openmapx";
function readPlan(infraDir: string) {
  try {
    const raw = JSON.parse(
      readFileSync(join(infraDir, "state/data-manager/applied/plan.json"), "utf8"),
    );
    return {
      facts: dataUpdateFactsSchema.optional().parse(raw.facts),
      revisionId: dataRevisionSchema.parse(raw.revisionId),
      region: regionSchema.nullable().parse(raw.region),
      plan: generationHardlinksPlanSchema.shape.plan.parse(raw.plan),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
export function acquiredIdentity(dataRoot: string, kind: "osm" | "fonts") {
  return refreshSourceIdentity(
    [
      {
        source: kind === "osm" ? "data/osm" : "data/tile-fonts",
        dataType: kind === "osm" ? "osm-pbf" : "tile-fonts",
        consumerService: "data-manager",
        target: "",
      },
    ],
    dataRoot,
  );
}
export function verifyAcquiredSources(
  dataRoot: string,
  types: readonly string[],
  expected?: { osm?: string; fonts?: string },
) {
  for (const [type, kind] of [
    ["osm-pbf", "osm"],
    ["tile-fonts", "fonts"],
  ] as const) {
    if (
      types.includes(type) &&
      (!expected?.[kind] || expected[kind] !== acquiredIdentity(dataRoot, kind))
    )
      throw Error(
        "Acquired input changed before publication. Review the current data and start a new refresh.",
      );
  }
}
export function existingExtracts(dataRoot: string) {
  try {
    return readdirSync(join(dataRoot, "osm"), { withFileTypes: true })
      .filter((e) => e.name.endsWith(".pbf"))
      .map((entry) => {
        if (!entry.isFile() || !/^[A-Za-z0-9][A-Za-z0-9_.-]*\.pbf$/.test(entry.name))
          throw Error("Invalid regional input");
        return entry.name;
      })
      .sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}
export function readUpdateFacts(infraDir = CONFIGURATION_ROOT) {
  const projection = readPlan(infraDir);
  if (!projection?.facts) return null;
  return { revisionId: projection.revisionId, facts: projection.facts };
}
/** The region of the applied configuration, null without one; undefined where none is published. */
export function appliedRegion(infraDir = CONFIGURATION_ROOT) {
  return readPlan(infraDir)?.region;
}
export function dataOperationDefaults(countries: string[], infraDir = CONFIGURATION_ROOT) {
  const current = readPlan(infraDir);
  const revisionId = current?.revisionId ?? null;
  const region = current?.region ?? null;
  return {
    region,
    revisionId,
    countries: countries.map((c) => c.toUpperCase()),
    allowedCountries: [...loadConfiguredResourceAuthority().countries],
  };
}

export function currentDataConfiguration(revisionId: string, infraDir = CONFIGURATION_ROOT) {
  const current = readPlan(infraDir);
  if (current?.revisionId !== revisionId) throw Error("Hardlink generation conflict");
  return current;
}
export function currentPlan(revisionId: string, infraDir = CONFIGURATION_ROOT) {
  return currentDataConfiguration(revisionId, infraDir).plan;
}
export function linkCurrent(
  dataRoot: string,
  revisionId: string,
  infraDir = CONFIGURATION_ROOT,
  sources?: readonly ("osm" | "fonts")[],
  expected?: { osm?: string; fonts?: string },
) {
  const types = sources?.map((s) => (s === "osm" ? "osm-pbf" : "tile-fonts"));
  const plan = currentPlan(revisionId, infraDir).filter(
    (entry) => !types || types.some((type) => entry.dataType === type),
  );
  if (types) {
    if (types.some((type) => !plan.some((entry) => entry.dataType === type)))
      throw Error("Selected link is no longer applied");
    verifyAcquiredSources(dataRoot, types, expected);
    refreshSourceIdentity(plan, dataRoot);
  }
  const { linked, skipped, pruned } = applyHardlinkPlan(plan, {
    rootDir: dataRoot,
    prune: !sources,
  });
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
  "osm-pbf": ["osm", "nominatim/osm-pbf", ".inputs/regol-server/osm-pbf/data.osm.pbf"],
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
      for (const path of type === "osm-pbf"
        ? [...paths[type], ...managedValhallaInputs(dataRoot)]
        : paths[type]) {
        try {
          root.withParent(path.split("/"), (name) =>
            rmSync(name, {
              force: true,
              recursive: !path.startsWith(".inputs/") && !path.startsWith("valhalla/"),
            }),
          );
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
      }
      state.replaceType(type, []);
    }
  } finally {
    root.close();
  }
}
