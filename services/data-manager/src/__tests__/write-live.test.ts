import fs, {
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type EdgeOverride, edgeKey, spanKey } from "../jobs/traffic/conditions-to-edges.js";
import { createLiveTrafficWriter } from "../jobs/traffic/live-writer-client.js";
import type { ShortcutEdges } from "../jobs/traffic/shortcut-edges.js";
import { encodeClosedTrafficSpeed, encodeTrafficSpeed } from "../jobs/traffic/traffic-speed.js";
import type { WayEdge } from "../jobs/traffic/ways-to-edges.js";
import { expireLiveTraffic, writeLiveTraffic as writeDirect } from "../jobs/traffic/write-live.js";
import { trafficFixture } from "./live-writer-fixture.js";

/**
 * Hand-crafted USTAR tar fixture matching the CONFIRMED Valhalla
 * `traffic.tar` layout (validated against a real Valhalla 3.7.0 output on
 * staging, 2026-07-09):
 *   [index.bin: 512-byte USTAR header][index.bin data, padded to 512]
 *   [tile member: 512-byte USTAR header][32-byte TrafficTileHeader + N * 8
 *    zero TrafficSpeed records, padded to 512]
 * which places the tile member's DATA at byte offset 1536 (512 + 512 + 512).
 *
 * All offset math below is independent of `write-live.ts`'s own resolution
 * logic: it's recomputed directly from this fixture's layout so the tests
 * aren't circular.
 */

const USTAR_HEADER_SIZE = 512;
const TILE_DATA_OFFSET = 1536;
const TRAFFIC_TILE_HEADER_SIZE = 32;
const TRAFFIC_SPEED_RECORD_SIZE = 8;

function octalField(value: number, width: number): Buffer {
  const buf = Buffer.alloc(width, 0);
  const digits = value.toString(8).padStart(width - 1, "0");
  buf.write(digits, 0, "ascii");
  return buf;
}

/** Builds one 512-byte USTAR header with a correctly computed checksum. */
function buildUstarHeader(name: string, size: number): Buffer {
  const header = Buffer.alloc(USTAR_HEADER_SIZE, 0);
  header.write(name, 0, "ascii");
  octalField(0o644, 8).copy(header, 100); // mode
  octalField(0, 8).copy(header, 108); // uid
  octalField(0, 8).copy(header, 116); // gid
  octalField(size, 12).copy(header, 124); // size
  octalField(0, 12).copy(header, 136); // mtime
  header.fill(0x20, 148, 156); // chksum placeholder = 8 ASCII spaces
  header[156] = "0".charCodeAt(0); // typeflag: regular file
  header.write("ustar", 257, "ascii");
  header.write("00", 263, "ascii"); // ustar version

  let sum = 0;
  for (const byte of header.subarray(0, USTAR_HEADER_SIZE)) sum += byte;
  header.write(sum.toString(8).padStart(6, "0"), 148, "ascii");
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

function padTo512(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function buildTrafficTileHeader(baseGraphId: bigint, edgeCount: number): Buffer {
  const buf = Buffer.alloc(TRAFFIC_TILE_HEADER_SIZE, 0);
  buf.writeBigUInt64LE(baseGraphId, 0); // tile_id
  buf.writeBigUInt64LE(0n, 8); // last_update
  buf.writeUInt32LE(edgeCount, 16); // directed_edge_count
  buf.writeUInt32LE(3, 20); // traffic_tile_version
  buf.writeUInt32LE(0, 24);
  buf.writeUInt32LE(0, 28);
  return buf;
}

function buildFixtureTar(opts: { level: number; tile: number; edgeCount: number }): Buffer {
  const { level, tile, edgeCount } = opts;
  const baseGraphId = (BigInt(tile) << 3n) | BigInt(level);
  const tileMemberSize = TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * edgeCount;
  const tileName = `${level}/000/${String(tile).padStart(3, "0")}.gph`;

  const indexEntry = Buffer.alloc(16);
  indexEntry.writeBigUInt64LE(BigInt(TILE_DATA_OFFSET), 0); // offset
  indexEntry.writeUInt32LE(Number(baseGraphId), 8); // tile_id
  indexEntry.writeUInt32LE(tileMemberSize, 12); // size

  const indexHeader = buildUstarHeader("index.bin", indexEntry.length);
  const indexDataPadded = padTo512(indexEntry);

  const tileHeader = buildUstarHeader(tileName, tileMemberSize);
  const tileData = Buffer.concat([
    buildTrafficTileHeader(baseGraphId, edgeCount),
    Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE * edgeCount, 0),
  ]);
  const tileDataPadded = padTo512(tileData);

  // Two zero blocks mark end-of-archive, matching a real USTAR tar.
  return Buffer.concat([
    indexHeader,
    indexDataPadded,
    tileHeader,
    tileDataPadded,
    Buffer.alloc(1024, 0),
  ]);
}

/** Reads 8 raw bytes directly off disk at a byte offset computed independently of the writer. */
function readRecordBytes(tarPath: string, recordOffset: number): Buffer {
  const fd = openSync(tarPath, "r");
  try {
    const buf = Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE);
    readSync(fd, buf, 0, TRAFFIC_SPEED_RECORD_SIZE, recordOffset);
    return buf;
  } finally {
    closeSync(fd);
  }
}

/** Unpacks just `overall_encoded_speed` (bits 0-6) and `breakpoint1` (bits 28-35) for assertions. */
function decodeOverallAndBreakpoint1(buf: Buffer): { overall: number; breakpoint1: number } {
  const value = buf.readBigUInt64LE(0);
  const overall = Number(value & 0x7fn);
  const breakpoint1 = Number((value >> 28n) & 0xffn);
  return { overall, breakpoint1 };
}

const LEVEL = 2;
const TILE = 456;
const EDGE_COUNT = 6;
const FORWARD_INDEX = 2;
const BACKWARD_INDEX = 3;

