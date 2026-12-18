import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STREET_DETAIL_SCHEMA } from "../src/lib/street-detail-schema";
import {
  buildTileMbtiles,
  type CommandRunner,
  defaultPlanetilerJavaToolOptions,
  PLANET_PLANETILER_JAVA_TOOL_OPTIONS,
  PLANETILER_JAVA_TOOL_OPTIONS_ENV,
  PLANETILER_WORK_DIR,
  PLANETILER_WORK_DIR_ENV,
  STREET_DETAIL_MBTILES_FILENAME,
  TILE_MBTILES_DIR,
  TILE_MBTILES_FILENAME,
  TILESERVER_BASEMAP_ENV,
  tileserverBasemapMode,
} from "../src/lib/tile-mbtiles";

const IMAGE = "ghcr.io/onthegomap/planetiler:0.11.2@sha256:abc";
const RUST = "ghcr.io/iandees/planetiler-rust:edge@sha256:def";
const IMAGES = { java: IMAGE, rust: RUST };

let tmp: string;
let dataDir: string;

beforeEach(() => {
  delete process.env[PLANETILER_JAVA_TOOL_OPTIONS_ENV];
  delete process.env[PLANETILER_WORK_DIR_ENV];
  delete process.env[TILESERVER_BASEMAP_ENV];
  delete process.env.PLANETILER_ENGINE;
  tmp = mkdtempSync(join(tmpdir(), "openmapx-tile-mbtiles-"));
  dataDir = join(tmp, "infra", "docker", "data");
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "services"), { recursive: true });
  mkdirSync(join(dataDir, "osm"), { recursive: true });
});

afterEach(() => {
  delete process.env[PLANETILER_JAVA_TOOL_OPTIONS_ENV];
  delete process.env[PLANETILER_WORK_DIR_ENV];
  delete process.env[TILESERVER_BASEMAP_ENV];
  delete process.env.PLANETILER_ENGINE;
  rmSync(tmp, { recursive: true, force: true });
});

function userArgs(): string[] {
  if (typeof process.getuid !== "function" || typeof process.getgid !== "function") return [];
  return ["--user", `${process.getuid()}:${process.getgid()}`];
}

/**
 * Writes each run's archive (named by `--output=/output/…`) into whatever
 * `/output` is mounted from. `calls` holds the runs; the image commands
 * before them go to `images`.
 */
function writingRunner(calls: string[][], images: string[][] = []): CommandRunner {
  return async (_command, args) => {
    if (args[0] === "image") {
      images.push(args);
      return;
    }
    calls.push(args);
    const output = args.find((arg) => arg.endsWith(":/output"))?.replace(/:\/output$/, "");
    const name = args.find((arg) => arg.startsWith("--output=/output/"))?.slice(17);
    if (output && name) writeFileSync(join(output, name), name);
  };
}

function streetDetailArgs(outputDir: string, workDir: string, pbf: string, planet = false) {
  return [
    "run",
    "--pull=never",
    "--rm",
    "--name",
    "openmapx-build-street-detail",
    ...userArgs(),
    "-e",
    planet
      ? `JAVA_TOOL_OPTIONS=${PLANET_PLANETILER_JAVA_TOOL_OPTIONS}`
      : "JAVA_TOOL_OPTIONS=-Xmx2g",
    "-v",
    `${join(dataDir, "osm")}:/osm:ro`,
    "-v",
    `${outputDir}.next:/output`,
    "-v",
    `${workDir}:/work`,
    IMAGE,
    "generate-custom",
    "--schema=/work/street-detail.yml",
    `--osm-path=/osm/${pbf}`,
    `--output=/output/${STREET_DETAIL_MBTILES_FILENAME}`,
    "--tmpdir=/work/tmp-street-detail",
    ...(planet ? ["--nodemap-type=array"] : []),
    "--force",
  ];
}

