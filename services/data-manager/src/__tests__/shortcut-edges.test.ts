import { mkdtempSync, rmSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  GraphTile,
  listGraphTiles,
  openGraphTiles,
  tileSuffix,
} from "../jobs/traffic/graph-tiles.js";
import {
  buildShortcutIndex,
  loadShortcutIndex,
  recoverShortcut,
  type ShortcutEdges,
  saveShortcutIndex,
  shortcutLiveValue,
} from "../jobs/traffic/shortcut-edges.js";
import { MOTORWAY, motorwayFixture, writeGraphTile } from "./graph-tile-fixture.js";

let tileDir: string;
beforeEach(() => {
  tileDir = mkdtempSync(join(tmpdir(), "openmapx-graph-tiles-"));
});
afterEach(() => {
  rmSync(tileDir, { recursive: true, force: true });
});

const writeMotorway = (overrides?: Parameters<typeof motorwayFixture>[0]) =>
  motorwayFixture(overrides).map((tile) => writeGraphTile(tileDir, tile));

describe("GraphTile", () => {
  it("reads nodes and directed edges past the header and the node transitions", () => {
    const [path] = writeMotorway();
    const tile = GraphTile.read(path as string);
    expect({ level: tile.level, tile: tile.tile }).toEqual({ level: 0, tile: MOTORWAY.tiles.T });
    expect({ nodes: tile.nodeCount, edges: tile.edgeCount }).toEqual({ nodes: 4, edges: 8 });
    expect(tile.nodeEdges(1)).toEqual({ first: 2, count: 3 });
    expect([0, 1, 2, 4, 5, 6, 7].map((edge) => tile.beginNodeOf(edge))).toEqual([
      0, 0, 1, 1, 2, 2, 3,
    ]);
    expect(tile.isShortcut(0)).toBe(true);
    expect(tile.isShortcut(1)).toBe(false);
    expect(tile.edge(0)).toMatchObject({
      endNode: { level: 0, tile: MOTORWAY.tiles.U, index: 1 },
      length: 10_000,
      speed: 100,
      shortcutMask: 1,
      supersededMask: 0,
      isShortcut: true,
    });
    expect(tile.edge(3)).toMatchObject({
      endNode: { level: 0, tile: MOTORWAY.tiles.T, index: 3 },
      length: 500,
      speed: 50,
      classification: 3,
      forwardAccess: 0x7ff,
      reverseAccess: 0,
      sign: false,
      isShortcut: false,
    });
  });

  it("reads each compared attribute from its own bits", () => {
    const base = { endNode: { level: 2, tile: 4_194_303, index: 2_097_151 }, length: 16_777_215 };
    const variants = [
      {},
      { use: 43 },
      { classification: 7 },
      { surface: 5 },
      { sign: true },
      { roundabout: true },
      { link: true },
      { toll: true },
      { destOnly: true },
      { destOnlyHgv: true },
      { forwardAccess: 0xfff },
      { reverseAccess: 0xfff },
      { speed: 255 },
      { shortcutMask: 0x7f },
      { supersededMask: 0x7f },
      { isShortcut: true },
    ];
    const path = writeGraphTile(tileDir, {
      level: 2,
      tile: 7,
      nodes: [variants.map((variant) => ({ ...base, ...variant }))],
    });
    const tile = GraphTile.read(path);
    const plain = {
      endNode: base.endNode,
      length: base.length,
      speed: 50,
      forwardAccess: 1,
      reverseAccess: 0,
      use: 0,
      classification: 0,
      surface: 0,
      sign: false,
      roundabout: false,
      link: false,
      toll: false,
      destOnly: false,
      destOnlyHgv: false,
      shortcutMask: 0,
      supersededMask: 0,
      isShortcut: false,
    };
    variants.forEach((variant, index) => {
      expect(tile.edge(index)).toEqual({ ...plain, ...variant });
    });
  });

  it("refuses a tile cut short of its own edge count and one of another format", () => {
    const [path] = writeMotorway();
    truncateSync(path as string, 600);
    expect(() => GraphTile.read(path as string)).toThrow(/truncated/);
    const other = writeGraphTile(tileDir, { level: 1, tile: 5, nodes: [], version: "4.0.0" });
    expect(() => GraphTile.read(other)).toThrow(/unsupported version/);
  });

  it("finds tiles by Valhalla's file layout and answers undefined for an absent one", () => {
    writeMotorway();
    writeGraphTile(tileDir, { level: 2, tile: 820_133, nodes: [] });
    expect(tileSuffix(2, 820_133)).toBe("2/000/820/133");
    expect(listGraphTiles(tileDir, 0)).toEqual([MOTORWAY.tiles.T, MOTORWAY.tiles.U]);
    expect(listGraphTiles(tileDir, 1)).toEqual([]);
    expect(listGraphTiles(tileDir, 2)).toEqual([820_133]);
    const tiles = openGraphTiles(tileDir);
    expect(tiles.tile(0, MOTORWAY.tiles.T)?.edgeCount).toBe(8);
    expect(tiles.tile(0, 1)).toBeUndefined();
  });
});

