import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildOsrmGraph,
  type CommandRunner,
  DEFAULT_OSRM_PROFILE,
  OSRM_CUSTOMIZED_FILENAME,
  OSRM_GRAPH_BASENAME,
  OSRM_GRAPH_DIR,
  OSRM_INPUT_FILENAME,
  OSRM_TRAFFIC_FILENAME,
  resolveOsmPbfForOsrm,
} from "../src/lib/osrm-graph";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-osrm-graph-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "services"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker", "data", "osm"), { recursive: true });
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** The host dir the fake OSRM container sees as `/data`. */
function mountedDataDir(args: string[]): string {
  const mount = args.find((arg) => arg.endsWith(":/data"));
  if (!mount) throw new Error("no /data mount");
  return mount.slice(0, -":/data".length);
}

describe("resolveOsmPbfForOsrm", () => {
  it("resolves the expected region file", () => {
    const dataDir = join(tmp, "infra", "docker", "data");
    const pbf = join(dataDir, "osm", "europe-germany.osm.pbf");
    writeFileSync(pbf, "PBF");

    expect(resolveOsmPbfForOsrm(dataDir, "europe/germany")).toBe(pbf);
  });

  it("requires a region when multiple PBF files are present", () => {
    const dataDir = join(tmp, "infra", "docker", "data");
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    writeFileSync(join(dataDir, "osm", "planet.osm.pbf"), "PBF");

    expect(() => resolveOsmPbfForOsrm(dataDir)).toThrow(/Multiple OSM PBF files/);
  });
});