describe("buildTileMbtiles", () => {
  it("builds an extract into a staged dir with a persistent work dir and Planetiler defaults", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const outputDir = join(dataDir, TILE_MBTILES_DIR);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, TILE_MBTILES_FILENAME), "OLD");

    const calls: string[][] = [];
    const images: string[][] = [];
    const result = await buildTileMbtiles({
      rootDir: tmp,
      region: "europe/germany",
      images: IMAGES,
      runner: writingRunner(calls, images),
    });

    const workDir = join(dataDir, PLANETILER_WORK_DIR);
    // The image is made present once, before the runs, which never pull.
    expect(images).toEqual([["image", "inspect", IMAGE]]);
    expect(calls).toHaveLength(2);
    expect(calls.slice(0, 1)).toEqual([
      [
        "run",
        "--pull=never",
        "--rm",
        "--name",
        "openmapx-build-tileserver",
        ...userArgs(),
        "-e",
        "JAVA_TOOL_OPTIONS=-Xmx2g",
        "-v",
        `${join(dataDir, "osm")}:/osm:ro`,
        "-v",
        `${outputDir}.next:/output`,
        "-v",
        `${workDir}:/work`,
        IMAGE,
        "--download",
        "--transliterate=true",
        "--download-dir=/work/sources",
        "--osm-path=/osm/europe-germany.osm.pbf",
        `--output=/output/${TILE_MBTILES_FILENAME}`,
        "--tmpdir=/work/tmp",
        "--force",
      ],
    ]);
    expect(calls[1]).toEqual(streetDetailArgs(outputDir, workDir, "europe-germany.osm.pbf"));
    expect(result.files).toEqual([
      join(outputDir, TILE_MBTILES_FILENAME),
      join(outputDir, STREET_DETAIL_MBTILES_FILENAME),
    ]);
    expect(readFileSync(join(outputDir, TILE_MBTILES_FILENAME), "utf-8")).toBe(
      TILE_MBTILES_FILENAME,
    );
    expect(existsSync(`${outputDir}.next`)).toBe(false);
    expect(existsSync(workDir)).toBe(true);
    expect(result).toMatchObject({ javaToolOptions: "-Xmx2g", workDir, image: IMAGE });
  });

  it("uses the array node map and fixed heap only for the planet", async () => {
    writeFileSync(join(dataDir, "osm", "planet.osm.pbf"), "PBF");
    const calls: string[][] = [];
    await buildTileMbtiles({
      rootDir: tmp,
      region: "planet",
      images: IMAGES,
      runner: writingRunner(calls),
    });
    expect(calls[0]).toContain("--nodemap-type=array");
    expect(calls[0]).toContain(`JAVA_TOOL_OPTIONS=${PLANET_PLANETILER_JAVA_TOOL_OPTIONS}`);
    expect(calls[1]).toEqual(
      streetDetailArgs(
        join(dataDir, TILE_MBTILES_DIR),
        join(dataDir, PLANETILER_WORK_DIR),
        "planet.osm.pbf",
        true,
      ),
    );
  });

  it("takes heap and work dir overrides from the environment", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const scratch = join(tmp, "scratch-disk");
    process.env[PLANETILER_JAVA_TOOL_OPTIONS_ENV] = "-Xmx9g";
    process.env[PLANETILER_WORK_DIR_ENV] = scratch;
    const calls: string[][] = [];
    await buildTileMbtiles({ rootDir: tmp, images: IMAGES, runner: writingRunner(calls) });
    expect(calls[0]).toContain("JAVA_TOOL_OPTIONS=-Xmx9g");
    expect(calls[0]).toContain(`${scratch}:/work`);
    expect(existsSync(scratch)).toBe(true);
  });

  it("scales the extract heap to half the PBF size", () => {
    const pbf = join(dataDir, "osm", "big.osm.pbf");
    writeFileSync(pbf, "");
    // Sparse, so the test doesn't write 9 GiB.
    truncateSync(pbf, 9 * 1024 ** 3);
    expect(defaultPlanetilerJavaToolOptions(pbf)).toBe("-Xmx5g");
  });

  it("keeps the previous archive when Planetiler fails", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const outputDir = join(dataDir, TILE_MBTILES_DIR);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, TILE_MBTILES_FILENAME), "OLD");

    await expect(
      buildTileMbtiles({
        rootDir: tmp,
        images: IMAGES,
        runner: async (_command, args) => {
          if (args[0] === "run") throw new Error("planetiler exited 137");
        },
      }),
    ).rejects.toThrow(/exited 137/);
    expect(readFileSync(join(outputDir, TILE_MBTILES_FILENAME), "utf-8")).toBe("OLD");
    expect(existsSync(`${outputDir}.next`)).toBe(false);
  });

  it("runs nothing and keeps the previous archive when the Planetiler image cannot be pulled", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const outputDir = join(dataDir, TILE_MBTILES_DIR);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, TILE_MBTILES_FILENAME), "OLD");
    const calls: string[][] = [];
    await expect(
      buildTileMbtiles({
        rootDir: tmp,
        images: IMAGES,
        runner: async (_command, args) => {
          calls.push(args);
          if (args[0] === "image")
            throw Object.assign(new Error("failed"), {
              stderr: args[1] === "pull" ? "pull access denied" : "No such image",
            });
        },
      }),
    ).rejects.toThrow(`The image ${IMAGE} could not be pulled: pull access denied`);
    expect(calls).toEqual([
      ["image", "inspect", IMAGE],
      ["image", "pull", IMAGE],
    ]);
    expect(readFileSync(join(outputDir, TILE_MBTILES_FILENAME), "utf-8")).toBe("OLD");
    expect(existsSync(`${outputDir}.next`)).toBe(false);
  });

  it("writes the schema and wipes stale street detail temp files before its run", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const workDir = join(dataDir, PLANETILER_WORK_DIR);
    mkdirSync(join(workDir, "tmp-street-detail"), { recursive: true });
    writeFileSync(join(workDir, "tmp-street-detail", "stale"), "x");
    const seen: Array<{ schema: string; stale: boolean }> = [];
    const calls: string[][] = [];
    const write = writingRunner(calls);
    await buildTileMbtiles({
      rootDir: tmp,
      images: IMAGES,
      runner: async (command, args, opts) => {
        if (args.includes("generate-custom"))
          seen.push({
            schema: readFileSync(join(workDir, "street-detail.yml"), "utf8"),
            stale: existsSync(join(workDir, "tmp-street-detail", "stale")),
          });
        await write(command, args, opts);
      },
    });
    expect(seen).toEqual([{ schema: STREET_DETAIL_SCHEMA, stale: false }]);
  });

  it.each(["hosted", " Hosted "])(
    "builds only street detail with %j and drops an earlier basemap file",
    async (mode) => {
      writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
      const outputDir = join(dataDir, TILE_MBTILES_DIR);
      mkdirSync(outputDir, { recursive: true });
      writeFileSync(join(outputDir, TILE_MBTILES_FILENAME), "OLD");
      process.env[TILESERVER_BASEMAP_ENV] = mode;
      const calls: string[][] = [];
      const result = await buildTileMbtiles({
        rootDir: tmp,
        images: IMAGES,
        runner: writingRunner(calls),
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toContain(RUST);
      expect(calls[0]).toContain("generate-custom");
      expect(readdirSync(outputDir)).toEqual([STREET_DETAIL_MBTILES_FILENAME]);
      expect(result.files).toEqual([join(outputDir, STREET_DETAIL_MBTILES_FILENAME)]);
    },
  );

  it.each([
    ["openfreemap", "auto", "region", RUST],
    ["hosted", "", "planet", IMAGE],
    ["hosted", "java", "region", IMAGE],
    ["build", " Rust ", "region", RUST],
    ["build", "rust", "planet", RUST],
  ])("selects one image for %s / %s / %s", async (mode, engine, input, image) => {
    writeFileSync(join(dataDir, "osm", `${input}.osm.pbf`), "PBF");
    process.env.TILESERVER_BASEMAP = mode;
    process.env.PLANETILER_ENGINE = engine;
    process.env.PLANETILER_JAVA_TOOL_OPTIONS = "-Xmx8g";
    const calls: string[][] = [];
    const images: string[][] = [];
    const result = await buildTileMbtiles({
      rootDir: tmp,
      images: IMAGES,
      runner: writingRunner(calls, images),
    });
    expect(images).toEqual([["image", "inspect", image]]);
    expect(result.image).toBe(image);
    expect(calls).toHaveLength(mode === "build" ? 2 : 1);
    for (const call of calls) {
      expect(call).toContain(image);
      expect(call.filter((arg) => arg.startsWith("JAVA_TOOL_OPTIONS="))).toEqual(
        image === IMAGE ? ["JAVA_TOOL_OPTIONS=-Xmx8g"] : [],
      );
      expect(call.includes("--nodemap-type=array")).toBe(input === "planet");
      expect(call.includes("--transliterate=true")).toBe(!call.includes("generate-custom"));
    }
  });

  it("rejects an unknown engine before image acquisition or scratch cleanup", async () => {
    process.env.PLANETILER_ENGINE = "rusty";
    writeFileSync(join(dataDir, "osm", "region.osm.pbf"), "PBF");
    const calls: string[][] = [];
    await expect(
      buildTileMbtiles({
        rootDir: tmp,
        images: IMAGES,
        runner: writingRunner(calls, calls),
      }),
    ).rejects.toThrow(/PLANETILER_ENGINE/);
    expect(calls).toEqual([]);
    expect(existsSync(join(dataDir, PLANETILER_WORK_DIR))).toBe(false);
  });

  it("protects the existing regional archive when adding world detail", async () => {
    process.env[TILESERVER_BASEMAP_ENV] = "openfreemap";
    mkdirSync(join(dataDir, TILE_MBTILES_DIR), { recursive: true });
    writeFileSync(join(dataDir, TILE_MBTILES_DIR, TILE_MBTILES_FILENAME), "OLD");
    await expect(
      buildTileMbtiles({ rootDir: tmp, images: IMAGES, region: "de", runner: writingRunner([]) }),
    ).rejects.toThrow(/regional basemap/);
  });
  it("refuses an unknown basemap mode before starting any container", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    process.env[TILESERVER_BASEMAP_ENV] = "maybe";
    const calls: string[][] = [];
    await expect(
      buildTileMbtiles({ rootDir: tmp, images: IMAGES, runner: writingRunner(calls) }),
    ).rejects.toThrow(/TILESERVER_BASEMAP.*"build".*"hosted"/);
    expect(calls).toEqual([]);
  });

  it("reads the basemap mode from the environment", () => {
    expect(tileserverBasemapMode({})).toBe("build");
    expect(tileserverBasemapMode({ [TILESERVER_BASEMAP_ENV]: "" })).toBe("build");
    expect(tileserverBasemapMode({ [TILESERVER_BASEMAP_ENV]: "BUILD" })).toBe("build");
    expect(tileserverBasemapMode({ [TILESERVER_BASEMAP_ENV]: " hosted\n" })).toBe("hosted");
    expect(() => tileserverBasemapMode({ [TILESERVER_BASEMAP_ENV]: "self" })).toThrow();
  });

  it("keeps the previous archives when the street detail run fails", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    const outputDir = join(dataDir, TILE_MBTILES_DIR);
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, TILE_MBTILES_FILENAME), "OLD");
    const calls: string[][] = [];
    const write = writingRunner(calls);
    await expect(
      buildTileMbtiles({
        rootDir: tmp,
        images: IMAGES,
        runner: async (command, args, opts) => {
          if (args.includes("generate-custom")) throw new Error("street detail exited 1");
          await write(command, args, opts);
        },
      }),
    ).rejects.toThrow(/exited 1/);
    expect(readdirSync(outputDir)).toEqual([TILE_MBTILES_FILENAME]);
    expect(readFileSync(join(outputDir, TILE_MBTILES_FILENAME), "utf-8")).toBe("OLD");
    expect(existsSync(`${outputDir}.next`)).toBe(false);
  });

  it("requires region disambiguation when multiple PBF files exist", async () => {
    writeFileSync(join(dataDir, "osm", "europe-germany.osm.pbf"), "PBF");
    writeFileSync(join(dataDir, "osm", "planet.osm.pbf"), "PBF");

    await expect(
      buildTileMbtiles({ rootDir: tmp, images: IMAGES, runner: async () => {} }),
    ).rejects.toThrow(/Multiple OSM PBF files/);
  });
});