describe("recoverShortcut", () => {
  it("walks the superseded chain across a tile boundary, past a side road", () => {
    writeMotorway();
    expect(recoverShortcut(openGraphTiles(tileDir), MOTORWAY.shortcut)).toEqual(MOTORWAY.parts);
  });

  it("holds only one tile in memory when the cache is that small", () => {
    writeMotorway();
    expect(recoverShortcut(openGraphTiles(tileDir, 1), MOTORWAY.shortcut)).toEqual(MOTORWAY.parts);
  });

  it("answers null for a regular edge", () => {
    writeMotorway();
    expect(recoverShortcut(openGraphTiles(tileDir), { ...MOTORWAY.shortcut, index: 1 })).toBeNull();
  });

  it("answers null when the chain is longer or shorter than the shortcut", () => {
    writeMotorway({ shortcutLength: 9_000 });
    expect(recoverShortcut(openGraphTiles(tileDir), MOTORWAY.shortcut)).toBeNull();
    writeMotorway({ shortcutLength: 10_010 });
    expect(recoverShortcut(openGraphTiles(tileDir), MOTORWAY.shortcut)).toBeNull();
    // Whole-metre rounding of each edge is tolerated.
    writeMotorway({ shortcutLength: 10_002 });
    expect(recoverShortcut(openGraphTiles(tileDir), MOTORWAY.shortcut)).toEqual(MOTORWAY.parts);
  });

  it("answers null when the chain leaves the tiles on disk", () => {
    const [first] = motorwayFixture();
    writeGraphTile(tileDir, first as NonNullable<typeof first>);
    expect(recoverShortcut(openGraphTiles(tileDir), MOTORWAY.shortcut)).toBeNull();
  });
});