describe("buildOsrmGraph", () => {
  it("rejects planet-scale inputs", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "planet.osm.pbf");
    writeFileSync(pbf, "PBF");

    await expect(
      buildOsrmGraph({
        rootDir: tmp,
        region: "planet",
        image: "ghcr.io/project-osrm/osrm-backend:latest",
      }),
    ).rejects.toThrow("OSRM cannot build planet-scale graphs");
  });

  it("runs OSRM extract, partition, and customize in the OSRM Docker image", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf");
    writeFileSync(pbf, "PBF");

    const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
    const graphDir = join(tmp, "infra", "docker", "data", OSRM_GRAPH_DIR);
    const runner: CommandRunner = async (command, args, opts) => {
      calls.push({ command, args, cwd: opts.cwd });
      if (args.includes("osrm-customize")) {
        writeFileSync(join(mountedDataDir(args), OSRM_CUSTOMIZED_FILENAME), "GRAPH");
      }
    };

    const result = await buildOsrmGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "ghcr.io/project-osrm/osrm-backend:latest",
      runner,
    });

    expect(readFileSync(join(graphDir, OSRM_INPUT_FILENAME), "utf-8")).toBe("PBF");
    expect(result.graphPath).toBe(join(graphDir, OSRM_GRAPH_BASENAME));
    // The image is inspected once before the first run, and no run pulls.
    expect(calls[0]?.args).toEqual([
      "image",
      "inspect",
      "ghcr.io/project-osrm/osrm-backend:latest",
    ]);
    const runs = calls.slice(1);
    expect(runs.map((call) => call.args.slice(0, 2))).toEqual([
      ["run", "--pull=never"],
      ["run", "--pull=never"],
      ["run", "--pull=never"],
    ]);
    expect(runs.map((call) => call.args.find((arg) => arg.startsWith("osrm-")))).toEqual([
      "osrm-extract",
      "osrm-partition",
      "osrm-customize",
    ]);
    expect(runs[0]?.args).toEqual(
      expect.arrayContaining([
        "run",
        "--rm",
        "-v",
        `${graphDir}.next:/data`,
        "ghcr.io/project-osrm/osrm-backend:latest",
        "osrm-extract",
        "-p",
        DEFAULT_OSRM_PROFILE,
        `/data/${OSRM_INPUT_FILENAME}`,
      ]),
    );
    expect(existsSync(`${result.graphPath}.mldgr`)).toBe(true);
  });

  it("creates an empty segment-speed CSV and threads --segment-speed-file into osrm-customize", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf");
    writeFileSync(pbf, "PBF");

    const calls: Array<{ command: string; args: string[] }> = [];
    const graphDir = join(tmp, "infra", "docker", "data", OSRM_GRAPH_DIR);
    const runner: CommandRunner = async (command, args) => {
      calls.push({ command, args });
      if (args.includes("osrm-customize")) {
        writeFileSync(join(mountedDataDir(args), OSRM_CUSTOMIZED_FILENAME), "GRAPH");
      }
    };

    await buildOsrmGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "ghcr.io/project-osrm/osrm-backend:latest",
      runner,
    });

    const csvPath = join(graphDir, OSRM_TRAFFIC_FILENAME);
    expect(existsSync(csvPath)).toBe(true);
    expect(readFileSync(csvPath, "utf-8")).toBe("");

    const customizeCall = calls.find((call) => call.args.includes("osrm-customize"));
    expect(customizeCall?.args).toEqual(
      expect.arrayContaining([
        "osrm-customize",
        `/data/${OSRM_GRAPH_BASENAME}`,
        "--segment-speed-file",
        `/data/${OSRM_TRAFFIC_FILENAME}`,
      ]),
    );
  });

  it("rebuilds when the segment-speed CSV changes even if the PBF is identical", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf");
    writeFileSync(pbf, "PBF");

    const graphDir = join(tmp, "infra", "docker", "data", OSRM_GRAPH_DIR);
    let buildCount = 0;
    const runner: CommandRunner = async (_command, args) => {
      if (args.includes("osrm-customize")) {
        buildCount += 1;
        writeFileSync(join(mountedDataDir(args), OSRM_CUSTOMIZED_FILENAME), "GRAPH");
      }
    };

    await buildOsrmGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "ghcr.io/project-osrm/osrm-backend:latest",
      runner,
    });
    expect(buildCount).toBe(1);

    // Identical inputs — no rebuild.
    await buildOsrmGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "ghcr.io/project-osrm/osrm-backend:latest",
      runner,
    });
    expect(buildCount).toBe(1);

    // Populate the CSV — should trigger a rebuild because the hash changed.
    writeFileSync(join(graphDir, OSRM_TRAFFIC_FILENAME), "1,2,30\n");
    await buildOsrmGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "ghcr.io/project-osrm/osrm-backend:latest",
      runner,
    });
    expect(buildCount).toBe(2);
    expect(readFileSync(join(graphDir, OSRM_TRAFFIC_FILENAME), "utf-8")).toBe("1,2,30\n");
  });

  it("rebuilds when the OSRM image changes and reports skipped builds", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf"), "PBF");
    let buildCount = 0;
    const runner: CommandRunner = async (_command, args) => {
      if (args.includes("osrm-customize")) {
        buildCount += 1;
        writeFileSync(join(mountedDataDir(args), OSRM_CUSTOMIZED_FILENAME), "GRAPH");
      }
    };
    const build = (image: string) =>
      buildOsrmGraph({ rootDir: tmp, region: "europe/germany", image, runner });

    expect((await build("osrm:1")).skipped).toBe(false);
    expect((await build("osrm:1")).skipped).toBe(true);
    expect((await build("osrm:2")).skipped).toBe(false);
    expect(buildCount).toBe(2);
  });

  it("runs no stage when the OSRM image cannot be pulled", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf"), "PBF");
    const calls: string[][] = [];
    await expect(
      buildOsrmGraph({
        rootDir: tmp,
        region: "europe/germany",
        image: "osrm:missing",
        runner: async (_command, args) => {
          calls.push(args);
          if (args[0] === "image")
            throw Object.assign(new Error("failed"), {
              stderr: args[1] === "pull" ? "manifest unknown" : "No such image",
            });
        },
      }),
    ).rejects.toThrow("The image osrm:missing could not be pulled: manifest unknown");
    expect(calls).toEqual([
      ["image", "inspect", "osrm:missing"],
      ["image", "pull", "osrm:missing"],
    ]);
  });

  it("keeps the previous graph when a stage fails", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf"), "PBF");
    const graphDir = join(tmp, "infra", "docker", "data", OSRM_GRAPH_DIR);
    mkdirSync(graphDir, { recursive: true });
    writeFileSync(join(graphDir, OSRM_GRAPH_BASENAME), "OLD");

    await expect(
      buildOsrmGraph({
        rootDir: tmp,
        region: "europe/germany",
        image: "ghcr.io/project-osrm/osrm-backend:latest",
        runner: async (_command, args) => {
          if (args.includes("osrm-partition")) throw new Error("partition OOM");
        },
      }),
    ).rejects.toThrow(/partition OOM/);
    expect(readFileSync(join(graphDir, OSRM_GRAPH_BASENAME), "utf-8")).toBe("OLD");
    expect(existsSync(`${graphDir}.next`)).toBe(false);
  });
});
