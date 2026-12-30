import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const opsCalls: unknown[] = [];
vi.mock("../jobs/traffic/maintenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../jobs/traffic/maintenance.js")>()),
  requestTrafficMaintenance: vi.fn(async (operation: unknown) => {
    opsCalls.push(operation);
    return { changed: true };
  }),
}));

import {
  decodeGraphId,
  filterWaysToEdges,
  loadWaysToEdges,
  loadWaysToEdgesWithShortcuts,
  refreshWaysToEdges,
  type WayEdge,
} from "../jobs/traffic/ways-to-edges.js";
import { MOTORWAY, motorwayFixture, writeGraphTile } from "./graph-tile-fixture.js";

describe("decodeGraphId", () => {
  it("decodes a hand-packed GraphId (level=2, tile=818660, index=5)", () => {
    const raw = 2n | (818660n << 3n) | (5n << 25n);
    expect(decodeGraphId(raw)).toEqual({ level: 2, tile: 818660, index: 5 });
  });

  it("decodes an all-zero GraphId", () => {
    expect(decodeGraphId(0n)).toEqual({ level: 0, tile: 0, index: 0 });
  });

  it("decodes the maximum value in each field (7 / 2^22-1 / 2^21-1)", () => {
    const raw = 7n | (0x3fffffn << 3n) | (0x1fffffn << 25n);
    expect(decodeGraphId(raw)).toEqual({ level: 7, tile: 4194303, index: 2097151 });
  });

  it("matches the sample way_edges.txt GraphIds from the plan doc", () => {
    expect(decodeGraphId(73160266n)).toEqual({ level: 2, tile: 756425, index: 2 });
    expect(decodeGraphId(110268746n)).toEqual({ level: 2, tile: 1200681, index: 3 });
  });
});