describe("buildShortcutIndex", () => {
  const edgeAt = (tile: number, index: number) => ({ level: 0, tile, index });

  it("keeps the shortcuts above a covered edge and counts the rest", async () => {
    writeMotorway();
    const covered = await buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.U, 1)]);
    expect(covered).toEqual({
      shortcuts: [{ ...MOTORWAY.shortcut, parts: MOTORWAY.parts }],
      stats: { shortcuts: 1, unrecovered: 0, kept: 1 },
    });
    // The reverse carriageway is under no shortcut.
    const uncovered = await buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.U, 2)]);
    expect(uncovered).toEqual({ shortcuts: [], stats: { shortcuts: 1, unrecovered: 0, kept: 0 } });
  });

  it("keeps a shortcut it cannot recover with every edge it might replace", async () => {
    // 5 km of shortcut over a 10 km chain: the walk overshoots and gives up.
    writeMotorway({ shortcutLength: 5_000 });
    const index = await buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.T, 4)]);
    expect(index.stats).toEqual({ shortcuts: 1, unrecovered: 1, kept: 1 });
    // The same road for no more than 5 km from the shortcut's node: the first
    // two edges, neither the side road nor the edge that would overshoot.
    expect(index.shortcuts).toEqual([
      { ...MOTORWAY.shortcut, parts: MOTORWAY.parts.slice(0, 2), unrecovered: true },
    ]);
    // An edge beyond its reach cannot lie under it.
    expect((await buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.U, 1)])).shortcuts).toEqual(
      [],
    );
  });

  it("refuses to bound an unrecovered shortcut whose road leaves the tiles on disk", async () => {
    // The chain runs on into a tile that is missing; an edge beyond the gap
    // must not pass for one under no shortcut.
    const [first] = motorwayFixture();
    writeGraphTile(tileDir, first as NonNullable<typeof first>);
    await expect(buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.T, 1)])).rejects.toThrow(
      /under an unrecovered shortcut is missing/,
    );
  });

  it("refuses tiles that are not the graph the covered edges were listed from", async () => {
    writeMotorway();
    // An edge index the tile does not have.
    await expect(buildShortcutIndex(tileDir, [edgeAt(MOTORWAY.tiles.T, 8)])).rejects.toThrow(
      /not the one the way→edge map was listed from/,
    );
    // A tile that is not on disk at all, as while the graph is being rebuilt.
    await expect(buildShortcutIndex(tileDir, [edgeAt(7, 0)])).rejects.toThrow(/are missing/);
    // Local roads have no shortcuts, so their tiles are never asked for.
    expect(
      (await buildShortcutIndex(tileDir, [{ level: 2, tile: 9, index: 0 }])).shortcuts,
    ).toEqual([]);
  });
});

describe("shortcut index file", () => {
  const index = {
    shortcuts: [{ ...MOTORWAY.shortcut, parts: MOTORWAY.parts }],
    stats: { shortcuts: 1, unrecovered: 0, kept: 1 },
  };

  const built = { waysToEdgesDigest: "a", graphGeneration: "g1" };

  it("round-trips for the way map and graph it was built from and is no index for another", async () => {
    const path = join(tileDir, "traffic", "shortcut_edges.json");
    expect(await loadShortcutIndex(path, built)).toBeNull();
    await saveShortcutIndex(path, index, built);
    expect(await loadShortcutIndex(path, built)).toEqual(index.shortcuts);
    expect(await loadShortcutIndex(path, { ...built, waysToEdgesDigest: "b" })).toBeNull();
    // The same covered edges in a rebuilt graph: its shortcuts may differ.
    expect(await loadShortcutIndex(path, { ...built, graphGeneration: "g2" })).toBeNull();
  });

  it("keeps an unrecovered entry marked", async () => {
    const path = join(tileDir, "shortcut_edges.json");
    const shortcuts = [
      { ...MOTORWAY.shortcut, parts: MOTORWAY.parts.slice(0, 2), unrecovered: true as const },
      { ...MOTORWAY.shortcut, index: 3, parts: MOTORWAY.parts },
    ];
    await saveShortcutIndex(path, { shortcuts, stats: index.stats }, built);
    expect(await loadShortcutIndex(path, built)).toEqual(shortcuts);
  });
});

