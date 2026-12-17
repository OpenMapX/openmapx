import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { withStagedBuildDir } from "./build-staging";
import { cliProcessOptions } from "./execution-deadline";
import { ensureBuildImages } from "./image-acquisition";
import { resolveOsmPbf } from "./osm-pbf";
import { repoPaths } from "./paths";

export const OSRM_GRAPH_DIR = "osrm-graph";
export const OSRM_INPUT_FILENAME = "region.osm.pbf";
export const OSRM_GRAPH_BASENAME = "region.osrm";
/** The last stage's output. OSRM names its files after the base name and
 * writes no file with the base name itself. */
export const OSRM_CUSTOMIZED_FILENAME = `${OSRM_GRAPH_BASENAME}.mldgr`;
export const DEFAULT_OSRM_PROFILE = "/opt/car.lua";
/**
 * Per-edge speed overrides consumed by `osrm-customize --segment-speed-file`.
 * We always pass the flag (with an empty file by default) so swapping in a
 * populated CSV becomes a config change instead of a pipeline rewrite. Format:
 * `from_node,to_node,speed[,rate]` per row, no header.
 */
export const OSRM_TRAFFIC_FILENAME = "segment-speeds.csv";
const PBF_HASH_FILE = ".osrm-pbf-hash";

export type CommandRunner = (
  command: string,
  args: string[],
  opts: { cwd?: string; stdio?: "inherit" | "pipe" },
) => Promise<void>;

export interface BuildOsrmGraphOptions {
  rootDir?: string;
  region?: string;
  image: string;
  profile?: string;
  runner?: CommandRunner;
}

export interface BuildOsrmGraphResult {
  sourcePbf: string;
  graphDir: string;
  /** The base path OSRM's files share, as `osrm-routed` takes it; no file has this name. */
  graphPath: string;
  image: string;
  profile: string;
  /** True when the inputs matched the previous build and nothing ran. */
  skipped: boolean;
}

export function resolveOsmPbfForOsrm(dataDir: string, region?: string): string {
  return resolveOsmPbf(dataDir, region, "OSRM");
}

function linkOrCopy(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch {
    copyFileSync(source, target);
  }
}

/**
 * Ensure the segment-speed CSV exists. We always pass `--segment-speed-file`
 * to `osrm-customize` so the traffic-update path is wired even when no
 * overrides are configured; OSRM accepts an empty file as zero overrides.
 */
function ensureTrafficCsv(csvPath: string): void {
  if (!existsSync(csvPath)) {
    mkdirSync(dirname(csvPath), { recursive: true });
    writeFileSync(csvPath, "", "utf-8");
  }
}

async function defaultRunner(
  command: string,
  args: string[],
  opts: { cwd?: string; stdio?: "inherit" | "pipe" },
): Promise<void> {
  await execa(command, args, {
    ...cliProcessOptions(),
    cwd: opts.cwd,
    stdio: opts.stdio ?? "inherit",
  });
}

function dockerOsrmArgs(graphDir: string, image: string, command: string[]): string[] {
  // Container name is keyed off the OSRM subcommand (extract/partition/customize)
  // so the three sequential builds don't collide and are easy to spot in `docker ps`.
  const stage = command[0]?.replace(/^osrm-/, "") ?? "build";
  return [
    "run",
    coreServices.NO_PULL_FLAG,
    "--rm",
    "--name",
    `openmapx-build-osrm-${stage}`,
    "-v",
    `${graphDir}:/data`,
    image,
    ...command,
  ];
}

/**
 * Hash the input PBF (size + sha256) so we can skip the OSRM extract/partition/
 * customize cycle when the source data hasn't changed. OSRM's three-stage build
 * is the slowest part of the routing stack — saving it on a no-op rebuild is
 * worth the few seconds of hashing.
 */
async function hashPbf(pbfPath: string): Promise<string> {
  const stat = statSync(pbfPath);
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash("sha256");
    const stream = createReadStream(pbfPath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolveHash(`${stat.size}:${hash.digest("hex")}`));
    stream.on("error", rejectHash);
  });
}