/** Reads a 32-byte TrafficTileHeader off disk, independent of the writer's own offsets. */
function readTileHeader(tarPath: string, dataOffset: number) {
  const fd = openSync(tarPath, "r");
  try {
    const h = Buffer.alloc(TRAFFIC_TILE_HEADER_SIZE);
    readSync(fd, h, 0, TRAFFIC_TILE_HEADER_SIZE, dataOffset);
    return {
      tileId: h.readBigUInt64LE(0),
      lastUpdate: h.readBigUInt64LE(8),
      directedEdgeCount: h.readUInt32LE(16),
      version: h.readUInt32LE(20),
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * The invariants a real Valhalla checks when it loads a traffic tile. If any
 * drift, Valhalla silently DISCARDS the whole tile (bug #4's signature). Any
 * write path that corrupts the header fails here even though the unit under
 * test never runs Valhalla.
 */
function expectTileValhallaValid(
  tarPath: string,
  dataOffset: number,
  expected: { baseGraphId: bigint; edgeCount: number; version: number },
): void {
  const h = readTileHeader(tarPath, dataOffset);
  expect(h.tileId).toBe(expected.baseGraphId);
  expect(h.directedEdgeCount).toBe(expected.edgeCount);
  expect(h.version).toBe(expected.version);
}

function forwardRecordOffset(): number {
  return TILE_DATA_OFFSET + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * FORWARD_INDEX;
}
function backwardRecordOffset(): number {
  return TILE_DATA_OFFSET + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * BACKWARD_INDEX;
}

// Exercise the real writer through its production worker boundary. This also
// checks that maps, warnings and results survive the round trip.
const owner = createLiveTrafficWriter();
const writeLiveTraffic = owner.write;
afterAll(() => owner.close());

describe("writeLiveTraffic", () => {
  let dir: string;
  let tarPath: string;
  let statePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openmapx-traffic-live-"));
    tarPath = join(dir, "traffic.tar");
    statePath = join(dir, "live-state.json");
    writeFileSync(tarPath, buildFixtureTar({ level: LEVEL, tile: TILE, edgeCount: EDGE_COUNT }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("writes a partial link only to its proven edge and clears it when proof disappears", async () => {
    const waysToEdges = new Map([
      [700, [FORWARD_EDGE, BACKWARD_EDGE, { ...FORWARD_EDGE, index: 1 }]],
    ]);
    const header = "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape";
    const csv = `${header}\n700,f,30,,heavy,0.25,0.75,5.1225 52.12;5.1275 52.12`;
    const key = spanKey("speed", {
      wayId: 700,
      dir: "f",
      startFraction: 0.25,
      endFraction: 0.75,
      geometry: [
        [5.1225, 52.12],
        [5.1275, 52.12],
      ],
    });
    const speeds = new Map([[key, [FORWARD_EDGE]]]);
    const deps = { tarPath, statePath, waysToEdges, csv };
    expect(await writeLiveTraffic({ ...deps, speedEdges: speeds })).toMatchObject({
      written: 1,
      matched: 1,
      total: 1,
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(30));
    expect(await writeLiveTraffic(deps)).toMatchObject({ written: 0, matched: 0, total: 1 });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
    expect((await writeLiveTraffic({ ...deps, csv: `${header}\n700,f,15,,heavy` })).written).toBe(
      0,
    );
    for (const bad of [
      "0,0x1,",
      "0.5,0.5,",
      "0.1,1,",
      "0,1,broken",
      "0.7,0.2,1 2;3 4",
      ",1,",
      "0.25,0.75,1 2;3 4",
    ]) {
      expect(
        (
          await writeLiveTraffic({
            ...deps,
            csv: `${header}\n700,f,15,,heavy,${bad}`,
            speedEdges: speeds,
          })
        ).written,
      ).toBe(0);
    }
    expect(
      (await writeLiveTraffic({ ...deps, csv: `${header}\n700,f,15,,heavy,0,1,` })).written,
    ).toBe(2);
  });

  it("writes the CSV row's speed to the matching edge's record offset", async () => {
    const wayId = 5001;
    const waysToEdges = new Map<number, WayEdge[]>([
      [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX }]],
    ]);

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`,
    });

    expect(result).toEqual({
      written: 1,
      matched: 1,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    const { overall, breakpoint1 } = decodeOverallAndBreakpoint1(
      readRecordBytes(tarPath, forwardRecordOffset()),
    );
    expect(overall).toBe(50); // floor(100 / 2)
    expect(breakpoint1).toBe(255); // whole-edge breakpoint, valid record
  });

  it("keeps the tile header Valhalla-valid across write then staleness-clear cycles", async () => {
    const baseGraphId = (BigInt(TILE) << 3n) | BigInt(LEVEL);
    const wayId = 5001;
    const waysToEdges = new Map<number, WayEdge[]>([
      [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX }]],
    ]);
    const valid = { baseGraphId, edgeCount: EDGE_COUNT, version: 3 };

    // Cycle 1: write a live speed.
    await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`,
    });
    // directed_edge_count (offset 16), version (20), tile_id (0) must all survive:
    // Valhalla silently discards the entire tile if the count is garbage.
    expectTileValhallaValid(tarPath, TILE_DATA_OFFSET, valid);
    // last_update (offset 8), not offset 16, is stamped with a recent epoch.
    expect(readTileHeader(tarPath, TILE_DATA_OFFSET).lastUpdate).toBeGreaterThan(1_700_000_000n);

    // Cycle 2: the edge disappears, so the staleness path clears it. That write
    // path must not corrupt the header either.
    await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    });
    expectTileValhallaValid(tarPath, TILE_DATA_OFFSET, valid);
  });

  it("zeroes a previously-written record once it disappears from a later CSV (staleness)", async () => {
    const wayId = 5002;
    const waysToEdges = new Map<number, WayEdge[]>([
      [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX }]],
    ]);

    await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`,
    });
    const written = decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()));
    expect(written.overall).toBe(50);

    const second = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    });
    expect(second).toEqual({
      written: 0,
      matched: 0,
      total: 0,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    const cleared = decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()));
    // encodeTrafficSpeed(null): overall = 127 (UNKNOWN_TRAFFIC_SPEED_RAW), breakpoint1 = 0 (invalid/no-data).
    expect(cleared.overall).toBe(127);
    expect(cleared.breakpoint1).toBe(0);
  });

  it("clears a record that stays in the CSV but becomes unresolvable (staleness leak fix)", async () => {
    const wayId = 5004;
    const csv = `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`;

    // Run 1: way is mapped, so it's written and recorded in the state file.
    const first = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges: new Map<number, WayEdge[]>([
        [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX }]],
      ]),
      csv,
    });
    expect(first).toEqual({
      written: 1,
      matched: 1,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });
    expect(
      decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset())).overall,
    ).toBe(50);

    // Run 2: SAME CSV row is still present, but the way has been dropped from
    // waysToEdges (e.g. a graph rebuild renumbered it away). The identity from
    // run 1 wasn't re-written, so it's re-resolved via idxMap (bypassing
    // waysToEdges) and cleared, not left stale.
    const second = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges: new Map<number, WayEdge[]>(),
      csv,
    });
    expect(second).toEqual({
      written: 0,
      matched: 0,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    const cleared = decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()));
    expect(cleared.overall).toBe(127);
    expect(cleared.breakpoint1).toBe(0);
  });

  it("skips clearing a persisted edge whose index is now out of bounds (rebuilt/shrunk tar)", async () => {
    // Simulate a previous cycle that wrote an edge which, after a traffic.tar
    // rebuild, now has an index past the current tile's directed_edge_count.
    // The clear path must re-resolve + bounds-check and SKIP, never zero at a
    // now-invalid offset that could land in an adjacent tile's header.
    const staleIndex = EDGE_COUNT; // one past the fixture tile's valid 0..5
    writeFileSync(
      statePath,
      JSON.stringify([{ level: LEVEL, tile: TILE, index: staleIndex }]),
      "utf8",
    );
    const before = readFileSync(tarPath);

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges: new Map<number, WayEdge[]>(),
      csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    });
    expect(result).toEqual({
      written: 0,
      matched: 0,
      total: 0,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    // No byte anywhere changed: the out-of-range would-be offset (and the
    // tile-header bytes it would have corrupted) are untouched.
    expect(readFileSync(tarPath)).toEqual(before);
  });

  it("skips clearing a persisted edge whose tile is absent from the current index.bin", async () => {
    // A tile that doesn't exist in the fixture's index.bin at all.
    writeFileSync(
      statePath,
      JSON.stringify([{ level: LEVEL, tile: TILE + 4242, index: 0 }]),
      "utf8",
    );
    const before = readFileSync(tarPath);

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges: new Map<number, WayEdge[]>(),
      csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    });
    expect(result).toEqual({
      written: 0,
      matched: 0,
      total: 0,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    expect(readFileSync(tarPath)).toEqual(before);
  });

  it("only writes the direction-matching edge, leaving the opposite direction untouched", async () => {
    const wayId = 5003;
    const waysToEdges = new Map<number, WayEdge[]>([
      [
        wayId,
        [
          { forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX },
          { forward: false, level: LEVEL, tile: TILE, index: BACKWARD_INDEX },
        ],
      ],
    ]);

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`,
    });
    expect(result).toEqual({
      written: 1,
      matched: 1,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    const forward = decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()));
    expect(forward.overall).toBe(50);

    const backwardBytes = readRecordBytes(tarPath, backwardRecordOffset());
    expect(backwardBytes).toEqual(Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE, 0));
  });

  it("counts a way missing from waysToEdges as unmatched and performs no write", async () => {
    const wayId = 9001;
    const waysToEdges = new Map<number, WayEdge[]>();

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,80,100,moderate,0,1,`,
    });

    expect(result).toEqual({
      written: 0,
      matched: 0,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });

    // Nothing in the tile's record region was touched.
    const forward = readRecordBytes(tarPath, forwardRecordOffset());
    const backward = readRecordBytes(tarPath, backwardRecordOffset());
    expect(forward).toEqual(Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE, 0));
    expect(backward).toEqual(Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE, 0));
  });

  it("skips (never writes) an edge whose index is past the tile's directed_edge_count", async () => {
    const wayId = 9002;
    // The fixture tile has EDGE_COUNT (6) records → valid indices 0..5. An
    // index of EDGE_COUNT is one past the end: a stale waysToEdges vs a
    // freshly rebuilt tar. It must be skipped, not written past the region.
    const outOfRangeIndex = EDGE_COUNT;
    const outOfRangeOffset =
      TILE_DATA_OFFSET + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * outOfRangeIndex;
    const warn = vi.fn();

    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      waysToEdges: new Map<number, WayEdge[]>([
        [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: outOfRangeIndex }]],
      ]),
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,heavy,0,1,`,
      logger: { warn },
    });

    expect(result).toEqual({
      written: 0,
      matched: 1,
      total: 1,
      outOfBounds: 1,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });
    expect(warn).toHaveBeenCalledWith(
      "traffic-live: edge index out of range, skipping write",
      expect.objectContaining({ index: outOfRangeIndex, directedEdgeCount: EDGE_COUNT }),
    );

    // The bytes at the out-of-range offset were NOT written (still zero).
    expect(readRecordBytes(tarPath, outOfRangeOffset)).toEqual(
      Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE, 0),
    );
  });

  it("counts every non-blank data row in total, including malformed ones (match-rate denominator)", async () => {
    const wayId = 5005;
    const waysToEdges = new Map<number, WayEdge[]>([
      [wayId, [{ forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX }]],
    ]);
    // Three data rows: one good, one with a bad direction, one with a
    // non-numeric way id. All three count toward `total`; only the good one
    // matches and writes.
    const csv = [
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
      `${wayId},f,100,120,heavy,0,1,`,
      `${wayId},x,50,60,light,0,1,`,
      "notanumber,f,40,60,light,0,1,",
    ].join("\n");

    const result = await writeLiveTraffic({ tarPath, statePath, waysToEdges, csv });

    expect(result).toEqual({
      written: 1,
      matched: 1,
      total: 3,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: [],
    });
  });
});

