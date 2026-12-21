import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildOtpGraph,
  type CommandRunner,
  DEFAULT_OTP_BUILD_JAVA_TOOL_OPTIONS,
  OTP_BUILD_JAVA_TOOL_OPTIONS_ENV,
  OTP_GRAPH_DIR,
  OTP_GRAPH_FILENAME,
} from "../src/lib/otp-graph";
import { applyServiceFile } from "./applied-service-files";

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, linkSync: vi.fn(fs.linkSync) };
});

let tmp: string;
let buildConfig: string;

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), "openmapx-otp-graph-"));
  writeFileSync(join(tmp, "pnpm-workspace.yaml"), "packages: []\n");
  mkdirSync(join(tmp, "services", "otp", "config"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker", "data", "osm"), { recursive: true });
  mkdirSync(join(tmp, "infra", "docker", "data", "gtfs"), { recursive: true });
  writeFileSync(join(tmp, "services", "otp", "config", "build-config.json"), "{}");
  buildConfig = await applyServiceFile(tmp, "otp", "config/build-config.json");
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("buildOtpGraph", () => {
  it("stages OSM and GTFS inputs, then runs OTP build/save in Docker", async () => {
    const pbf = join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf");
    const gtfs = join(tmp, "infra", "docker", "data", "gtfs", "feed.zip");
    writeFileSync(pbf, "PBF");
    writeFileSync(gtfs, "GTFS");

    const calls: Array<{ command: string; args: string[]; cwd?: string }> = [];
    const graphDir = join(tmp, "infra", "docker", "data", OTP_GRAPH_DIR);
    const runner: CommandRunner = async (command, args, opts) => {
      calls.push({ command, args, cwd: opts.cwd });
      if (args[0] === "run") writeFileSync(join(`${graphDir}.next`, OTP_GRAPH_FILENAME), "GRAPH");
    };

    const result = await buildOtpGraph({
      rootDir: tmp,
      region: "europe/germany",
      image: "opentripplanner/opentripplanner:2.10.0",
      runner,
    });

    expect(readFileSync(join(graphDir, "europe-germany.osm.pbf"), "utf-8")).toBe("PBF");
    expect(readFileSync(join(graphDir, "feed.gtfs.zip"), "utf-8")).toBe("GTFS");
    expect(result.graphPath).toBe(join(graphDir, OTP_GRAPH_FILENAME));
    expect(result.gtfsFeeds).toEqual([join(graphDir, "feed.gtfs.zip")]);
    expect(existsSync(result.graphPath)).toBe(true);
    // The image is inspected before the run, which never pulls.
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).toEqual(["image", "inspect", "opentripplanner/opentripplanner:2.10.0"]);
    expect(calls[1]?.cwd).toBe(join(tmp, "infra", "docker"));
    expect(calls[1]?.args).toEqual([
      "run",
      "--pull=never",
      "--rm",
      "--name",
      "openmapx-build-otp",
      "-e",
      `JAVA_TOOL_OPTIONS=${DEFAULT_OTP_BUILD_JAVA_TOOL_OPTIONS}`,
      "-v",
      `${graphDir}.next:/var/opentripplanner`,
      "-v",
      // The copy the applied generation mounts, not the checkout's.
      `${buildConfig}:/var/opentripplanner/build-config.json:ro`,
      "opentripplanner/opentripplanner:2.10.0",
      "--build",
      "--save",
    ]);
  });

  it("stages each feed separately without writing through a colliding hardlink", async () => {
    const data = join(tmp, "infra", "docker", "data");
    writeFileSync(join(data, "osm", "europe-germany.osm.pbf"), "PBF");
    const feeds = ["feed.zip", "feed.gtfs.zip", "feed.1.gtfs.zip"];
    for (const name of feeds) writeFileSync(join(data, "gtfs", name), name);

    const result = await buildOtpGraph({
      rootDir: tmp,
      image: "opentripplanner/opentripplanner:2.10.0",
      runner: async (_command, args) => {
        if (args[0] === "run")
          writeFileSync(join(data, `${OTP_GRAPH_DIR}.next`, OTP_GRAPH_FILENAME), "GRAPH");
      },
    });

    for (const name of feeds) expect(readFileSync(join(data, "gtfs", name), "utf8")).toBe(name);
    expect(result.gtfsFeeds.map((path) => readFileSync(path, "utf8")).sort()).toEqual(feeds.sort());
    expect(result.gtfsFeeds.every((path) => path.endsWith(".gtfs.zip"))).toBe(true);
  });

  it("cannot copy over an unexpected hardlink even after staging names are chosen", async () => {
    const data = join(tmp, "infra", "docker", "data");
    const original = join(data, "other");
    writeFileSync(original, "untouched");
    writeFileSync(join(data, "osm", "europe-germany.osm.pbf"), "PBF");
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(linkSync).mockImplementationOnce((source, target) => {
      fs.linkSync(original, target);
      fs.linkSync(source, target);
    });

    await expect(
      buildOtpGraph({
        rootDir: tmp,
        image: "opentripplanner/opentripplanner:2.10.0",
        runner: async () => {},
      }),
    ).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(original, "utf8")).toBe("untouched");
  });

  it("takes the build heap from OTP_BUILD_JAVA_TOOL_OPTIONS", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf"), "PBF");
    const graphDir = join(tmp, "infra", "docker", "data", OTP_GRAPH_DIR);
    process.env[OTP_BUILD_JAVA_TOOL_OPTIONS_ENV] = "-Xmx10g";
    try {
      const calls: string[][] = [];
      const result = await buildOtpGraph({
        rootDir: tmp,
        image: "opentripplanner/opentripplanner:2.10.0",
        runner: async (_command, args) => {
          calls.push(args);
          if (args[0] === "run")
            writeFileSync(join(`${graphDir}.next`, OTP_GRAPH_FILENAME), "GRAPH");
        },
      });
      expect(result.javaToolOptions).toBe("-Xmx10g");
      expect(calls[1]).toContain("JAVA_TOOL_OPTIONS=-Xmx10g");
    } finally {
      delete process.env[OTP_BUILD_JAVA_TOOL_OPTIONS_ENV];
    }
  });

  it("keeps the previous graph when the build fails", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "europe-germany.osm.pbf"), "PBF");
    const graphDir = join(tmp, "infra", "docker", "data", OTP_GRAPH_DIR);
    mkdirSync(graphDir, { recursive: true });
    writeFileSync(join(graphDir, OTP_GRAPH_FILENAME), "OLD");

    await expect(
      buildOtpGraph({
        rootDir: tmp,
        image: "opentripplanner/opentripplanner:2.10.0",
        runner: async () => {},
      }),
    ).rejects.toThrow(/did not create graph.obj/);
    expect(readFileSync(join(graphDir, OTP_GRAPH_FILENAME), "utf-8")).toBe("OLD");
    expect(existsSync(`${graphDir}.next`)).toBe(false);
  });

  it("rejects planet-scale PBFs", async () => {
    writeFileSync(join(tmp, "infra", "docker", "data", "osm", "planet.osm.pbf"), "PBF");

    await expect(
      buildOtpGraph({
        rootDir: tmp,
        region: "planet",
        image: "opentripplanner/opentripplanner:2.10.0",
        runner: async () => {},
      }),
    ).rejects.toThrow(/planet-scale/);
  });
});