export async function buildOsrmGraph(opts: BuildOsrmGraphOptions): Promise<BuildOsrmGraphResult> {
  const paths = repoPaths(opts.rootDir);
  const dataDir = join(paths.infraDir, "data");
  const graphDir = resolve(dataDir, OSRM_GRAPH_DIR);
  const sourcePbf = resolveOsmPbfForOsrm(dataDir, opts.region);
  if (basename(sourcePbf) === "planet.osm.pbf" || statSync(sourcePbf).size > 50_000_000_000) {
    throw new Error(
      "OSRM cannot build planet-scale graphs (>50GB). Use Valhalla for planet-scale routing.",
    );
  }
  const profile = opts.profile ?? DEFAULT_OSRM_PROFILE;
  const runner = opts.runner ?? defaultRunner;

  // Skip the build entirely if the input PBF hash matches the one captured
  // by the previous build AND the graph artefact still exists. The hash file
  // also encodes the OSRM image, the profile and the traffic CSV's content
  // hash, so changing any of them forces a rebuild even on an identical PBF —
  // the graph format is bound to the image that wrote it.
  const trafficCsvPath = join(graphDir, OSRM_TRAFFIC_FILENAME);
  ensureTrafficCsv(trafficCsvPath);
  const trafficHash = createHash("sha256").update(readFileSync(trafficCsvPath)).digest("hex");
  const newHash = `transfer-v2|${opts.image}|${profile}|${await hashPbf(sourcePbf)}|traffic:${trafficHash}`;
  const hashPath = join(graphDir, PBF_HASH_FILE);
  const graphPath = join(graphDir, OSRM_GRAPH_BASENAME);
  if (existsSync(hashPath) && existsSync(join(graphDir, OSRM_CUSTOMIZED_FILENAME))) {
    try {
      const previous = readFileSync(hashPath, "utf-8").trim();
      if (previous === newHash) {
        return {
          sourcePbf,
          graphDir,
          graphPath,
          image: opts.image,
          profile,
          skipped: true,
        };
      }
    } catch {
      // Hash file unreadable — fall through and rebuild.
    }
  }

  const cwd = paths.infraDir;
  // Present before the first run, which never pulls.
  await ensureBuildImages([opts.image], runner, { cwd, infraDir: paths.infraDir });
  await withStagedBuildDir(graphDir, async (nextDir) => {
    // The traffic CSV is the edge-weight handoff and part of the cache key, so
    // it carries over into every rebuild.
    copyFileSync(trafficCsvPath, join(nextDir, OSRM_TRAFFIC_FILENAME));
    linkOrCopy(sourcePbf, join(nextDir, OSRM_INPUT_FILENAME));
    await runner(
      "docker",
      dockerOsrmArgs(nextDir, opts.image, [
        "osrm-extract",
        "-p",
        profile,
        `/data/${OSRM_INPUT_FILENAME}`,
      ]),
      { cwd, stdio: "inherit" },
    );
    await runner(
      "docker",
      dockerOsrmArgs(nextDir, opts.image, ["osrm-partition", `/data/${OSRM_GRAPH_BASENAME}`]),
      { cwd, stdio: "inherit" },
    );
    await runner(
      "docker",
      dockerOsrmArgs(nextDir, opts.image, [
        "osrm-customize",
        `/data/${OSRM_GRAPH_BASENAME}`,
        "--segment-speed-file",
        `/data/${OSRM_TRAFFIC_FILENAME}`,
      ]),
      { cwd, stdio: "inherit" },
    );
    if (!existsSync(join(nextDir, OSRM_CUSTOMIZED_FILENAME))) {
      throw new Error(`OSRM build finished but did not create ${OSRM_CUSTOMIZED_FILENAME}`);
    }
    writeFileSync(join(nextDir, PBF_HASH_FILE), `${newHash}\n`, "utf-8");
  });

  return {
    sourcePbf,
    graphDir,
    graphPath,
    image: opts.image,
    profile,
    skipped: false,
  };
}
