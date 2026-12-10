import { closeSync, type Dirent, fstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

/**
 * Reads the fixed-size head of Valhalla's loose graph tiles (`<tile_dir>/
 * <level>/…/<id>.gph`): the header, the nodes, the node transitions and the
 * directed edges. Everything after them (edge info, names, signs, bins) is
 * variable-sized and never read here.
 *
 * Layout from Valhalla 3.9.1, the version `services/valhalla/service.json`
 * pins (`valhalla/baldr/graphtileheader.h`, `nodeinfo.h`, `nodetransition.h`,
 * `directededge.h`, `src/baldr/graphtile.cc`), checked against tiles that
 * release built:
 * - `GraphTileHeader`, 272 bytes. Byte 0: `graphid` in bits 0-45 of a u64
 *   (tile base id, index 0). Byte 16: the 16-character version string.
 *   Byte 40: a u64 with `nodecount` in bits 0-20 and `directededgecount` in
 *   bits 21-41. Byte 48: a u32 with `transitioncount` in bits 0-21.
 * - `nodecount` `NodeInfo` records of 32 bytes. Second u64: `edge_index` in
 *   bits 0-20, `edge_count` in bits 21-27. A node's outbound edges are that
 *   contiguous range of the tile's directed edges.
 * - `transitioncount` `NodeTransition` records of 8 bytes.
 * - `directededgecount` `DirectedEdge` records of 48 bytes, fields as
 *   {@link GraphTile.edge} reads them.
 */

const HEADER_SIZE = 272;
const NODE_SIZE = 32;
const TRANSITION_SIZE = 8;
const EDGE_SIZE = 48;
/** The tile format generation this reader knows; Valhalla stores its own version string in each tile. */
const SUPPORTED_TILE_MAJOR = "3";

/** Hard-coded compile-time hierarchy tile sizes (degrees) Valhalla ships with. */
const TILE_SIZE_DEGREES_BY_LEVEL: Record<number, number> = { 0: 4, 1: 1, 2: 0.25 };

function tileCountForLevel(level: number): number {
  const size = TILE_SIZE_DEGREES_BY_LEVEL[level];
  if (size === undefined) {
    throw new Error(`Unknown Valhalla hierarchy level ${level}`);
  }
  return (360 / size) * (180 / size);
}

/**
 * Valhalla's `FileSuffix` for a tile: zero-pad `tileid` to a width equal to
 * the base-10 digit count of `(tileCount - 1)` for that level, rounded UP to
 * the nearest multiple of 3, then insert `/` every 3 digits. VALIDATED
 * against real staging tiles: `(0,3198)->"0/003/198"`, `(1,51313)->
 * "1/051/313"`, `(2,820133)->"2/000/820/133"`.
 */
export function tileSuffix(level: number, tileid: number): string {
  const maxId = tileCountForLevel(level) - 1;
  const digitCount = String(maxId).length;
  const width = Math.ceil(digitCount / 3) * 3;
  const padded = String(tileid).padStart(width, "0");
  const groups: string[] = [];
  for (let i = 0; i < padded.length; i += 3) groups.push(padded.slice(i, i + 3));
  return `${level}/${groups.join("/")}`;
}

/** A node or directed edge by hierarchy level, tile and index within the tile. */
export interface GraphIdParts {
  level: number;
  tile: number;
  index: number;
}

/** The fields of one `DirectedEdge` that shortcut recovery compares or reports. */
export interface GraphEdge {
  endNode: GraphIdParts;
  /** Length in metres. */
  length: number;
  /** The edge's own speed in km/h, as costing falls back to it. */
  speed: number;
  forwardAccess: number;
  reverseAccess: number;
  use: number;
  classification: number;
  surface: number;
  sign: boolean;
  roundabout: boolean;
  link: boolean;
  toll: boolean;
  destOnly: boolean;
  destOnlyHgv: boolean;
  /** Mask naming this shortcut among those leaving its node; 0 on a regular edge. */
  shortcutMask: number;
  /** Mask of the shortcuts leaving the same node that replace this regular edge. */
  supersededMask: number;
  isShortcut: boolean;
}

/** The low 53 bits are enough for every field read below; the split avoids BigInt per record. */
function bits(lo: number, hi: number, from: number, width: number): number {
  if (from >= 32) return (hi >>> (from - 32)) & (2 ** width - 1);
  if (from + width <= 32) return (lo >>> from) & (2 ** width - 1);
  const lowWidth = 32 - from;
  return (lo >>> from) | ((hi & (2 ** (width - lowWidth) - 1)) << lowWidth);
}

function graphIdParts(lo: number, hi: number): GraphIdParts {
  return {
    level: bits(lo, hi, 0, 3),
    tile: bits(lo, hi, 3, 22),
    // Bits 25-45: seven from the low word, fourteen from the high one.
    index: (lo >>> 25) | ((hi & 0x3fff) << 7),
  };
}

/** One tile's nodes and directed edges. */
export class GraphTile {
  readonly level: number;
  readonly tile: number;
  readonly nodeCount: number;
  readonly edgeCount: number;
  private readonly nodesOffset: number;
  private readonly edgesOffset: number;

  /** `head` holds the tile from byte 0 through the end of its directed edges. */
  private constructor(
    private readonly head: Buffer,
    counts: { nodeCount: number; edgeCount: number; transitionCount: number },
  ) {
    const id = graphIdParts(head.readUInt32LE(0), head.readUInt32LE(4));
    this.level = id.level;
    this.tile = id.tile;
    this.nodeCount = counts.nodeCount;
    this.edgeCount = counts.edgeCount;
    this.nodesOffset = HEADER_SIZE;
    this.edgesOffset =
      HEADER_SIZE + counts.nodeCount * NODE_SIZE + counts.transitionCount * TRANSITION_SIZE;
  }

  /** Bytes this tile keeps in memory. */
  get byteLength(): number {
    return this.head.length;
  }

  /**
   * Reads the tile at `path`. Throws when the file is not a tile of the
   * supported format generation or is shorter than its own record counts say:
   * a reader that guessed past either would recover wrong edges.
   */
  static read(path: string): GraphTile {
    const fd = openSync(path, "r");
    try {
      const fileSize = fstatSync(fd).size;
      const header = Buffer.alloc(HEADER_SIZE);
      if (readSync(fd, header, 0, HEADER_SIZE, 0) !== HEADER_SIZE)
        throw new Error(`Graph tile ${path} is shorter than its header`);
      const version = header.toString("latin1", 16, 32).replace(/\0.*$/s, "");
      if (version.split(".")[0] !== SUPPORTED_TILE_MAJOR)
        throw new Error(`Graph tile ${path} has unsupported version "${version}"`);
      const countsLo = header.readUInt32LE(40);
      const countsHi = header.readUInt32LE(44);
      const nodeCount = bits(countsLo, countsHi, 0, 21);
      const edgeCount = bits(countsLo, countsHi, 21, 21);
      const transitionCount = header.readUInt32LE(48) & 0x3fffff;
      const headSize =
        HEADER_SIZE +
        nodeCount * NODE_SIZE +
        transitionCount * TRANSITION_SIZE +
        edgeCount * EDGE_SIZE;
      if (headSize > fileSize) throw new Error(`Graph tile ${path} is truncated`);
      const head = Buffer.allocUnsafe(headSize);
      header.copy(head, 0);
      let position = HEADER_SIZE;
      while (position < headSize) {
        const read = readSync(fd, head, position, headSize - position, position);
        if (read <= 0) throw new Error(`Graph tile ${path} is truncated`);
        position += read;
      }
      return new GraphTile(head, { nodeCount, edgeCount, transitionCount });
    } finally {
      closeSync(fd);
    }
  }

  /** The contiguous range of directed edges leaving node `index`. */
  nodeEdges(index: number): { first: number; count: number } {
    if (index < 0 || index >= this.nodeCount) throw new Error("Graph node index out of range");
    const word = this.head.readUInt32LE(this.nodesOffset + index * NODE_SIZE + 8);
    return { first: word & 0x1fffff, count: (word >>> 21) & 0x7f };
  }

  /**
   * The node whose outbound range contains directed edge `edgeIndex`: its
   * begin node. Nodes are stored in the order of their edge ranges.
   */
  beginNodeOf(edgeIndex: number): number {
    let low = 0;
    let high = this.nodeCount - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const { first, count } = this.nodeEdges(mid);
      if (edgeIndex < first) high = mid - 1;
      else if (edgeIndex >= first + count) low = mid + 1;
      else return mid;
    }
    throw new Error("Directed edge belongs to no node of its tile");
  }

  /** Whether directed edge `index` is a shortcut, without decoding the rest of it. */
  isShortcut(index: number): boolean {
    if (index < 0 || index >= this.edgeCount) throw new Error("Directed edge index out of range");
    return ((this.head.readUInt32LE(this.edgesOffset + index * EDGE_SIZE + 44) >>> 28) & 1) === 1;
  }

  edge(index: number): GraphEdge {
    if (index < 0 || index >= this.edgeCount) throw new Error("Directed edge index out of range");
    const at = this.edgesOffset + index * EDGE_SIZE;
    const head = this.head;
    const w0lo = head.readUInt32LE(at);
    const w0hi = head.readUInt32LE(at + 4);
    const w1hi = head.readUInt32LE(at + 12);
    const w2lo = head.readUInt32LE(at + 16);
    const w2hi = head.readUInt32LE(at + 20);
    const w3lo = head.readUInt32LE(at + 24);
    const w3hi = head.readUInt32LE(at + 28);
    const w4hi = head.readUInt32LE(at + 36);
    const tail = head.readUInt32LE(at + 44);
    return {
      endNode: graphIdParts(w0lo, w0hi),
      length: w4hi & 0xffffff,
      speed: w2lo & 0xff,
      forwardAccess: w3lo & 0xfff,
      reverseAccess: (w3lo >>> 12) & 0xfff,
      use: (w2hi >>> 8) & 0x3f,
      classification: (w2hi >>> 22) & 0x7,
      surface: (w2hi >>> 25) & 0x7,
      toll: ((w2hi >>> 28) & 1) === 1,
      roundabout: ((w2hi >>> 29) & 1) === 1,
      sign: ((w3hi >>> 15) & 1) === 1,
      destOnly: ((w1hi >>> 30) & 1) === 1,
      destOnlyHgv: ((w3hi >>> 28) & 1) === 1,
      shortcutMask: (tail >>> 14) & 0x7f,
      supersededMask: (tail >>> 21) & 0x7f,
      isShortcut: ((tail >>> 28) & 1) === 1,
      link: tail >>> 31 === 1,
    };
  }
}

