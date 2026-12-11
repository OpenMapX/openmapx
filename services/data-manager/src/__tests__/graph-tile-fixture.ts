import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type GraphIdParts, tileSuffix } from "../jobs/traffic/graph-tiles.js";

/**
 * Writes graph tiles in the byte layout of Valhalla 3.9.1 from the structure
 * definitions in its headers (`graphtileheader.h`, `nodeinfo.h`,
 * `directededge.h`), independently of the reader under test: every field is
 * placed with BigInt shifts at the bit position the C++ bitfield gives it.
 */

export interface FixtureEdge {
  endNode: GraphIdParts;
  length: number;
  speed?: number;
  forwardAccess?: number;
  reverseAccess?: number;
  use?: number;
  classification?: number;
  surface?: number;
  sign?: boolean;
  roundabout?: boolean;
  link?: boolean;
  toll?: boolean;
  destOnly?: boolean;
  destOnlyHgv?: boolean;
  shortcutMask?: number;
  supersededMask?: number;
  isShortcut?: boolean;
}

export interface FixtureTile {
  level: number;
  tile: number;
  /** Each node's outbound edges, in node order. */
  nodes: FixtureEdge[][];
  /** Node transitions sit between the nodes and the edges; their content is never read. */
  transitions?: number;
  version?: string;
}

const HEADER_SIZE = 272;
const flag = (value: boolean | undefined, bit: bigint): bigint => (value ? 1n << bit : 0n);

function graphId(id: GraphIdParts): bigint {
  return BigInt(id.level) | (BigInt(id.tile) << 3n) | (BigInt(id.index) << 25n);
}

function encodeEdge(edge: FixtureEdge): Buffer {
  const buf = Buffer.alloc(48);
  // Word 1: endnode 46 bits, then restrictions, opp_index, forward, leaves_tile.
  buf.writeBigUInt64LE(graphId(edge.endNode) | (0xffn << 46n) | (0x7fn << 54n) | (0x7n << 61n), 0);
  // Word 2: edgeinfo_offset 25, three 12-bit restriction masks, complex_restriction, dest_only (bit 62).
  buf.writeBigUInt64LE(0x1fffffffffffffffn | flag(edge.destOnly, 62n) | (1n << 63n), 8);
  // Word 3: four speeds, name_consistency, use (40), lanecount, density, classification (54), surface (57), toll (60), roundabout (61).
  buf.writeBigUInt64LE(
    BigInt(edge.speed ?? 50) |
      (0xffffffn << 8n) |
      (0xffn << 32n) |
      (BigInt(edge.use ?? 0) << 40n) |
      (0xfn << 46n) |
      (BigInt(edge.classification ?? 0) << 54n) |
      (BigInt(edge.surface ?? 0) << 57n) |
      flag(edge.toll, 60n) |
      flag(edge.roundabout, 61n),
    16,
  );
  // Word 4: forwardaccess 12, reverseaccess 12, …, sign (47), …, dest_only_hgv (60).
  buf.writeBigUInt64LE(
    BigInt(edge.forwardAccess ?? 1) |
      (BigInt(edge.reverseAccess ?? 0) << 12n) |
      (0x7fffffn << 24n) |
      flag(edge.sign, 47n) |
      (0xfffn << 48n) |
      flag(edge.destOnlyHgv, 60n),
    24,
  );
  // Word 5: turntype 24, edge_to_left 8, length 24 (bit 32), weighted_grade, curvature.
  buf.writeBigUInt64LE(0xffffffn | (BigInt(edge.length) << 32n) | (0xfn << 60n), 32);
  // Word 6: stop impact (u32), then localedgeidx 7, opp_local_idx 7, shortcut 7 (14), superseded 7 (21), is_shortcut (28), speed_type, named, link (31).
  buf.writeUInt32LE(0xffffffff, 40);
  buf.writeUInt32LE(
    Number(
      0x7fn |
        (BigInt(edge.shortcutMask ?? 0) << 14n) |
        (BigInt(edge.supersededMask ?? 0) << 21n) |
        flag(edge.isShortcut, 28n) |
        flag(edge.link, 31n),
    ),
    44,
  );
  return buf;
}