describe("shortcutLiveValue", () => {
  const shortcut: ShortcutEdges = { ...MOTORWAY.shortcut, parts: MOTORWAY.parts };
  const keyed =
    (states: Record<number, { closed: true } | { closed: false; kph: number | null }>) =>
    (part: { tile: number; index: number }) =>
      part.tile === MOTORWAY.tiles.T ? states[part.index] : undefined;

  it("is nothing while no part carries a live value", () => {
    expect(shortcutLiveValue(shortcut, () => undefined)).toBeNull();
    expect(shortcutLiveValue(shortcut, keyed({ 1: { closed: false, kph: null } }))).toBeNull();
    // Below the 2 km/h a record can hold, a speed is no measurement.
    expect(shortcutLiveValue(shortcut, keyed({ 1: { closed: false, kph: 1 } }))).toBeNull();
  });

  it("is closed as soon as one part is closed", () => {
    expect(
      shortcutLiveValue(shortcut, keyed({ 1: { closed: false, kph: 80 }, 6: { closed: true } })),
    ).toEqual({ closed: true });
  });

  it("preserves the travel time of a crawl on one part", () => {
    // 1 km at 10 km/h, then 2 km at 120, 3 km at 80 and 4 km at 130 from the graph.
    const hours = 1 / 10 + 2 / 120 + 3 / 80 + 4 / 130;
    const value = shortcutLiveValue(shortcut, keyed({ 1: { closed: false, kph: 10 } }));
    expect(value?.closed).toBe(false);
    // The mean of the four speeds would be 85 km/h and hide the crawl.
    expect((value as { kph: number }).kph).toBeCloseTo(10 / hours, 9);
    expect((value as { kph: number }).kph).toBeCloseTo(54.07, 2);
  });

  it("is nothing when the speed is below what a record can hold or rests on no measured length", () => {
    const crawl: ShortcutEdges = {
      ...MOTORWAY.shortcut,
      parts: [
        { level: 0, tile: MOTORWAY.tiles.T, index: 1, length: 1000, speed: 1 },
        { level: 0, tile: MOTORWAY.tiles.T, index: 4, length: 1, speed: 100 },
      ],
    };
    expect(shortcutLiveValue(crawl, keyed({ 4: { closed: false, kph: 50 } }))).toBeNull();
    const point: ShortcutEdges = {
      ...MOTORWAY.shortcut,
      parts: [
        { level: 0, tile: MOTORWAY.tiles.T, index: 1, length: 0, speed: 100 },
        { level: 0, tile: MOTORWAY.tiles.T, index: 4, length: 2000, speed: 120 },
      ],
    };
    expect(shortcutLiveValue(point, keyed({ 1: { closed: false, kph: 10 } }))).toBeNull();
    // A closed part of no length still closes the shortcut.
    expect(shortcutLiveValue(point, keyed({ 1: { closed: true } }))).toEqual({ closed: true });
  });

  it("counts a measured part at the speed its record holds, not the finer one it was given", () => {
    // 3 km/h is written as 2 km/h, and Valhalla drives the edge at that.
    const value = shortcutLiveValue(shortcut, keyed({ 1: { closed: false, kph: 3.9 } }));
    expect((value as { kph: number }).kph).toBeCloseTo(
      10 / (1 / 2 + 2 / 120 + 3 / 80 + 4 / 130),
      9,
    );
    // Above the 252 km/h a record can hold, it is 252.
    const fast = shortcutLiveValue(
      { ...shortcut, parts: [MOTORWAY.parts[0] as (typeof MOTORWAY.parts)[number]] },
      keyed({ 1: { closed: false, kph: 300 } }),
    );
    expect(fast).toEqual({ closed: false, kph: 252 });
  });

  it("requires a fallback for the uncovered distance but still propagates closures", () => {
    const parts = [
      { level: 0, tile: 1, index: 1, length: 300, speed: 0 },
      { level: 0, tile: 1, index: 2, length: 200, speed: 100 },
    ];
    const partial = { closed: false as const, kph: 42, covered: 254 };
    expect(shortcutLiveValue({ ...shortcut, parts }, () => partial)).toBeNull();
    expect(
      shortcutLiveValue({ ...shortcut, parts }, (p) =>
        p.index === 1 ? partial : { closed: true },
      ),
    ).toEqual({ closed: true });
  });

  it("uses every measured part at its live speed", () => {
    const value = shortcutLiveValue(
      shortcut,
      keyed({
        1: { closed: false, kph: 50 },
        4: { closed: false, kph: 50 },
        6: { closed: false, kph: 50 },
      }),
    );
    expect((value as { kph: number }).kph).toBeCloseTo(10 / (6 / 50 + 4 / 130), 6);
  });
});