describe("refreshWaysToEdges / loadWaysToEdges", () => {
  let dataDir: string;
  let outputPath: string;
  const writeEdges = async (path: string, lines: string[]) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, lines.join("\n") + "\n");
  };
  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "ways-to-edges-"));
    outputPath = join(dataDir, "traffic", "ways_to_edges.json");
    vi.stubEnv("DATA_DIR", dataDir);
    vi.stubEnv("TRAFFIC_TAR_PATH", "");
    for (const graph of [join(dataDir, "valhalla", "osm-pbf"), join(dataDir, "alternate")]) {
      await mkdir(graph, { recursive: true });
      await writeFile(
        join(graph, "traffic-generations.json"),
        JSON.stringify({
          schemaVersion: 1,
          graphGeneration: "g1",
          extractGeneration: "g1",
          waysToEdgesGeneration: "g1",
        }),
      );
    }
    opsCalls.length = 0;
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dataDir, { recursive: true, force: true });
  });
  it("runs the typed watchdog request and streams only covered forward/back edges into the map", async () => {
    await writeEdges(join(dataDir, "valhalla", "osm-pbf", "valhalla_tiles", "way_edges.txt"), [
      "123,1,73160266,0,110268746",
      "999,1,555",
    ]);
    const result = await refreshWaysToEdges(new Set([123]));
    expect(opsCalls).toEqual([{ plan: "refreshWaysToEdges" }]);
    expect(result).toEqual({ wayCount: 1, edgeCount: 2, shortcutCount: 0 });
    const written = JSON.parse(await readFile(outputPath, "utf8"));
    expect(written.graphGeneration).toBe("g1");
    expect(written.ways).toEqual({
      "123": [
        { forward: true, level: 2, tile: 756425, index: 2 },
        { forward: false, level: 2, tile: 1200681, index: 3 },
      ],
    });
    const loaded = await loadWaysToEdges({ path: outputPath });
    const expected: Map<number, WayEdge[]> = new Map([
      [
        123,
        [
          { forward: true, level: 2, tile: 756425, index: 2 },
          { forward: false, level: 2, tile: 1200681, index: 3 },
        ],
      ],
    ]);
    expect(loaded).toEqual(expected);
  });
  it("remembers roads missing from this generation without assigning a graph edge", async () => {
    await writeEdges(join(dataDir, "valhalla", "osm-pbf", "valhalla_tiles", "way_edges.txt"), [
      "123,1,73160266",
    ]);
    await refreshWaysToEdges(new Set([123, 456]));
    const loaded = await loadWaysToEdgesWithShortcuts();
    expect(loaded.absentWayIds).toEqual(new Set([456]));
    expect(loaded.waysToEdges.has(456)).toBe(false);
  });

  it("reads the real default tile directory and the tile directory beside an overridden traffic.tar", async () => {
    await writeEdges(join(dataDir, "valhalla", "osm-pbf", "valhalla_tiles", "way_edges.txt"), [
      "1,1,73160266",
    ]);
    await refreshWaysToEdges(new Set([1]));
    expect(Object.keys(JSON.parse(await readFile(outputPath, "utf8")).ways)).toEqual(["1"]);
    vi.stubEnv("TRAFFIC_TAR_PATH", join(dataDir, "alternate", "traffic.tar"));
    await writeEdges(join(dataDir, "alternate", "valhalla_tiles", "way_edges.txt"), [
      "2,0,110268746",
    ]);
    await refreshWaysToEdges(new Set([2]));
    expect(Object.keys(JSON.parse(await readFile(outputPath, "utf8")).ways)).toEqual(["2"]);
  });
  it("propagates a failed watchdog request instead of reading or writing a map", async () => {
    const { requestTrafficMaintenance } = await import("../jobs/traffic/maintenance.js");
    vi.mocked(requestTrafficMaintenance).mockRejectedValueOnce(
      new Error("Way map refresh did not succeed (runtime)"),
    );
    await expect(refreshWaysToEdges(new Set([123]))).rejects.toThrow(/did not succeed/);
    await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("writes an empty map when coveredWayIds matches nothing", async () => {
    await writeEdges(join(dataDir, "valhalla", "osm-pbf", "valhalla_tiles", "way_edges.txt"), [
      "999,1,555",
    ]);
    expect(await refreshWaysToEdges(new Set([1]))).toEqual({
      wayCount: 0,
      edgeCount: 0,
      shortcutCount: 0,
    });
    expect(JSON.parse(await readFile(outputPath, "utf8")).ways).toEqual({});
  });

  describe("shortcut index", () => {
    const tileDir = () => join(dataDir, "valhalla", "osm-pbf", "valhalla_tiles");
    const shortcutIndexPath = () => join(dataDir, "traffic", "shortcut_edges.json");
    const graphId = (edge: { level: number; tile: number; index: number }) =>
      BigInt(edge.level) | (BigInt(edge.tile) << 3n) | (BigInt(edge.index) << 25n);
    // Way 500 is the last edge under the motorway fixture's shortcut.
    const coveredPart = MOTORWAY.parts[3] as (typeof MOTORWAY.parts)[number];
    /** The record the watchdog leaves beside `traffic.tar`. */
    const writeGeneration = (generation: string) =>
      writeFile(
        join(dataDir, "valhalla", "osm-pbf", "traffic-generations.json"),
        JSON.stringify({
          schemaVersion: 1,
          graphGeneration: generation,
          extractGeneration: generation,
          waysToEdgesGeneration: generation,
        }),
      );
    const writeGraph = async () => {
      for (const tile of motorwayFixture()) writeGraphTile(tileDir(), tile);
      await writeEdges(join(tileDir(), "way_edges.txt"), [`500,1,${graphId(coveredPart)}`]);
      await writeGeneration("g1");
    };

    it.each([".traffic-way-edges.previous", "traffic-generations.unverified.json"])(
      "never refilters a raw way file while %s exists",
      async (marker) => {
        await writeGraph();
        await filterWaysToEdges(new Set([500]));
        expect(opsCalls).toEqual([]);
        const before = await readFile(outputPath, "utf8");
        await writeFile(join(dataDir, "valhalla", "osm-pbf", marker), "pending");
        await expect(filterWaysToEdges(new Set([501]))).rejects.toThrow(/unverified/);
        expect(await readFile(outputPath, "utf8")).toEqual(before);
        expect((await loadWaysToEdgesWithShortcuts()).shortcuts).toHaveLength(1);
      },
    );

    it("refuses the old filtered map for live traffic and baking after a graph rebuild", async () => {
      await writeGraph();
      await refreshWaysToEdges(new Set([500]));
      expect((await loadWaysToEdgesWithShortcuts()).shortcuts).toHaveLength(1);
      // Rebuilt tiles can keep every covered edge's id and still move a shortcut.
      await writeGeneration("g2");
      await expect(loadWaysToEdgesWithShortcuts()).rejects.toThrow("different graph");
      await expect(loadWaysToEdges()).rejects.toThrow("different graph");
      await refreshWaysToEdges(new Set([500]));
      expect((await loadWaysToEdgesWithShortcuts()).waysToEdges.size).toBe(1);
    });

    it("removes the previous index when a refresh of the very same map cannot rebuild it", async () => {
      await writeGraph();
      await refreshWaysToEdges(new Set([500]));
      const result = await refreshWaysToEdges(new Set([500]), {
        buildShortcutIndex: async () => {
          throw new Error("Graph tile is truncated");
        },
      });
      expect(result.shortcutCount).toBeNull();
      await expect(readFile(shortcutIndexPath())).rejects.toMatchObject({ code: "ENOENT" });
      expect((await loadWaysToEdgesWithShortcuts()).shortcuts).toBeNull();
    });

    it("writes no index when the graph changes while its tiles are read, or its generation is unknown", async () => {
      await writeGraph();
      const generations = ["g1", "g2"];
      await expect(
        refreshWaysToEdges(new Set([500]), {
          readGraphGeneration: async () => generations.shift() as string,
        }),
      ).rejects.toThrow("graph changed");
      await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(shortcutIndexPath())).rejects.toMatchObject({ code: "ENOENT" });

      await writeFile(join(dataDir, "valhalla", "osm-pbf", ".traffic-maintenance.json"), "{}");
      await expect(refreshWaysToEdges(new Set([500]))).rejects.toThrow("maintenance");
      await expect(readFile(outputPath)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(readFile(shortcutIndexPath())).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("recovers the shortcuts above the covered edges from the graph tiles beside way_edges.txt", async () => {
      await writeGraph();
      expect(await refreshWaysToEdges(new Set([500]))).toEqual({
        wayCount: 1,
        edgeCount: 1,
        shortcutCount: 1,
      });
      const loaded = await loadWaysToEdgesWithShortcuts();
      expect(loaded.waysToEdges.get(500)).toEqual([
        { forward: true, level: 0, tile: coveredPart.tile, index: coveredPart.index },
      ]);
      expect(loaded.shortcuts).toEqual([{ ...MOTORWAY.shortcut, parts: MOTORWAY.parts }]);
    });

    it("refuses a legacy map with no graph generation", async () => {
      await writeGraph();
      await refreshWaysToEdges(new Set([500]));
      // A map from before shortcut records existed, or from any other source.
      await writeFile(outputPath, JSON.stringify({ "501": [] }));
      await expect(loadWaysToEdgesWithShortcuts()).rejects.toThrow("different graph");
    });

    it("still writes the map when the graph tiles cannot be read, and leaves no matching index", async () => {
      await writeGraph();
      await refreshWaysToEdges(new Set([500]));
      await writeEdges(join(tileDir(), "way_edges.txt"), [
        `500,1,${graphId(coveredPart)}`,
        `501,1,${graphId(MOTORWAY.parts[0] as (typeof MOTORWAY.parts)[number])}`,
      ]);
      const warn = vi.fn();
      const result = await refreshWaysToEdges(new Set([500, 501]), {
        buildShortcutIndex: async () => {
          throw new Error("Graph tile is truncated");
        },
        logger: { info: () => undefined, warn },
      });
      expect(result).toEqual({ wayCount: 2, edgeCount: 2, shortcutCount: null });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining("shortcut index failed"),
        expect.objectContaining({ err: "Graph tile is truncated" }),
      );
      const loaded = await loadWaysToEdgesWithShortcuts();
      expect(loaded.waysToEdges.size).toBe(2);
      // The index on disk still describes the previous map.
      expect(loaded.shortcuts).toBeNull();
    });

    it("loads the map when the index file is unreadable", async () => {
      await writeGraph();
      await refreshWaysToEdges(new Set([500]));
      await writeFile(shortcutIndexPath(), "{");
      const loaded = await loadWaysToEdgesWithShortcuts();
      expect(loaded.waysToEdges.size).toBe(1);
      expect(loaded.shortcuts).toBeNull();
    });
  });
});