const EMPTY_CSV = "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n";
const FORWARD_EDGE: WayEdge = { forward: true, level: LEVEL, tile: TILE, index: FORWARD_INDEX };
const BACKWARD_EDGE: WayEdge = { forward: false, level: LEVEL, tile: TILE, index: BACKWARD_INDEX };

function overrideMap(
  ...entries: (EdgeOverride & { edge: WayEdge })[]
): Map<string, EdgeOverride & { edge: WayEdge }> {
  return new Map(entries.map((entry) => [edgeKey(entry.edge), entry]));
}

describe("writeLiveTraffic overrides", () => {
  let dir: string;
  let tarPath: string;
  let statePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openmapx-traffic-live-ovr-"));
    tarPath = join(dir, "traffic.tar");
    statePath = join(dir, "live-state.json");
    writeFileSync(tarPath, buildFixtureTar({ level: LEVEL, tile: TILE, edgeCount: EDGE_COUNT }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("retains every overlapping contributor and rejects partial contributors", async () => {
    const result = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      overrides: overrideMap(
        {
          closed: true,
          observationId: "winner",
          contributorIds: ["winner", "overlap", "partial"],
          edge: FORWARD_EDGE,
        },
        {
          closed: true,
          observationId: "partial",
          contributorIds: ["partial"],
          edge: { ...BACKWARD_EDGE, index: EDGE_COUNT + 1 },
        },
      ),
    });
    expect(result.appliedObservationIds).toEqual(["overlap", "winner"]);
  });

  it("rejects a corrupt tile index before any byte write or file extension", async () => {
    const bad = readFileSync(tarPath);
    bad.writeBigUInt64LE(BigInt(bad.length + 4096), 512);
    writeFileSync(tarPath, bad);
    await expect(
      writeLiveTraffic({
        tarPath,
        statePath,
        csv: EMPTY_CSV,
        waysToEdges: new Map(),
        overrides: overrideMap({ closed: true, observationId: "a", edge: FORWARD_EDGE }),
      }),
    ).rejects.toThrow(/traffic/i);
    expect(readFileSync(tarPath)).toEqual(bad);
  });

  it("refuses writes while the authority holds a graph-maintenance fence", async () => {
    const before = readFileSync(tarPath);
    writeFileSync(join(dir, ".traffic-maintenance.json"), "{}");
    await expect(
      writeLiveTraffic({ tarPath, statePath, csv: EMPTY_CSV, waysToEdges: new Map() }),
    ).rejects.toThrow(/maintenance/);
    expect(readFileSync(tarPath)).toEqual(before);
  });

  it("writes a closed record for an override edge that has no CSV row", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
    });

    expect(res).toEqual({
      written: 1,
      matched: 0,
      total: 0,
      outOfBounds: 0,
      closedEdges: 1,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 0,
      appliedObservationIds: ["a:1"],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
  });

  it("caps a live speed and leaves a cap with no live speed unwritten", async () => {
    const wayId = 6001;
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,free_flow,0,1,\n`,
      waysToEdges: new Map<number, WayEdge[]>([[wayId, [FORWARD_EDGE, BACKWARD_EDGE]]]),
      overrides: overrideMap(
        { closed: false, capKph: 60, observationId: "rw", edge: FORWARD_EDGE },
        { closed: false, capKph: 60, observationId: "rw", edge: BACKWARD_EDGE },
      ),
    });

    // The forward edge's CSV row and its cap merge into ONE record because both
    // key on `level:tile:index`; the backward cap has no measured speed to lower.
    expect(res).toEqual({
      written: 1,
      matched: 1,
      total: 1,
      outOfBounds: 0,
      closedEdges: 0,
      cappedEdges: 1,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 1,
      appliedObservationIds: [],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(60));
    expect(readRecordBytes(tarPath, backwardRecordOffset())).toEqual(Buffer.alloc(8));
  });

  it("persists a write-ahead journal and expires effects without any upstream fetch", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      validUntil: new Date(Date.now() + 1000).toISOString(),
      overrides: overrideMap({ closed: true, observationId: "leased", edge: FORWARD_EDGE }),
      writeId: "95a348cc-14ba-4823-9e32-c72935188acb",
      engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      graphGeneration: "routing-graph-epoch",
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
    const committed = JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"));
    expect(committed).toMatchObject({
      phase: "committed",
      writeId: "95a348cc-14ba-4823-9e32-c72935188acb",
      engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      routingGraphGeneration: "routing-graph-epoch",
    });
    await expireLiveTraffic({ tarPath, statePath, now: Date.now() + 2000 });
    const cleared = JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"));
    expect(cleared.writeId).not.toBe(committed.writeId);
    expect(cleared.engineBootId).toBeNull();
    expect(cleared.routingGraphGeneration).toBeNull();
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("reads an unchanged journal once while its lease holds, and a replaced one again", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    const journalPath = `${statePath}.journal.json`;
    const write = async (validUntil: number) => {
      await writeLiveTraffic({
        tarPath,
        statePath,
        csv: EMPTY_CSV,
        waysToEdges: new Map(),
        validUntil: new Date(validUntil).toISOString(),
        overrides: overrideMap({ closed: true, observationId: "leased", edge: FORWARD_EDGE }),
      });
      const settled = new Date(Date.now() - 5_000);
      utimesSync(journalPath, settled, settled);
    };
    const parse = vi.spyOn(JSON, "parse");
    const journalReads = () =>
      parse.mock.calls.filter(([text]) => text.includes('"validUntil"')).length;
    try {
      await write(Date.now() + 60_000);
      parse.mockClear();
      for (let check = 0; check < 3; check++)
        expect(await expireLiveTraffic({ tarPath, statePath })).toBe(false);
      expect(journalReads()).toBe(1);

      await write(Date.now() + 120_000);
      parse.mockClear();
      expect(await expireLiveTraffic({ tarPath, statePath, now: Date.now() + 90_000 })).toBe(false);
      expect(journalReads()).toBe(1);
    } finally {
      parse.mockRestore();
    }

    expect(await expireLiveTraffic({ tarPath, statePath, now: Date.now() + 130_000 })).toBe(true);
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("recovers an orphaned traffic extract even when both state files are missing", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    const { rm } = await import("node:fs/promises");
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      overrides: overrideMap({ closed: true, observationId: "orphan", edge: FORWARD_EDGE }),
    });
    await rm(statePath);
    await rm(`${statePath}.journal.json`);
    await expireLiveTraffic({ tarPath, statePath });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("clears orphaned records when the journal is missing and legacy state is empty", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    const { rm } = await import("node:fs/promises");
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      overrides: overrideMap({ closed: true, observationId: "orphan", edge: FORWARD_EDGE }),
    });
    writeFileSync(statePath, "[]");
    await rm(`${statePath}.journal.json`);

    await expireLiveTraffic({ tarPath, statePath });

    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
    expect(JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"))).toMatchObject({
      phase: "committed",
      uncertain: false,
    });
  });

  it("retries a pending uncertain journal with a full clear", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      overrides: overrideMap({ closed: true, observationId: "orphan", edge: FORWARD_EDGE }),
    });
    const journal = JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"));
    writeFileSync(statePath, "[]");
    writeFileSync(
      `${statePath}.journal.json`,
      JSON.stringify({
        ...journal,
        phase: "pending",
        identities: [],
        uncertain: true,
      }),
    );

    await expireLiveTraffic({ tarPath, statePath });

    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
    expect(JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"))).toMatchObject({
      phase: "committed",
      uncertain: false,
    });
  });

  it("clears all live records when journal contents are corrupt", async () => {
    const { expireLiveTraffic } = await import("../jobs/traffic/write-live.js");
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map(),
      overrides: overrideMap({ closed: true, observationId: "leased", edge: FORWARD_EDGE }),
      writeId: "95a348cc-14ba-4823-9e32-c72935188acb",
      engineBootId: "e2630bd0-5a85-4c93-9b7d-cf174bd0dd45",
      graphGeneration: "routing-graph-epoch",
    });
    writeFileSync(`${statePath}.journal.json`, "{broken");
    await expireLiveTraffic({ tarPath, statePath });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("keeps the live speed when it is already below the cap", async () => {
    const wayId = 6002;
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,40,120,heavy,0,1,\n`,
      waysToEdges: new Map<number, WayEdge[]>([[wayId, [FORWARD_EDGE]]]),
      overrides: overrideMap({
        closed: false,
        capKph: 80,
        observationId: "rw",
        edge: FORWARD_EDGE,
      }),
    });

    expect(res.cappedEdges).toBe(1);
    // The cap was in force even though the live speed already satisfied it.
    expect(res.appliedObservationIds).toEqual(["rw"]);
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(40));
  });

  it("closes an edge that also has a live speed (a closure outranks any speed)", async () => {
    const wayId = 6003;
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,120,free_flow,0,1,\n`,
      waysToEdges: new Map<number, WayEdge[]>([[wayId, [FORWARD_EDGE]]]),
      overrides: overrideMap({ closed: true, observationId: "a:2", edge: FORWARD_EDGE }),
    });

    expect(res.closedEdges).toBe(1);
    expect(res.written).toBe(1);
    expect(res.appliedObservationIds).toEqual(["a:2"]);
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
  });

  it("a lifted closure is cleared to unknown on the next cycle", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());

    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: new Map(),
    });

    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("skips (never writes) an override edge whose index is past the tile's edge count", async () => {
    const outOfRangeIndex = EDGE_COUNT;
    const outOfRangeOffset =
      TILE_DATA_OFFSET + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * outOfRangeIndex;
    const warn = vi.fn();

    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap({
        closed: true,
        observationId: "a:3",
        edge: { forward: true, level: LEVEL, tile: TILE, index: outOfRangeIndex },
      }),
      logger: { warn },
    });

    // Both counters fire: `outOfBounds` is the tar/way-map version-mismatch
    // signal regardless of source, `overridesUnresolved` is "overrides that
    // could not be applied at all".
    expect(res).toEqual({
      written: 0,
      matched: 0,
      total: 0,
      outOfBounds: 1,
      closedEdges: 0,
      cappedEdges: 0,
      shortcutEdges: 0,
      closedShortcuts: 0,
      overridesUnresolved: 1,
      // The closure never reached the tar, so its observation must NOT be
      // credited: a caller that trusted this would skip its own exclusion.
      appliedObservationIds: [],
    });
    expect(readRecordBytes(tarPath, outOfRangeOffset)).toEqual(
      Buffer.alloc(TRAFFIC_SPEED_RECORD_SIZE, 0),
    );
  });

  it("counts (without warning) an override edge whose tile is absent from index.bin", async () => {
    const warn = vi.fn();
    const before = readFileSync(tarPath);

    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap({
        closed: true,
        observationId: "a:4",
        edge: { forward: true, level: LEVEL, tile: TILE + 4242, index: 0 },
      }),
      logger: { warn },
    });

    // A missing tile is NOT a tar/way-map mismatch (it's a way this Valhalla
    // graph doesn't have), so it must not inflate `outOfBounds`, but a dropped
    // closure can't vanish without a trace either.
    expect(res.written).toBe(0);
    expect(res.outOfBounds).toBe(0);
    expect(res.overridesUnresolved).toBe(1);
    // Nothing was written, so nothing may be claimed as applied.
    expect(res.appliedObservationIds).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
    expect(readFileSync(tarPath)).toEqual(before);
  });

  it("withdraws an observation whose edges were only PARTLY written", async () => {
    // One closure spanning two edges: the forward edge resolves, the second is
    // past the tile's edge count. Crediting it would make the router report
    // the event's traffic as applied, while the unwritten edge stays open in
    // the graph.
    const warn = vi.fn();
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap(
        { closed: true, observationId: "a:7", edge: FORWARD_EDGE },
        {
          closed: true,
          observationId: "a:7",
          edge: { forward: true, level: LEVEL, tile: TILE, index: EDGE_COUNT },
        },
      ),
      logger: { warn },
    });

    expect(res.written).toBe(1);
    expect(res.closedEdges).toBe(1);
    expect(res.overridesUnresolved).toBe(1);
    expect(res.appliedObservationIds).toEqual([]);
    // The edge that DID resolve is still closed in the tar: the withdrawal is
    // about what we claim, not about writing less.
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
  });

  it("still credits an observation whose every edge was written", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap(
        { closed: true, observationId: "a:8", edge: FORWARD_EDGE },
        { closed: true, observationId: "a:8", edge: BACKWARD_EDGE },
      ),
    });

    expect(res.written).toBe(2);
    expect(res.overridesUnresolved).toBe(0);
    expect(res.appliedObservationIds).toEqual(["a:8"]);
  });

  it("withdrawing one observation leaves another fully-written one credited", async () => {
    const warn = vi.fn();
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap(
        { closed: true, observationId: "partial", edge: FORWARD_EDGE },
        {
          closed: true,
          observationId: "partial",
          edge: { forward: true, level: LEVEL, tile: TILE, index: EDGE_COUNT },
        },
        { closed: true, observationId: "complete", edge: BACKWARD_EDGE },
      ),
      logger: { warn },
    });

    expect(res.appliedObservationIds).toEqual(["complete"]);
  });

  it("keeps an edge closed when a cap override also lands on it", async () => {
    // Two overrides on ONE edge can only happen when the caller's map keys
    // disagree with `edgeKey`; the writer must still not let a cap revive a
    // closed edge, rather than trusting the upstream map's invariant.
    const overrides = new Map<string, EdgeOverride & { edge: WayEdge }>([
      ["closure", { closed: true, observationId: "a:6", edge: FORWARD_EDGE }],
      ["cap", { closed: false, capKph: 30, observationId: "rw", edge: FORWARD_EDGE }],
    ]);

    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides,
    });

    expect(res.written).toBe(1);
    expect(res.closedEdges).toBe(1);
    expect(res.cappedEdges).toBe(0);
    // Both restrictions are satisfied; retain the cap contributor for future removal.
    expect(res.appliedObservationIds).toEqual(["a:6", "rw"]);
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
  });

  it("stamps the tile's last_update when only an override was written", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges: new Map<number, WayEdge[]>(),
      overrides: overrideMap({ closed: true, observationId: "a:5", edge: FORWARD_EDGE }),
    });

    expectTileValhallaValid(tarPath, TILE_DATA_OFFSET, {
      baseGraphId: (BigInt(TILE) << 3n) | BigInt(LEVEL),
      edgeCount: EDGE_COUNT,
      version: 3,
    });
    expect(readTileHeader(tarPath, TILE_DATA_OFFSET).lastUpdate).toBeGreaterThan(1_700_000_000n);
  });
});

const SHORTCUT_INDEX = 5;
const SECOND_PART_INDEX = 4;
/** A 10 km shortcut over the forward edge (1 km) and a second edge (9 km at 90 km/h). */
const SHORTCUT: ShortcutEdges = {
  level: LEVEL,
  tile: TILE,
  index: SHORTCUT_INDEX,
  parts: [
    { level: LEVEL, tile: TILE, index: FORWARD_INDEX, length: 1000, speed: 100 },
    { level: LEVEL, tile: TILE, index: SECOND_PART_INDEX, length: 9000, speed: 90 },
  ],
};
const recordOffsetOf = (index: number): number =>
  TILE_DATA_OFFSET + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * index;

describe("writeLiveTraffic shortcuts", () => {
  let dir: string;
  let tarPath: string;
  let statePath: string;
  const wayId = 7001;
  const waysToEdges = new Map<number, WayEdge[]>([[wayId, [FORWARD_EDGE]]]);
  const jam = `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,10,100,jam,0,1,\n`;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openmapx-traffic-live-shortcut-"));
    tarPath = join(dir, "traffic.tar");
    statePath = join(dir, "live-state.json");
    writeFileSync(tarPath, buildFixtureTar({ level: LEVEL, tile: TILE, edgeCount: EDGE_COUNT }));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("closes the shortcut above a closed edge, which a search on the shortcut reads instead", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: [SHORTCUT],
    });

    expect(res).toMatchObject({
      written: 1,
      closedEdges: 1,
      shortcutEdges: 1,
      closedShortcuts: 1,
      overridesUnresolved: 0,
      appliedObservationIds: ["a:1"],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeClosedTrafficSpeed(),
    );
    // The open edge beneath the same shortcut keeps no record of its own.
    expect(readRecordBytes(tarPath, recordOffsetOf(SECOND_PART_INDEX))).toEqual(Buffer.alloc(8));
  });

  it("gives the shortcut the speed that takes as long as its edges do in a jam", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      shortcuts: [SHORTCUT],
    });

    expect(res).toMatchObject({ written: 1, shortcutEdges: 1, closedShortcuts: 0 });
    // 1 km at the measured 10 km/h and 9 km at the graph's 90 km/h take
    // 0.2 h: 50 km/h over the shortcut's 10 km, far below its free 91 km/h.
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeTrafficSpeed(50),
    );
    expect(decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()))).toEqual({
      overall: 5,
      breakpoint1: 255,
    });
  });

  it("derives the shortcut from the speed the edge's record holds", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,3,100,jam,0,1,\n`,
      waysToEdges,
      shortcuts: [SHORTCUT],
    });
    // The edge is written as 2 km/h, so its kilometre takes half an hour and
    // the shortcut 0.6 h: 16.7 km/h, not the 23.6 km/h a raw 3 km/h suggests.
    expect(decodeOverallAndBreakpoint1(readRecordBytes(tarPath, forwardRecordOffset()))).toEqual({
      overall: 1,
      breakpoint1: 255,
    });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeTrafficSpeed(16),
    );
  });

  it("applies a speed cap on an edge to the shortcut above it", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: `way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n${wayId},f,100,100,free_flow,0,1,\n`,
      waysToEdges,
      overrides: overrideMap({
        closed: false,
        capKph: 10,
        observationId: "cap:1",
        edge: FORWARD_EDGE,
      }),
      shortcuts: [SHORTCUT],
    });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeTrafficSpeed(50),
    );
  });

  it("leaves a shortcut without a record while none of its edges is measured", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      shortcuts: [SHORTCUT],
    });
    expect(res).toMatchObject({ written: 0, shortcutEdges: 0 });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(Buffer.alloc(8));
  });

  it("clears the shortcut the cycle its edges stop carrying a value", async () => {
    await writeLiveTraffic({ tarPath, statePath, csv: jam, waysToEdges, shortcuts: [SHORTCUT] });
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      shortcuts: [SHORTCUT],
    });
    expect(res).toMatchObject({ written: 0, shortcutEdges: 0 });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeTrafficSpeed(null),
    );
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(null));
  });

  it("withdraws a closure whose shortcut record cannot be written", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: [{ ...SHORTCUT, index: EDGE_COUNT + 3 }],
    });

    // The edge itself is closed, but a search travelling the shortcut would
    // pass it, so the observation may not count as applied.
    expect(res).toMatchObject({
      closedEdges: 1,
      closedShortcuts: 0,
      overridesUnresolved: 1,
      outOfBounds: 1,
      appliedObservationIds: [],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
  });

  it("does not credit a closure that may lie under a shortcut while the shortcuts are unknown", async () => {
    // The same tile on the arterial level, where shortcuts exist.
    const level = 1;
    writeFileSync(tarPath, buildFixtureTar({ level, tile: TILE, edgeCount: EDGE_COUNT }));
    const edge: WayEdge = { ...FORWARD_EDGE, level };
    const write = (shortcuts: ShortcutEdges[] | null) =>
      writeLiveTraffic({
        tarPath,
        statePath,
        csv: EMPTY_CSV,
        waysToEdges: new Map([[wayId, [edge]]]),
        overrides: overrideMap({ closed: true, observationId: "a:1", edge }),
        shortcuts,
      });

    expect(await write(null)).toMatchObject({
      closedEdges: 1,
      overridesUnresolved: 1,
      outOfBounds: 0,
      appliedObservationIds: [],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
    // Known to lie under no shortcut, the same closure counts as applied.
    expect(await write([])).toMatchObject({
      overridesUnresolved: 0,
      appliedObservationIds: ["a:1"],
    });
  });

  it("credits a closure on the local level, which has no shortcuts, whatever is known", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: null,
    });
    expect(res).toMatchObject({ overridesUnresolved: 0, appliedObservationIds: ["a:1"] });
  });

  it("does not credit a closure under a shortcut whose edges are not certain", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: [{ ...SHORTCUT, unrecovered: true }],
    });

    expect(res).toMatchObject({
      closedEdges: 1,
      shortcutEdges: 0,
      overridesUnresolved: 1,
      outOfBounds: 0,
      appliedObservationIds: [],
    });
    // The edge is closed all the same; the shortcut gets no record.
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeClosedTrafficSpeed());
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(Buffer.alloc(8));
  });

  it("writes no speed for a shortcut whose edges are not certain", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      shortcuts: [{ ...SHORTCUT, unrecovered: true }],
    });
    expect(res).toMatchObject({ written: 1, shortcutEdges: 0, overridesUnresolved: 0 });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(Buffer.alloc(8));
  });

  it("does not credit a closure whose shortcut lies in a tile the archive lacks", async () => {
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: EMPTY_CSV,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: [{ ...SHORTCUT, tile: TILE + 1 }],
    });
    expect(res).toMatchObject({
      closedShortcuts: 0,
      overridesUnresolved: 1,
      outOfBounds: 0,
      appliedObservationIds: [],
    });
  });

  it("replaces a closed shortcut record by a speed once only a jam remains beneath it", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: FORWARD_EDGE }),
      shortcuts: [SHORTCUT],
    });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeClosedTrafficSpeed(),
    );
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      shortcuts: [SHORTCUT],
    });
    expect(res).toMatchObject({ shortcutEdges: 1, closedShortcuts: 0 });
    expect(readRecordBytes(tarPath, recordOffsetOf(SHORTCUT_INDEX))).toEqual(
      encodeTrafficSpeed(50),
    );
  });

  it("never lets a shortcut entry overwrite a measured edge, and withholds a closure beneath it", async () => {
    const secondEdge: WayEdge = { ...FORWARD_EDGE, index: SECOND_PART_INDEX };
    const res = await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      overrides: overrideMap({ closed: true, observationId: "a:1", edge: secondEdge }),
      // An index of another graph: its "shortcut" is this graph's measured edge.
      shortcuts: [{ ...SHORTCUT, index: FORWARD_INDEX, parts: [SHORTCUT.parts[1] as never] }],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(10));
    expect(res).toMatchObject({ overridesUnresolved: 1, appliedObservationIds: [] });
  });

  it("never lets a shortcut entry overwrite a measured edge", async () => {
    await writeLiveTraffic({
      tarPath,
      statePath,
      csv: jam,
      waysToEdges,
      shortcuts: [{ ...SHORTCUT, index: FORWARD_INDEX, parts: [SHORTCUT.parts[0] as never] }],
    });
    expect(readRecordBytes(tarPath, forwardRecordOffset())).toEqual(encodeTrafficSpeed(10));
  });
});