/** Reads tiles on demand; `undefined` for a tile the graph does not contain. */
export interface GraphTileSource {
  tile(level: number, tile: number): GraphTile | undefined;
}

/**
 * Loose tiles of one `mjolnir.tile_dir`, with the most recently used kept in
 * memory up to `cacheBytes`. A highway-level tile of a dense country holds
 * tens of megabytes of nodes and edges, and a walk along a shortcut only ever
 * needs its own tile and a neighbour, so a small cache is enough.
 */
export function openGraphTiles(tileDir: string, cacheBytes = 256 * 1024 * 1024): GraphTileSource {
  const cache = new Map<string, GraphTile | undefined>();
  let cached = 0;
  return {
    tile(level, tile) {
      const key = `${level}/${tile}`;
      if (cache.has(key)) {
        const hit = cache.get(key);
        cache.delete(key);
        cache.set(key, hit);
        return hit;
      }
      let loaded: GraphTile | undefined;
      try {
        loaded = GraphTile.read(join(tileDir, `${tileSuffix(level, tile)}.gph`));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      if (loaded && (loaded.level !== level || loaded.tile !== tile))
        throw new Error(`Graph tile ${key} names another tile in its header`);
      cache.set(key, loaded);
      cached += loaded?.byteLength ?? 0;
      for (const [oldKey, old] of cache) {
        if (cached <= cacheBytes || oldKey === key) break;
        cache.delete(oldKey);
        cached -= old?.byteLength ?? 0;
      }
      return loaded;
    },
  };
}

/** Tile ids present under `<tileDir>/<level>`, in ascending order. */
export function listGraphTiles(tileDir: string, level: number): number[] {
  const ids: number[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && /^\d{3}$/.test(entry.name)) {
        walk(join(dir, entry.name), prefix + entry.name);
      } else if (entry.isFile()) {
        const match = /^(\d{3})\.gph$/.exec(entry.name);
        if (match) ids.push(Number(prefix + match[1]));
      }
    }
  };
  walk(join(tileDir, String(level)), "");
  return ids.sort((a, b) => a - b);
}
