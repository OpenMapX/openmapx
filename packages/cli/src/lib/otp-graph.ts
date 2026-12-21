import { constants, copyFileSync, existsSync, linkSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { services as coreServices } from "@openmapx/core/server";
import { execa } from "execa";
import { withStagedBuildDir } from "./build-staging";
import { cliProcessOptions } from "./execution-deadline";
import { ensureBuildImages } from "./image-acquisition";
import { resolveOsmPbf } from "./osm-pbf";
import { repoPaths } from "./paths";

export const OTP_GRAPH_DIR = "otp-graph";
export const OTP_GRAPH_FILENAME = "graph.obj";
export const DEFAULT_OTP_BUILD_JAVA_TOOL_OPTIONS = "-Xmx24g";
export const OTP_BUILD_JAVA_TOOL_OPTIONS_ENV = "OTP_BUILD_JAVA_TOOL_OPTIONS";

export type CommandRunner = (
  command: string,
  args: string[],
  opts: { cwd?: string; stdio?: "inherit" | "pipe" },
) => Promise<void>;

export interface BuildOtpGraphOptions {
  rootDir?: string;
  region?: string;
  image: string;
  javaToolOptions?: string;
  runner?: CommandRunner;
}

export interface BuildOtpGraphResult {
  sourcePbf: string;
  graphDir: string;
  graphPath: string;
  gtfsFeeds: string[];
  image: string;
  javaToolOptions: string;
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

function linkOrCopy(source: string, target: string): void {
  try {
    linkSync(source, target);
  } catch {
    // An existing target can be a hardlink to another feed.
    copyFileSync(source, target, constants.COPYFILE_EXCL);
  }
}

function gtfsTargetName(sourceName: string, reserved: ReadonlySet<string>): string {
  if (sourceName.toLowerCase().includes("gtfs")) return sourceName;
  const base = basename(sourceName, ".zip");
  let name = `${base}.gtfs.zip`;
  for (let i = 1; reserved.has(name.toLowerCase()); i++) name = `${base}.${i}.gtfs.zip`;
  return name;
}

function stageGtfsFeeds(gtfsDir: string, graphDir: string): string[] {
  if (!existsSync(gtfsDir)) return [];
  const feeds = readdirSync(gtfsDir)
    .filter((name) => name.endsWith(".zip"))
    .filter((name) => statSync(join(gtfsDir, name)).isFile())
    .sort();

  const reserved = new Set(feeds.map((name) => name.toLowerCase()));
  const staged: string[] = [];
  for (const feed of feeds) {
    const name = gtfsTargetName(feed, reserved);
    reserved.add(name.toLowerCase());
    const target = join(graphDir, name);
    linkOrCopy(join(gtfsDir, feed), target);
    staged.push(target);
  }
  return staged;
}

function dockerOtpArgs(
  graphDir: string,
  buildConfigPath: string,
  image: string,
  javaToolOptions: string,
): string[] {
  return [
    "run",
    coreServices.NO_PULL_FLAG,
    "--rm",
    "--name",
    "openmapx-build-otp",
    "-e",
    `JAVA_TOOL_OPTIONS=${javaToolOptions}`,
    "-v",
    `${graphDir}:/var/opentripplanner`,
    "-v",
    `${buildConfigPath}:/var/opentripplanner/build-config.json:ro`,
    image,
    "--build",
    "--save",
  ];
}

export async function buildOtpGraph(opts: BuildOtpGraphOptions): Promise<BuildOtpGraphResult> {
  const paths = repoPaths(opts.rootDir);
  const dataDir = join(paths.infraDir, "data");
  const sourcePbf = resolveOsmPbf(dataDir, opts.region, "OTP");
  if (basename(sourcePbf) === "planet.osm.pbf" || statSync(sourcePbf).size > 50_000_000_000) {
    throw new Error(
      "OTP cannot build planet-scale graphs (>50GB). Use MOTIS for planet-scale transit.",
    );
  }

  const graphDir = resolve(dataDir, OTP_GRAPH_DIR);
  const image = opts.image;
  const javaToolOptions =
    opts.javaToolOptions ||
    process.env[OTP_BUILD_JAVA_TOOL_OPTIONS_ENV]?.trim() ||
    DEFAULT_OTP_BUILD_JAVA_TOOL_OPTIONS;
  const runner = opts.runner ?? defaultRunner;
  // The release's copy (or the operator's override) the applied generation mounts.
  const buildConfigPath = coreServices.appliedServiceFile(
    paths.infraDir,
    "otp",
    "config/build-config.json",
  );

  // Present before the run, which never pulls.
  await ensureBuildImages([image], runner, { cwd: paths.infraDir, infraDir: paths.infraDir });
  const gtfsFeeds = await withStagedBuildDir(graphDir, async (nextDir) => {
    linkOrCopy(sourcePbf, join(nextDir, basename(sourcePbf)));
    const staged = stageGtfsFeeds(join(dataDir, "gtfs"), nextDir);
    await runner("docker", dockerOtpArgs(nextDir, buildConfigPath, image, javaToolOptions), {
      cwd: paths.infraDir,
      stdio: "inherit",
    });
    if (!existsSync(join(nextDir, OTP_GRAPH_FILENAME))) {
      throw new Error(`OTP build finished but did not create ${OTP_GRAPH_FILENAME}`);
    }
    return staged.map((path) => join(graphDir, basename(path)));
  });

  const graphPath = join(graphDir, OTP_GRAPH_FILENAME);

  return {
    sourcePbf,
    graphDir,
    graphPath,
    gtfsFeeds,
    image,
    javaToolOptions,
  };
}