describe("writeLiveTraffic multi-tile batching and recovery", () => {
  let dir: string;
  let tarPath: string;
  let statePath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "openmapx-traffic-batch-"));
    tarPath = join(dir, "traffic.tar");
    statePath = join(dir, "live-state.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function tileDataOffsetFor(tileCount: number, edgesPerTile: number, tileIndex: number): number {
    const padded = (n: number) => Math.ceil(n / 512) * 512;
    const indexSize = tileCount * 16;
    const memberSize = TRAFFIC_TILE_HEADER_SIZE + edgesPerTile * TRAFFIC_SPEED_RECORD_SIZE;
    const firstHeader = USTAR_HEADER_SIZE + padded(indexSize);
    return firstHeader + tileIndex * (USTAR_HEADER_SIZE + padded(memberSize)) + USTAR_HEADER_SIZE;
  }

  it("batches contiguous, sparse, and split-gap updates across tiles without disturbing untouched edges or headers", async () => {
    // 3 tiles x 5000 edges exercises contiguous runs (tile 0), sparse coalesced
    // gaps (tile 1), and a gap wider than TILE_BATCH_MAX_GAP_RECORDS=4096 (tile 2).
    const tileCount = 3;
    const edgesPerTile = 5000;
    writeFileSync(tarPath, trafficFixture(tileCount, edgesPerTile));

    const waysToEdges = new Map<number, WayEdge[]>();
    const cycle1Lines = [
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    ];
    let nextWay = 1;
    const addEdge = (tile: number, index: number, kph: number, includeInCycle1 = true) => {
      const wayId = nextWay++;
      waysToEdges.set(wayId, [{ forward: true, level: 2, tile, index }]);
      if (includeInCycle1) cycle1Lines.push(`${wayId},f,${kph},100,free,0,1,`);
      return wayId;
    };

    // Tile 0: contiguous indices 10..29 (20 edges)
    const tile0Ways: number[] = [];
    for (let idx = 10; idx < 30; idx++) tile0Ways.push(addEdge(0, idx, 40 + (idx % 20)));

    // Tile 1: sparse every-3rd-edge indices 0, 3, 6, ..., 57 (20 edges)
    const tile1Ways: number[] = [];
    for (let k = 0; k < 20; k++) tile1Ways.push(addEdge(1, k * 3, 60 + k));

    // Tile 2: two clusters separated by > 4096 untouched edges (indices 2, 3 and 4990, 4991)
    addEdge(2, 2, 80);
    addEdge(2, 3, 82);
    addEdge(2, 4990, 90);
    addEdge(2, 4991, 92);

    const res1 = await writeDirect({
      tarPath,
      statePath,
      waysToEdges,
      csv: `${cycle1Lines.join("\n")}\n`,
    });
    expect(res1.written).toBe(44);

    // Every tile header stays Valhalla-valid and last_update is stamped on all 3 tiles.
    for (let t = 0; t < tileCount; t++) {
      const dataOffset = tileDataOffsetFor(tileCount, edgesPerTile, t);
      expectTileValhallaValid(tarPath, dataOffset, {
        baseGraphId: (BigInt(t) << 3n) | 2n,
        edgeCount: edgesPerTile,
        version: 3,
      });
      expect(readTileHeader(tarPath, dataOffset).lastUpdate).toBeGreaterThan(1_700_000_000n);
    }

    const t0Off = tileDataOffsetFor(tileCount, edgesPerTile, 0);
    const t1Off = tileDataOffsetFor(tileCount, edgesPerTile, 1);
    const t2Off = tileDataOffsetFor(tileCount, edgesPerTile, 2);
    const recAt = (dataOff: number, idx: number) =>
      readRecordBytes(
        tarPath,
        dataOff + TRAFFIC_TILE_HEADER_SIZE + idx * TRAFFIC_SPEED_RECORD_SIZE,
      );

    // Spot-check written edges and untouched neighbors (still all-zero).
    expect(recAt(t0Off, 9)).toEqual(Buffer.alloc(8));
    expect(recAt(t0Off, 10)).toEqual(encodeTrafficSpeed(50));
    expect(recAt(t0Off, 29)).toEqual(encodeTrafficSpeed(49));
    expect(recAt(t0Off, 30)).toEqual(Buffer.alloc(8));

    expect(recAt(t1Off, 0)).toEqual(encodeTrafficSpeed(60));
    expect(recAt(t1Off, 1)).toEqual(Buffer.alloc(8));
    expect(recAt(t1Off, 2)).toEqual(Buffer.alloc(8));
    expect(recAt(t1Off, 3)).toEqual(encodeTrafficSpeed(61));
    expect(recAt(t1Off, 57)).toEqual(encodeTrafficSpeed(79));

    expect(recAt(t2Off, 2)).toEqual(encodeTrafficSpeed(80));
    expect(recAt(t2Off, 2500)).toEqual(Buffer.alloc(8));
    expect(recAt(t2Off, 4990)).toEqual(encodeTrafficSpeed(90));
    expect(recAt(t2Off, 4991)).toEqual(encodeTrafficSpeed(92));

    // Cycle 2: update only tile 0's even ways, leaving tile 1 & tile 2 purely stale-cleared.
    // Record tile 1 & tile 2 last_update before cycle 2 so we verify stale-clear-only tiles
    // keep their exact prior last_update timestamp (matching pre-batching behavior).
    const t1PrevLastUpdate = readTileHeader(tarPath, t1Off).lastUpdate;
    const t2PrevLastUpdate = readTileHeader(tarPath, t2Off).lastUpdate;
    const cycle2Lines = [
      "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape",
    ];
    for (let i = 0; i < tile0Ways.length; i += 2) {
      cycle2Lines.push(`${tile0Ways[i]},f,110,120,free,0,1,`);
    }

    const res2 = await writeDirect({
      tarPath,
      statePath,
      waysToEdges,
      csv: `${cycle2Lines.join("\n")}\n`,
    });
    expect(res2.written).toBe(10);

    // Tile 0 even indices updated, odd indices cleared to unknown, untouched neighbors still zero.
    expect(recAt(t0Off, 10)).toEqual(encodeTrafficSpeed(110));
    expect(recAt(t0Off, 11)).toEqual(encodeTrafficSpeed(null));
    expect(recAt(t0Off, 9)).toEqual(Buffer.alloc(8));

    // Tile 1 & tile 2 previously written edges cleared; untouched edges still zero; headers intact.
    expect(recAt(t1Off, 0)).toEqual(encodeTrafficSpeed(null));
    expect(recAt(t1Off, 1)).toEqual(Buffer.alloc(8));
    expect(recAt(t1Off, 57)).toEqual(encodeTrafficSpeed(null));
    expect(recAt(t2Off, 2)).toEqual(encodeTrafficSpeed(null));
    expect(recAt(t2Off, 4991)).toEqual(encodeTrafficSpeed(null));
    expect(readTileHeader(tarPath, t1Off).lastUpdate).toBe(t1PrevLastUpdate);
    expect(readTileHeader(tarPath, t2Off).lastUpdate).toBe(t2PrevLastUpdate);
    expect(tile1Ways).toHaveLength(20);
  });

  it("leaves a durable pending journal on a mid-batch write failure and recovers cleanly on the next cycle", async () => {
    const tileCount = 4;
    const edgesPerTile = 50;
    writeFileSync(tarPath, trafficFixture(tileCount, edgesPerTile));

    const waysToEdges = new Map<number, WayEdge[]>();
    const lines = ["way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape"];
    for (let i = 0; i < 80; i++) {
      const wayId = 100 + i;
      waysToEdges.set(wayId, [
        { forward: true, level: 2, tile: i % tileCount, index: Math.floor(i / tileCount) },
      ]);
      lines.push(`${wayId},f,70,100,free,0,1,`);
    }

    // Cycle 1 establishes committed baseline state.
    await writeDirect({ tarPath, statePath, waysToEdges, csv: `${lines.join("\n")}\n` });

    // Cycle 2 injects an ENOSPC on the 2nd batched tar writeSync call.
    const originalWriteSync = fs.writeSync;
    let writeCalls = 0;
    fs.writeSync = ((...args: Parameters<typeof fs.writeSync>) => {
      writeCalls++;
      if (writeCalls === 2) {
        const err = new Error("ENOSPC: simulated disk full") as NodeJS.ErrnoException;
        err.code = "ENOSPC";
        throw err;
      }
      return Reflect.apply(originalWriteSync, fs, args);
    }) as typeof fs.writeSync;
    syncBuiltinESMExports();

    try {
      await expect(
        writeDirect({
          tarPath,
          statePath,
          waysToEdges,
          csv: "way_id,dir,current_kph,free_flow_kph,los,from_fraction,to_fraction,shape\n100,f,30,100,jam,0,1,\n",
        }),
      ).rejects.toThrow(/ENOSPC/);
    } finally {
      fs.writeSync = originalWriteSync;
      syncBuiltinESMExports();
    }

    const pending = JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"));
    expect(pending.phase).toBe("pending");
    expect(pending.identities).toHaveLength(80);

    // Next cycle (or expiry) clears every edge from the pending journal and commits cleanly.
    const expired = await expireLiveTraffic({
      tarPath,
      statePath,
      now: Date.now() + 10 * 60_000,
    });
    expect(expired).toBe(true);

    const committed = JSON.parse(readFileSync(`${statePath}.journal.json`, "utf8"));
    expect(committed.phase).toBe("committed");
    expect(committed.uncertain).toBe(false);
    expect(committed.identities).toEqual([]);

    for (let t = 0; t < tileCount; t++) {
      const dataOff = tileDataOffsetFor(tileCount, edgesPerTile, t);
      for (let idx = 0; idx < 20; idx++) {
        const rec = readRecordBytes(
          tarPath,
          dataOff + TRAFFIC_TILE_HEADER_SIZE + idx * TRAFFIC_SPEED_RECORD_SIZE,
        );
        expect(rec).toEqual(encodeTrafficSpeed(null));
      }
    }
  });
});