export function encodeGraphTile(tile: FixtureTile): Buffer {
  const edges = tile.nodes.flat();
  const transitions = tile.transitions ?? 0;
  const header = Buffer.alloc(HEADER_SIZE);
  // graphid 46 bits, then quality metrics above it.
  header.writeBigUInt64LE(
    graphId({ level: tile.level, tile: tile.tile, index: 0 }) | (0xfn << 46n),
    0,
  );
  header.write(tile.version ?? "3.9.1", 16, "latin1");
  // nodecount 21, directededgecount 21 (bit 21), predictedspeeds_count 21 (bit 42).
  header.writeBigUInt64LE(
    BigInt(tile.nodes.length) | (BigInt(edges.length) << 21n) | (0x1fffffn << 42n),
    40,
  );
  // transitioncount 22, spare 10.
  header.writeUInt32LE((transitions | (0x3ff << 22)) >>> 0, 48);

  const nodes = Buffer.alloc(tile.nodes.length * 32);
  let first = 0;
  tile.nodes.forEach((outbound, i) => {
    nodes.writeBigUInt64LE(0xffffffffffffffffn, i * 32);
    // edge_index 21, edge_count 7 (bit 21), admin index and more above.
    nodes.writeBigUInt64LE(
      BigInt(first) | (BigInt(outbound.length) << 21n) | (0xfffn << 28n),
      i * 32 + 8,
    );
    first += outbound.length;
  });
  return Buffer.concat([
    header,
    nodes,
    Buffer.alloc(transitions * 8, 0xab),
    ...edges.map(encodeEdge),
    // What follows the edges in a real tile (edge info, names) is never read.
    Buffer.alloc(64, 0xcd),
  ]);
}

export function writeGraphTile(tileDir: string, tile: FixtureTile): string {
  const path = join(tileDir, `${tileSuffix(tile.level, tile.tile)}.gph`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodeGraphTile(tile));
  return path;
}

const T = 3197;
const U = 3198;
const at = (tile: number, index: number): GraphIdParts => ({ level: 0, tile, index });

/**
 * A motorway running T.n0 → T.n1 → T.n2 → U.n0 → U.n1, each hop with its
 * reverse edge, a side road leaving T.n1, and one shortcut T.n0 → U.n1 over
 * the four forward edges (1000 + 2000 + 3000 + 4000 m).
 *
 * Edge indices in T: 0 shortcut, 1 n0→n1, 2 n1→n0, 3 n1→side, 4 n1→n2,
 * 5 n2→n1, 6 n2→U.n0, 7 side→n1. In U: 0 n0→T.n2, 1 n0→n1, 2 n1→n0.
 */
export function motorwayFixture(overrides: { shortcutLength?: number } = {}): FixtureTile[] {
  const road = { classification: 0, forwardAccess: 0x7ff, reverseAccess: 0, sign: true };
  return [
    {
      level: 0,
      tile: T,
      transitions: 3,
      nodes: [
        [
          {
            ...road,
            endNode: at(U, 1),
            length: overrides.shortcutLength ?? 10_000,
            speed: 100,
            shortcutMask: 1,
            isShortcut: true,
          },
          { ...road, endNode: at(T, 1), length: 1000, speed: 100, supersededMask: 1 },
        ],
        [
          { ...road, endNode: at(T, 0), length: 1000, speed: 100 },
          { endNode: at(T, 3), length: 500, speed: 50, classification: 3, forwardAccess: 0x7ff },
          { ...road, endNode: at(T, 2), length: 2000, speed: 120 },
        ],
        [
          { ...road, endNode: at(T, 1), length: 2000, speed: 120 },
          { ...road, endNode: at(U, 0), length: 3000, speed: 80 },
        ],
        [{ endNode: at(T, 1), length: 500, speed: 50, classification: 3, forwardAccess: 0x7ff }],
      ],
    },
    {
      level: 0,
      tile: U,
      nodes: [
        [
          { ...road, endNode: at(T, 2), length: 3000, speed: 80 },
          { ...road, endNode: at(U, 1), length: 4000, speed: 130 },
        ],
        [{ ...road, endNode: at(U, 0), length: 4000, speed: 130 }],
      ],
    },
  ];
}

export const MOTORWAY = {
  shortcut: at(T, 0),
  parts: [
    { ...at(T, 1), length: 1000, speed: 100 },
    { ...at(T, 4), length: 2000, speed: 120 },
    { ...at(T, 6), length: 3000, speed: 80 },
    { ...at(U, 1), length: 4000, speed: 130 },
  ],
  tiles: { T, U },
};
