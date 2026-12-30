import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  writeSync,
} from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { envString } from "@openmapx/core/server-env";
import { atomicWriteFile } from "../../utils/atomic-write.js";
import { type EdgeOverride, edgeKey } from "./conditions-to-edges.js";
import { recordTrafficGraphSuccess, trafficEvidencePath } from "./evidence.js";
import { readTrafficGraphGeneration } from "./graph-generation.js";
import { SPEED_CSV_HEADER } from "./road-conditions-documents.js";
import {
  mayLieUnderShortcut,
  type ShortcutEdges,
  type ShortcutPart,
  shortcutLiveValue,
} from "./shortcut-edges.js";
import type { TracedEdge } from "./span-edges.js";
import type { SpeedContribution, SpeedCoverage } from "./speed-coverage.js";
import { parseSpeedCsv } from "./speed-rows.js";
import {
  encodeClosedTrafficSpeed,
  encodeTrafficSpeed,
  type MeasuredSpeed,
  measuredSpeed,
  representableTrafficSpeed,
  type SpeedPiece,
} from "./traffic-speed.js";
import type { WayEdge } from "./ways-to-edges.js";

/**
 * Writes live OpenConditions speed feed values directly into a running
 * Valhalla `traffic.tar` extract: the binary layout below is VALIDATED
 * against a real Valhalla 3.7.0 output (staging round-trip, 2026-07-09).
 *
 * Layout:
 * - The tar's first member is `index.bin`: packed 16-byte little-endian
 *   entries `{ u64 offset, u32 tile_id, u32 size }`. `offset` is the
 *   member's tar DATA offset (not the header offset, no +512 needed).
 *   `tile_id` is the tile's BASE GraphId, `(tileid << 3) | level`. `size` is
 *   the tile member's data length, so `(size - 32) / 8` is that tile's
 *   `directed_edge_count` (matches the header's own count: validated).
 * - Each tile member's data is a 32-byte `TrafficTileHeader` (`tile_id u64,
 *   last_update u64, directed_edge_count u32, traffic_tile_version u32,
 *   spare u32x2`) followed by `directed_edge_count` 8-byte `TrafficSpeed`
 *   records (see `traffic-speed.ts`).
 * - A given edge's record byte offset is `tile_data_offset + 32 + 8 *
 *   edge_index`: confirmed by a real round-trip write/read on staging.
 */

const USTAR_HEADER_SIZE = 512;
const USTAR_SIZE_FIELD_OFFSET = 124;
const USTAR_SIZE_FIELD_LENGTH = 12;
const INDEX_BIN_ENTRY_SIZE = 16;
const TRAFFIC_TILE_HEADER_SIZE = 32;
// `last_update` (u64) follows `tile_id` (u64): offset 8, NOT 16. Offset 16 is
// `directed_edge_count`; an 8-byte write there corrupts the count (and the
// version u32 after it) so Valhalla reads a garbage edge count and discards the
// whole traffic tile: silently dropping every live speed in it.
const TRAFFIC_TILE_LAST_UPDATE_OFFSET = 8;
const TRAFFIC_SPEED_RECORD_SIZE = 8;
/** Max untouched-edge gap (32 KiB) to coalesce inside one tile read-modify-write batch. */
const TILE_BATCH_MAX_GAP_RECORDS = 4096;
/** Max batch buffer size (1 MiB, matching the `clearAll` recovery chunk size). */
const TILE_BATCH_MAX_RECORDS = 131_072;
const CLEAR_ALL_CHUNK_BYTES = 1024 * 1024;
const GRAPH_GENERATION_HASH_CHUNK_CHARS = 32_768;
const MAX_NUMERIC_LEVEL = 7;
const MAX_NUMERIC_TILE_ID = 0x1fffffff;
const CLOSED_SHORTCUT_VALUE: { closed: true } = { closed: true };

const MAX_ENCODED_SPEED_BUCKET = 126;
const CLEARED_SPEED_RECORD = encodeTrafficSpeed(null);
const CLOSED_SPEED_RECORD = encodeClosedTrafficSpeed();
const speedRecordCache: Array<Buffer | undefined> = new Array(MAX_ENCODED_SPEED_BUCKET + 1);

function cachedTrafficSpeedRecord(kph: number | null): Buffer {
  if (kph === null || !Number.isFinite(kph) || kph < 2) return CLEARED_SPEED_RECORD;
  const bucket = Math.min(Math.floor(kph / 2), MAX_ENCODED_SPEED_BUCKET);
  let cached = speedRecordCache[bucket];
  if (cached === undefined) {
    cached = encodeTrafficSpeed(bucket * 2);
    speedRecordCache[bucket] = cached;
  }
  return cached;
}

interface TileRecordUpdate {
  index: number;
  record: Buffer;
}

function readFullSync(fd: number, buf: Buffer, length: number, position: number): void {
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buf, offset, length - offset, position + offset);
    if (n <= 0) throw new Error("Truncated traffic records during batched update");
    offset += n;
  }
}

function writeFullSync(fd: number, buf: Buffer, length: number, position: number): void {
  let offset = 0;
  while (offset < length) {
    const n = writeSync(fd, buf, offset, length - offset, position + offset);
    if (n <= 0) throw new Error("Short write to traffic tar");
    offset += n;
  }
}

/**
 * Flushes per-tile record updates into `fd`, coalescing nearby edge writes
 * within each tile into bounded read-modify-write chunks (up to 1 MiB).
 * Single-edge updates write 8 bytes directly with zero read overhead, and
 * fully contiguous spans skip the read entirely. Never touches tile headers.
 */
function flushTileRecordUpdates(fd: number, updatesByTile: Map<number, TileRecordUpdate[]>): void {
  if (updatesByTile.size === 0) return;

  const tileOffsets = [...updatesByTile.keys()].sort((a, b) => a - b);
  let scratch = Buffer.alloc(0);

  for (const dataOffset of tileOffsets) {
    const updates = updatesByTile.get(dataOffset);
    if (!updates || updates.length === 0) continue;

    const recordsBase = dataOffset + TRAFFIC_TILE_HEADER_SIZE;
    if (updates.length === 1) {
      const only = updates[0] as TileRecordUpdate;
      writeFullSync(
        fd,
        only.record,
        TRAFFIC_SPEED_RECORD_SIZE,
        recordsBase + only.index * TRAFFIC_SPEED_RECORD_SIZE,
      );
      continue;
    }

    updates.sort((a, b) => a.index - b.index);

    let i = 0;
    while (i < updates.length) {
      const first = updates[i] as TileRecordUpdate;
      const startIndex = first.index;
      let endIndex = startIndex;
      let j = i + 1;
      while (j < updates.length) {
        const nextIndex = (updates[j] as TileRecordUpdate).index;
        const gap = nextIndex - endIndex - 1;
        const nextSpan = nextIndex - startIndex + 1;
        if (gap > TILE_BATCH_MAX_GAP_RECORDS || nextSpan > TILE_BATCH_MAX_RECORDS) break;
        endIndex = nextIndex;
        j++;
      }

      const countInRun = j - i;
      const fileOffset = recordsBase + startIndex * TRAFFIC_SPEED_RECORD_SIZE;
      if (countInRun === 1) {
        writeFullSync(fd, first.record, TRAFFIC_SPEED_RECORD_SIZE, fileOffset);
      } else {
        const spanRecords = endIndex - startIndex + 1;
        const spanBytes = spanRecords * TRAFFIC_SPEED_RECORD_SIZE;
        if (scratch.length < spanBytes) scratch = Buffer.allocUnsafe(spanBytes);
        if (countInRun < spanRecords) {
          readFullSync(fd, scratch, spanBytes, fileOffset);
        }
        for (let k = i; k < j; k++) {
          const update = updates[k] as TileRecordUpdate;
          update.record.copy(scratch, (update.index - startIndex) * TRAFFIC_SPEED_RECORD_SIZE);
        }
        writeFullSync(fd, scratch, spanBytes, fileOffset);
      }
      i = j;
    }
  }
}

/**
 * Longest lease one write may grant. Valhalla's watchdog stops the engine when
 * a lease with live effects lapses, so it must outlast the two-minute write
 * cadence plus a cycle's own work, with room for one cycle that fails. The
 * watchdog enforces the same bound.
 */
export const TRAFFIC_LEASE_MAX_MS = 300_000;

interface TrafficLogger {
  warn: (msg: string, extra?: Record<string, unknown>) => void;
}

export interface WriteLiveTrafficDeps {
  /** Path to the Valhalla `traffic.tar` extract, as seen by this process. */
  tarPath: string;
  /** Earliest source, policy or observation deadline; also capped to the longest lease. */
  validUntil?: string;
  graphGeneration?: string;
  /** Identifies this publication to the engine-owned response attestation. */
  writeId?: string;
  engineBootId?: string;
  /** Epoch captured before trace resolution; rechecked under the writer lock. */
  expectedGraphGeneration?: string;
  /** Speed CSV with directed bounds and clipped shapes. */
  csv: string;
  /** Verified directed edges and endpoint fractions, keyed by the clipped geometry. */
  speedEdges?: Map<string, TracedEdge[]>;
  waysToEdges: Map<number, WayEdge[]>;
  /**
   * Per-directed-edge closures and speed caps from bound road conditions,
   * keyed by `edgeKey` (`level:tile:index`). Merged ON TOP of the live speeds:
   * a closure outranks any speed, a cap yields `min(live, cap)`. A closure is
   * written even when the CSV has no row for its edge; a cap is not, because
   * it only lowers a measured speed (routing's live-speed coverage relies on
   * that). Written override edges join the staleness set, so a lifted closure
   * reverts next cycle.
   */
  overrides?: Map<string, EdgeOverride & { edge: WayEdge }>;
  /**
   * The shortcut edges above the edges this cycle may write, each with the
   * regular edges it replaces. Valhalla's bidirectional search and its matrix
   * travel a shortcut instead of those edges and read the shortcut's own
   * record, so every shortcut with a closed or measured edge beneath it gets a
   * record derived from them (see `shortcutLiveValue`).
   *
   * `null` says the shortcuts are unknown, because no index matches the
   * way→edge map. No shortcut is written then, and a closed edge on a level
   * that has shortcuts is written but not credited: nothing shows that a
   * search travelling a shortcut would be turned away from it.
   */
  shortcuts?: readonly ShortcutEdges[] | null;
  /**
   * Optional immutable cache key identifying `waysToEdges` and `shortcuts`.
   * When provided and unchanged across consecutive worker writes with the same
   * object references, the worker client reuses the worker's copy instead of
   * structured-cloning both maps again.
   */
  graphDataKey?: string;
  /** Where the write-state (successfully-written edge identities) is persisted. Defaults under `DATA_DIR`. */
  statePath?: string;
  /** Versioned dashboard evidence path. Defaults beside `statePath`. */
  evidencePath?: string;
  logger?: TrafficLogger;
}

export interface WriteLiveTrafficResult {
  /** Distinct stations, only when this feed carries response-local attribution. */
  speedCoverage?: SpeedCoverage;
  /**
   * Number of `TrafficSpeed` records actually written this cycle for regular
   * edges: one per edge, so an edge carrying both a CSV speed and an override
   * counts once. Shortcut records are counted in `shortcutEdges`.
   */
  written: number;
  /** Rows matching at least one directed edge, including trace coverage for partial links. */
  matched: number;
  /** Total CSV data rows (every non-blank line after the header, malformed included). */
  total: number;
  /**
   * Edges (from the CSV or from `overrides`) skipped because `edge.index` fell
   * outside the tile's `directed_edge_count`: a stale `waysToEdges` relative
   * to a freshly rebuilt `traffic.tar`. Never written; surfaced so the
   * extract-guard cron knows to rebuild.
   */
  outOfBounds: number;
  /** Records written as CLOSED because an override closed that edge. */
  closedEdges: number;
  /**
   * Records written with a speed cap override in force. Counts the cap being
   * applied to the edge, including when the live speed was already below it.
   */
  cappedEdges: number;
  /**
   * Shortcut records written from the regular edges beneath them, closed ones
   * included. Optional, like `closedShortcuts`, so a stand-in writer that knows
   * no shortcuts needs neither.
   */
  shortcutEdges?: number;
  /** Of those, the shortcuts written as CLOSED because an edge beneath them is closed. */
  closedShortcuts?: number;
  /**
   * Override edges that could NOT be applied because their tile is absent from
   * this tar or their index is out of range: a closure that silently does
   * nothing is exactly what an operator needs to see. Kept separate from
   * `outOfBounds` (the tar/way-map version-mismatch signal): a missing tile is
   * an expected way-vintage gap, not a mismatch. An out-of-range override edge
   * therefore increments BOTH counters. A shortcut above a closed edge whose
   * own record could not be written as closed counts here as well: the closure
   * then does not hold for a search that travels the shortcut.
   */
  overridesUnresolved: number;
  /**
   * Sorted observation ids whose EVERY override edge was written this cycle.
   * One unresolved edge (see `overridesUnresolved`) removes the observation
   * from this list, even when its other edges were written: the consumer drops
   * ALL of an event's per-request exclusions once it sees the id here, so a
   * partially-applied event must not appear: the graph would be closed on
   * some of its edges and wide open on the rest, with nothing excluding them.
   * The same holds for a closed edge whose shortcut record was not written,
   * and for one that may lie under a shortcut while the shortcuts are unknown.
   */
  appliedObservationIds: string[];
}

/** One index.bin entry: where a tile's data lives and how many records it has. */
interface TileEntry {
  dataOffset: number;
  directedEdgeCount: number;
}

/**
 * A tar-STABLE edge identifier: the graph coordinates of one directed edge.
 * The state file persists these (NOT absolute byte offsets), because a
 * `traffic.tar` rebuild shifts every tile's offset/size while `{level, tile,
 * index}` still names the same edge. Persisting offsets would let the clear
 * path zero a stale offset into an adjacent tile's header or past EOF in the
 * live mmapped file after a rebuild; persisting identity lets the clear path
 * re-resolve + bounds-check against the CURRENT index.bin instead.
 */
interface EdgeIdentity {
  level: number;
  tile: number;
  index: number;
}

/** A resolved, in-bounds write target plus the identity that produced it. */
interface ResolvedOffset {
  recordOffset: number;
  dataOffset: number;
  identity: EdgeIdentity;
}

type Piece = SpeedPiece & { contribution?: SpeedContribution };

/** One edge's merged outcome for this cycle: the live speed after overrides. */
interface PlannedWrite {
  /** Survives only while the measured speed determines this regular edge. */
  contribution?: SpeedContribution;
  measured?: MeasuredSpeed<Piece>;
  offset: ResolvedOffset;
  /** Speed to encode; `null` writes the "unknown" sentinel. Ignored when `closed`. */
  kph: number | null;
  closed: boolean;
  /** A speed cap override applied to this edge (for reporting only). */
  capped: boolean;
  /**
   * The observation whose override determined this record, or `null` for a
   * plain CSV speed. Only set once the edge resolved in-bounds, so it reports
   * what actually reached the tar.
   */
  observationId: string | null;
  contributorIds: string[];
  /** A shortcut record, derived from the regular edges beneath it. */
  shortcut?: true;
  partialShortcut?: boolean;
}

function numericTileKey(level: number, tile: number): number {
  if (
    level >= 0 &&
    level <= MAX_NUMERIC_LEVEL &&
    tile >= 0 &&
    tile <= MAX_NUMERIC_TILE_ID &&
    Number.isInteger(level) &&
    Number.isInteger(tile)
  ) {
    return tile * 8 + level;
  }
  return -1;
}

class EdgeMap<T> {
  readonly byTile = new Map<number, Map<number, T>>();
  private overflow: Map<string, T> | null = null;

  get(id: EdgeIdentity): T | undefined {
    const tileKey = numericTileKey(id.level, id.tile);
    if (tileKey >= 0 && Number.isSafeInteger(id.index)) {
      return this.byTile.get(tileKey)?.get(id.index);
    }
    return this.overflow?.get(edgeKey(id));
  }

  getOverflow(id: EdgeIdentity): T | undefined {
    return this.overflow?.get(edgeKey(id));
  }

  has(id: EdgeIdentity): boolean {
    const tileKey = numericTileKey(id.level, id.tile);
    if (tileKey >= 0 && Number.isSafeInteger(id.index)) {
      return this.byTile.get(tileKey)?.has(id.index) ?? false;
    }
    return this.overflow?.has(edgeKey(id)) ?? false;
  }

  set(id: EdgeIdentity, value: T): void {
    const tileKey = numericTileKey(id.level, id.tile);
    if (tileKey >= 0 && Number.isSafeInteger(id.index)) {
      let tileMap = this.byTile.get(tileKey);
      if (tileMap === undefined) {
        tileMap = new Map<number, T>();
        this.byTile.set(tileKey, tileMap);
      }
      tileMap.set(id.index, value);
      return;
    }
    if (this.overflow === null) this.overflow = new Map<string, T>();
    this.overflow.set(edgeKey(id), value);
  }

  clear(): void {
    this.byTile.clear();
    this.overflow?.clear();
  }

  *values(): IterableIterator<T> {
    for (const tileMap of this.byTile.values()) {
      yield* tileMap.values();
    }
    if (this.overflow !== null) {
      yield* this.overflow.values();
    }
  }

  toArray(): T[] {
    const out: T[] = [];
    for (const tileMap of this.byTile.values()) {
      for (const value of tileMap.values()) out.push(value);
    }
    if (this.overflow !== null) {
      for (const value of this.overflow.values()) out.push(value);
    }
    return out;
  }
}

class EdgeSet {
  private readonly byTile = new Map<number, Set<number>>();
  private overflow: Set<string> | null = null;

  has(id: EdgeIdentity): boolean {
    const tileKey = numericTileKey(id.level, id.tile);
    if (tileKey >= 0 && Number.isSafeInteger(id.index)) {
      return this.byTile.get(tileKey)?.has(id.index) ?? false;
    }
    return this.overflow?.has(edgeKey(id)) ?? false;
  }

  add(id: EdgeIdentity): void {
    const tileKey = numericTileKey(id.level, id.tile);
    if (tileKey >= 0 && Number.isSafeInteger(id.index)) {
      let tileSet = this.byTile.get(tileKey);
      if (tileSet === undefined) {
        tileSet = new Set<number>();
        this.byTile.set(tileKey, tileSet);
      }
      tileSet.add(id.index);
      return;
    }
    if (this.overflow === null) this.overflow = new Set<string>();
    this.overflow.add(edgeKey(id));
  }
}

/**
 * Checks whether `breakpoint1` (bits 28..35 of a little-endian uint64
 * `TrafficSpeed` record) is non-zero using 32-bit integer arithmetic.
 *
 * @internal
 */
export function hasNonZeroBreakpoint1(view: DataView, offset: number): boolean {
  return (
    ((view.getUint32(offset, true) >>> 28) | ((view.getUint32(offset + 4, true) & 0x0f) << 4)) !== 0
  );
}

/**
 * Computes the SHA-256 digest of the tar file identity and parsed `index.bin`
 * entries by streaming the exact JSON representation in bounded chunks.
 * Produces the bit-for-bit identical digest as hashing the monolithic
 * `JSON.stringify` payload.
 *
 * @internal
 */
export function computeGraphGeneration(
  file: { dev: number; ino: number; birthtimeMs: number; size: number },
  declaredGeneration: string | undefined,
  idxMap: ReadonlyMap<number, TileEntry>,
): string {
  const hash = createHash("sha256");
  const prefix = JSON.stringify([
    file.dev,
    file.ino,
    file.birthtimeMs,
    file.size,
    declaredGeneration ?? null,
  ]);
  let chunk = `${prefix.slice(0, -1)},[`;
  let first = true;
  for (const [key, value] of idxMap) {
    chunk += first
      ? `["${key}",{"dataOffset":${value.dataOffset},"directedEdgeCount":${value.directedEdgeCount}}]`
      : `,["${key}",{"dataOffset":${value.dataOffset},"directedEdgeCount":${value.directedEdgeCount}}]`;
    first = false;
    if (chunk.length >= GRAPH_GENERATION_HASH_CHUNK_CHARS) {
      hash.update(chunk);
      chunk = "";
    }
  }
  hash.update(`${chunk}]]`);
  return hash.digest("hex");
}

/**
 * Resolves one edge identity to its write target through the CURRENT index
 * map. Returns `null` when the tile is absent from this tar (a way in our
 * spine that isn't in this Valhalla graph) or the index is out of range (a
 * stale way→edge map vs a freshly rebuilt tar): in either case the edge does
 * not exist here, so a write at that offset could land in an adjacent tile's
 * header or past EOF.
 *
 * `onOutOfBounds` fires ONLY for the in-tar-but-out-of-range case, which is
 * the version mismatch worth surfacing; a missing tile is expected in small
 * numbers and stays silent. The clear path passes no callback: for it, both
 * cases mean "already fresh-zero, nothing to clear".
 */
function resolveIdentityOffset(
  idxMap: Map<number, TileEntry>,
  id: EdgeIdentity,
  onOutOfBounds?: (id: EdgeIdentity, directedEdgeCount: number) => void,
): ResolvedOffset | null {
  const baseGraphId = numericTileKey(id.level, id.tile);
  // A level wider than three bits would alias a different tile in the tar.
  if (baseGraphId < 0) return null;
  const entry = idxMap.get(baseGraphId);
  if (entry === undefined) return null;
  if (!Number.isSafeInteger(id.index) || id.index < 0 || id.index >= entry.directedEdgeCount) {
    onOutOfBounds?.(id, entry.directedEdgeCount);
    return null;
  }
  return {
    recordOffset:
      entry.dataOffset + TRAFFIC_TILE_HEADER_SIZE + TRAFFIC_SPEED_RECORD_SIZE * id.index,
    dataOffset: entry.dataOffset,
    identity: { level: id.level, tile: id.tile, index: id.index },
  };
}

function defaultStatePath(): string {
  return join(envString("DATA_DIR", "/data"), "traffic", "live-state.json");
}

function readOctalField(buf: Buffer, offset: number, length: number): number {
  const raw = buf
    .toString("ascii", offset, offset + length)
    .replace(/\0/g, "")
    .trim();
  return raw ? Number.parseInt(raw, 8) : 0;
}

/**
 * Reads the first (index.bin) USTAR member and parses its packed 16-byte
 * entries into `baseGraphId -> { dataOffset, directedEdgeCount }`. The record
 * count is derived from the entry's `size` field (`(size - 32) / 8`): kept so
 * writes can be bounds-checked against the live tile before touching the file.
 */
function parseIndexBin(fd: number): Map<number, TileEntry> {
  const fileSize = fstatSync(fd).size;
  const header = Buffer.alloc(USTAR_HEADER_SIZE);
  if (
    readSync(fd, header, 0, header.length, 0) !== header.length ||
    header.toString("ascii", 0, 100).replace(/\0.*$/s, "") !== "index.bin"
  )
    throw new Error("Invalid traffic tar index header");
  const size = readOctalField(header, USTAR_SIZE_FIELD_OFFSET, USTAR_SIZE_FIELD_LENGTH);
  if (
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size % INDEX_BIN_ENTRY_SIZE !== 0 ||
    size > 64 * 1024 * 1024 ||
    size + USTAR_HEADER_SIZE > fileSize
  )
    throw new Error("Invalid traffic tar index size");
  const data = Buffer.allocUnsafe(size);
  if (readSync(fd, data, 0, size, USTAR_HEADER_SIZE) !== size)
    throw new Error("Truncated traffic tar index");
  const map = new Map<number, TileEntry>();
  const ranges: Array<[number, number]> = [];
  const minimumOffset =
    USTAR_HEADER_SIZE + Math.ceil(size / USTAR_HEADER_SIZE) * USTAR_HEADER_SIZE + USTAR_HEADER_SIZE;
  const tileHeader = Buffer.allocUnsafe(TRAFFIC_TILE_HEADER_SIZE);
  let sorted = true;
  let previousEnd = Number.NEGATIVE_INFINITY;
  for (let base = 0; base < size; base += INDEX_BIN_ENTRY_SIZE) {
    const offset = data.readUInt32LE(base + 4) * 0x100000000 + data.readUInt32LE(base);
    const tileId = data.readUInt32LE(base + 8);
    const memberSize = data.readUInt32LE(base + 12);
    if (
      !Number.isSafeInteger(offset) ||
      offset < minimumOffset ||
      offset % USTAR_HEADER_SIZE !== 0 ||
      memberSize < TRAFFIC_TILE_HEADER_SIZE ||
      (memberSize - TRAFFIC_TILE_HEADER_SIZE) % TRAFFIC_SPEED_RECORD_SIZE !== 0 ||
      offset + memberSize > fileSize ||
      map.has(tileId)
    )
      throw new Error("Invalid traffic tile bounds");
    const directedEdgeCount = (memberSize - TRAFFIC_TILE_HEADER_SIZE) / TRAFFIC_SPEED_RECORD_SIZE;
    if (
      readSync(fd, tileHeader, 0, TRAFFIC_TILE_HEADER_SIZE, offset) !== TRAFFIC_TILE_HEADER_SIZE ||
      tileHeader.readUInt32LE(0) !== tileId ||
      tileHeader.readUInt32LE(4) !== 0 ||
      tileHeader.readUInt32LE(16) !== directedEdgeCount ||
      tileHeader.readUInt32LE(20) !== 3
    )
      throw new Error("Invalid traffic tile header");
    const end = offset + memberSize;
    if (sorted) {
      if (offset < previousEnd) sorted = false;
      else previousEnd = end;
    }
    ranges.push([offset, end]);
    map.set(tileId, { dataOffset: offset, directedEdgeCount });
  }
  if (!sorted) {
    ranges.sort((a, b) => a[0] - b[0]);
    let endCursor = Number.NEGATIVE_INFINITY;
    for (const [start, end] of ranges) {
      if (start < endCursor) throw new Error("Overlapping traffic tiles");
      endCursor = end;
    }
  }
  return map;
}

async function loadPreviousIdentities(statePath: string): Promise<EdgeIdentity[] | null> {
  try {
    const raw = await readFile(statePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const identities: EdgeIdentity[] = [];
    for (const entry of parsed) {
      if (
        entry &&
        typeof entry === "object" &&
        Number.isFinite((entry as EdgeIdentity).level) &&
        Number.isFinite((entry as EdgeIdentity).tile) &&
        Number.isFinite((entry as EdgeIdentity).index)
      ) {
        const { level, tile, index } = entry as EdgeIdentity;
        identities.push({ level, tile, index });
      }
    }
    return identities;
  } catch {
    // Missing (first run) or corrupt (crash mid-write) state file: no known
    // set of previously-written edges to clear. A corrupt file can't be
    // trusted to tell us what's actually stale, so treat it as "nothing to
    // reconcile": this cycle's writes still land and become the new state.
    return null;
  }
}

async function saveIdentities(statePath: string, identities: EdgeIdentity[]): Promise<void> {
  await mkdir(dirname(statePath), { recursive: true });
  await atomicWriteFile(statePath, JSON.stringify(identities), {
    durability: "full",
    mode: 0o600,
  });
}

/**
 * Writes the current CSV's live speeds into `tarPath`'s traffic tiles, in
 * place on the same inode (never temp-file + rename: the Valhalla router
 * mmaps the tar once at startup and never re-opens it, so a rename would
 * leave it reading the dead inode forever). An 8-byte aligned `writeSync` at
 * a `recordOffset` has a rare torn-read window under concurrent readers that
 * self-heals on the next cycle; a guaranteed-untorn single-store write would
 * need an mmap (e.g. `mmap-io`): deferred to keep v1 free of a native dep.
 *
 * Bound road conditions arrive as `overrides` and are merged on top of the CSV
 * speeds per edge: a closure wins over any speed (written as a CLOSED record,
 * NOT as speed 0-via-`encodeTrafficSpeed`, and never as the no-data sentinel),
 * a cap yields `min(live, cap)`, and a cap on an edge with no live speed is
 * left unresolved: a current speed on an edge always rests on a measured one.
 * Override edges are ordinary writes in every other
 * respect (same bounds check, same identity set) so a lifted closure or an
 * expired cap is cleared by the staleness pass on the very next cycle. An
 * observation is credited in `appliedObservationIds` only when EVERY one of its
 * override edges survived that bounds check: a single unresolved edge
 * withdraws the whole observation, because the consumer treats the id as
 * "the graph has all of this event" and stops excluding any of it.
 *
 * The writer owns staleness: Valhalla never expires live speeds on its own.
 * Staleness is tracked by the set of tar-stable edge IDENTITIES (`{level,
 * tile, index}`) successfully written each cycle, persisted in the state file.
 * At cycle end, every previously-written identity NOT re-written this cycle is
 * RE-RESOLVED through the current index.bin (same bounds check as the write
 * path) and, if it still resolves in-bounds, zeroed (`encodeTrafficSpeed(null)`,
 * the "unknown" sentinel). This covers a row dropping out of the CSV, its way
 * being dropped from `waysToEdges`, and its tile vanishing, so no edge keeps a
 * stale live speed once we stop successfully writing it.
 *
 * Identities (not absolute offsets) are persisted precisely so the clear path
 * stays bounds-safe across a `traffic.tar` rebuild: a rebuild shifts every
 * tile's offset/size, so a persisted absolute offset could zero into an
 * adjacent tile's header or past EOF. Re-resolving identity against the CURRENT
 * index.bin either lands on the same edge's record or skips (tile gone / index
 * now out of range: the record is already fresh-zero in the rebuilt tar).
 *
 * A write is NEVER emitted at an offset past a tile's record region on either
 * path: an out-of-range edge index (a stale `waysToEdges` vs a just-rebuilt
 * tar) is skipped: on the write path it's surfaced via `outOfBounds`, on the
 * clear path it's silently skipped as already-fresh.
 */
async function writeLiveTrafficLocked(deps: WriteLiveTrafficDeps): Promise<WriteLiveTrafficResult> {
  if (existsSync(join(dirname(deps.tarPath), ".traffic-maintenance.json")))
    throw new Error("Traffic graph maintenance is in progress");
  const statePath = deps.statePath || defaultStatePath();
  const { rows, total, coverage } = parseSpeedCsv(deps.csv);

  const fd = openSync(deps.tarPath, "r+");
  try {
    const idxMap = parseIndexBin(fd);
    const file = fstatSync(fd);
    const graphGeneration = computeGraphGeneration(file, deps.graphGeneration, idxMap);
    let previousIdentities = await loadPreviousIdentities(statePath);
    let clearAll = false;
    try {
      const journal = await readJournal(statePath);
      if (journal === null) {
        // A legacy identity list, including a valid empty list, cannot prove
        // that the current tar contains no records written before journaling
        // was introduced. Absence of the journal therefore means the whole
        // extract is uncertain and must be reconciled.
        clearAll = true;
      } else {
        if (journal.graphGeneration !== graphGeneration || journal.uncertain === true)
          clearAll = true;
        else previousIdentities = journal.identities;
      }
    } catch {
      clearAll = true;
    }
    if (previousIdentities === null) {
      try {
        await readFile(statePath);
        clearAll = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        clearAll = true;
      }
    }
    const clearedRecord = CLEARED_SPEED_RECORD;

    let matched = 0;
    let written = 0;
    let outOfBounds = 0;
    let closedEdges = 0;
    let cappedEdges = 0;
    let overridesUnresolved = 0;
    let shortcutEdges = 0;
    let closedShortcuts = 0;
    const writtenObservationIds = new Set<string>();
    // Observations with at least one override edge that did NOT resolve. They
    // are subtracted from the written set at the end, so a partially-applied
    // event never claims the graph covers it.
    const unresolvedObservationIds = new Set<string>();
    // Keyed by identity so the reconciliation below can compare "written this
    // cycle" vs "previous" on tar-stable coordinates, never on byte offsets.
    const writtenIdentities = new EdgeMap<EdgeIdentity>();
    const touchedTileDataOffsets = new Set<number>();

    const noteOutOfBounds = (id: EdgeIdentity, directedEdgeCount: number): void => {
      outOfBounds++;
      deps.logger?.warn("traffic-live: edge index out of range, skipping write", {
        level: id.level,
        tile: id.tile,
        index: id.index,
        directedEdgeCount,
      });
    };

    // Everything to write is PLANNED per edge before a single byte moves, so an
    // edge that has both a live speed and an override resolves to exactly one
    // record: `planned` is keyed by the same `{level, tile, index}` coordinates
    // the state file persists, which is what lets the two sources merge instead
    // of racing.
    const planned = new EdgeMap<PlannedWrite>();
    const portions = new EdgeMap<{ offset: ResolvedOffset; pieces: Piece[] }>();

    for (const row of rows) {
      const edges = deps.waysToEdges.get(row.wayId);
      if (!edges || edges.length === 0) {
        if (row.contribution) row.contribution.miss = "missing_way";
        continue;
      }
      if (row.contribution)
        row.contribution.miss = row.partial ? "unverified_link" : "no_directed_edge";
      const forward = row.dir === "f";
      let covered: EdgeMap<TracedEdge> | undefined;
      if (row.partial) {
        const proof = deps.speedEdges?.get(row.partial.key);
        if (!proof?.length) continue;
        covered = new EdgeMap<TracedEdge>();
        for (const edge of proof) {
          if (edge.forward === forward) covered.set(edge, edge);
        }
      }

      // Intersect the trace with this way on the active graph. Count a row
      // once even when it covers several directed edges.
      let matchedRow = false;
      for (let i = 0; i < edges.length; i++) {
        const edge = edges[i] as WayEdge;
        const proof = covered?.get(edge);
        if (edge.forward !== forward || (covered && !proof)) continue;
        matchedRow = true;
        const offset = resolveIdentityOffset(idxMap, edge, noteOutOfBounds);
        if (offset === null) continue;
        if (row.contribution) row.contribution.resolved = true;
        if (proof?.portion) {
          if (row.currentKph === null) continue;
          let group = portions.get(edge);
          if (!group) {
            group = { offset, pieces: [] };
            portions.set(edge, group);
          }
          group.pieces.push({
            ...proof.portion,
            kph: row.currentKph,
            contribution: row.contribution,
          });
          continue;
        }
        planned.set(offset.identity, {
          offset,
          contribution: row.contribution,
          kph: row.currentKph,
          closed: false,
          capped: false,
          observationId: null,
          contributorIds: [],
        });
      }
      if (matchedRow) {
        matched++;
        if (row.contribution) row.contribution.miss = null;
      }
    }

    // A verified whole edge wins regardless of row order. Partial readings
    // are combined only with one another, never added on top of it.
    for (const { offset, pieces } of portions.values()) {
      if (planned.has(offset.identity)) continue;
      const measured = measuredSpeed(pieces);
      if (!measured) continue;
      planned.set(offset.identity, {
        offset,
        measured,
        kph: measured.kph,
        closed: false,
        capped: false,
        observationId: null,
        contributorIds: [],
      });
    }

    for (const override of deps.overrides?.values() ?? []) {
      const offset = resolveIdentityOffset(idxMap, override.edge, noteOutOfBounds);
      if (offset === null) {
        overridesUnresolved++;
        for (const id of override.contributorIds ?? [override.observationId])
          unresolvedObservationIds.add(id);
        continue;
      }
      const previous = planned.get(override.edge);
      if (override.closed) {
        // A closure outranks any live speed: the record becomes CLOSED, never
        // a (possibly very low) speed the costing would still route over.
        planned.set(override.edge, {
          offset,
          kph: null,
          closed: true,
          capped: false,
          observationId: override.observationId,
          contributorIds: [
            ...new Set([
              ...(previous?.contributorIds ?? []),
              ...(override.contributorIds ?? [override.observationId]),
            ]),
          ],
        });
        continue;
      }
      if (
        !previous?.closed &&
        (previous?.kph == null ||
          previous.kph < 2 ||
          !Number.isFinite(override.capKph) ||
          override.capKph < 2)
      ) {
        overridesUnresolved++;
        for (const id of override.contributorIds ?? [override.observationId])
          unresolvedObservationIds.add(id);
        continue;
      }
      if (previous?.measured) {
        // Cap individual measurements before combining them. A partial
        // live record cannot enforce a limit on the unmeasured remainder.
        const group = portions.get(override.edge);
        const capped = group && measuredSpeed(group.pieces, override.capKph);
        if (!capped || capped.covered < 255) {
          overridesUnresolved++;
          for (const id of override.contributorIds ?? [override.observationId])
            unresolvedObservationIds.add(id);
        }
        if (capped) {
          previous.measured = capped;
          previous.kph = capped.kph;
          previous.capped = true;
          previous.observationId = override.observationId;
          previous.contributorIds = override.contributorIds ?? [override.observationId];
        }
        continue;
      }
      // `closed` survives the merge so a cap can never revive an edge a closure
      // already took, without the writer having to trust the caller's map.
      const closed = previous?.closed ?? false;
      planned.set(override.edge, {
        offset,
        kph: previous?.kph != null ? Math.min(previous.kph, override.capKph) : override.capKph,
        closed,
        capped: !closed,
        contribution:
          !closed && previous?.kph != null && previous.kph <= override.capKph
            ? previous.contribution
            : undefined,
        // A cap that lost to an existing closure changed nothing on this edge,
        // so the closure's observation stays the one credited with the record.
        observationId: closed ? (previous?.observationId ?? null) : override.observationId,
        contributorIds: [
          ...new Set([
            ...(previous?.contributorIds ?? []),
            ...(override.contributorIds ?? [override.observationId]),
          ]),
        ],
      });
    }

    // Shortcut records come last, from the merged outcome of the regular edges
    // beneath them, so a closure or a cap reaches a shortcut the same cycle it
    // reaches its edges and leaves it the cycle it leaves them.
    const plannedByTile = planned.byTile;
    let lastTileKey = -1;
    let lastTileMap: Map<number, PlannedWrite> | undefined;
    const hitWrites: Array<PlannedWrite | undefined> = [];
    const hitIndices: number[] = [];
    const reusablePartState = { closed: false as const, kph: null as number | null, covered: 255 };
    let partCursor = 0;
    const readCachedPartState = () => {
      const below = hitWrites[partCursor++];
      if (below === undefined) return undefined;
      reusablePartState.kph = below.kph;
      reusablePartState.covered = below.measured?.covered ?? 255;
      return reusablePartState;
    };

    for (const shortcut of deps.shortcuts ?? []) {
      const parts = shortcut.parts;
      const partCount = parts.length;
      let anyHit = false;
      let hasClosedPart = false;
      let partialShortcut = false;
      let closing: Set<string> | null = null;

      for (let i = 0; i < partCount; i++) {
        const part = parts[i] as ShortcutPart;
        const tileKey = numericTileKey(part.level, part.tile);
        let below: PlannedWrite | undefined;
        if (tileKey >= 0 && Number.isSafeInteger(part.index)) {
          if (tileKey !== lastTileKey) {
            lastTileKey = tileKey;
            lastTileMap = plannedByTile.get(tileKey);
          }
          below = lastTileMap?.get(part.index);
        } else {
          below = planned.getOverflow(part);
        }
        if (below === undefined) continue;
        if (below.measured && below.measured.covered < 255) partialShortcut = true;
        anyHit = true;
        hitWrites[i] = below;
        hitIndices.push(i);
        if (below.closed) {
          hasClosedPart = true;
          // Every closed regular edge beneath the shortcut answers for its record,
          // and loses its credit when that record cannot be written as closed.
          if (!below.shortcut && below.contributorIds.length > 0) {
            if (closing === null) closing = new Set<string>();
            for (const id of below.contributorIds) closing.add(id);
          }
        }
      }

      if (!anyHit) continue;

      try {
        // An unrecovered shortcut gets no record: which edges it replaces is not
        // certain. Nor does one whose id is a way's edge: a shortcut never is,
        // so the index belongs to another graph and must not overwrite the edge.
        if (shortcut.unrecovered || planned.has(shortcut)) {
          if (closing !== null && closing.size > 0) {
            overridesUnresolved++;
            for (const id of closing) unresolvedObservationIds.add(id);
          }
          continue;
        }

        let value: { closed: true } | { closed: false; kph: number } | null;
        if (hasClosedPart) {
          value = CLOSED_SHORTCUT_VALUE;
        } else {
          partCursor = 0;
          value = shortcutLiveValue(shortcut, readCachedPartState);
        }
        if (value === null) continue;

        const offset = resolveIdentityOffset(idxMap, shortcut, noteOutOfBounds);
        if (offset === null) {
          if (value.closed && closing !== null && closing.size > 0) {
            overridesUnresolved++;
            for (const id of closing) unresolvedObservationIds.add(id);
          }
          continue;
        }

        planned.set(shortcut, {
          offset,
          kph: value.closed ? null : value.kph,
          closed: value.closed,
          capped: false,
          observationId: null,
          contributorIds: value.closed && closing !== null ? [...closing] : [],
          shortcut: true,
          partialShortcut,
        });
        lastTileKey = -1;
        lastTileMap = undefined;
      } finally {
        for (let k = 0; k < hitIndices.length; k++) {
          hitWrites[hitIndices[k] as number] = undefined;
        }
        hitIndices.length = 0;
      }
    }

    if (deps.shortcuts === null) {
      for (const edge of planned.values()) {
        if (!edge.closed || !mayLieUnderShortcut(edge.offset.identity.level)) continue;
        overridesUnresolved++;
        for (const id of edge.contributorIds) unresolvedObservationIds.add(id);
      }
    }

    const identities = new EdgeMap<EdgeIdentity>();
    if (previousIdentities !== null) {
      for (const id of previousIdentities) identities.set(id, id);
    }
    for (const { offset } of planned.values()) identities.set(offset.identity, offset.identity);
    const requestedDeadline =
      deps.validUntil === undefined
        ? Date.now() + TRAFFIC_LEASE_MAX_MS
        : Date.parse(deps.validUntil);
    if (!Number.isFinite(requestedDeadline)) throw new Error("Invalid traffic write deadline");
    const validUntil = Math.min(requestedDeadline, Date.now() + TRAFFIC_LEASE_MAX_MS);
    const journal: TrafficJournal = {
      schemaVersion: 1,
      graphGeneration,
      phase: "pending",
      writeId: deps.writeId ?? randomUUID(),
      routingGraphGeneration: deps.graphGeneration ?? null,
      engineBootId: deps.engineBootId ?? null,
      validUntil,
      identities: identities.toArray(),
      ...(clearAll ? { uncertain: true } : {}),
    };
    if (
      deps.expectedGraphGeneration &&
      (await readTrafficGraphGeneration(dirname(deps.tarPath))) !== deps.expectedGraphGeneration
    )
      throw new Error("Traffic graph changed during planning");
    await saveJournal(statePath, journal);
    if (clearAll) {
      // Unknown journal state: clear every current record in place, never guess
      // whether an old edge identity still names the same road after a rebuild.
      let maxRecordBytes = 0;
      for (const entry of idxMap.values()) {
        const recordBytes = entry.directedEdgeCount * TRAFFIC_SPEED_RECORD_SIZE;
        if (recordBytes > maxRecordBytes) maxRecordBytes = recordBytes;
      }
      if (maxRecordBytes > 0) {
        const scratch = Buffer.allocUnsafe(Math.min(CLEAR_ALL_CHUNK_BYTES, maxRecordBytes));
        const scratchView = new DataView(scratch.buffer, scratch.byteOffset, scratch.byteLength);
        for (const entry of idxMap.values()) {
          const start = entry.dataOffset + TRAFFIC_TILE_HEADER_SIZE;
          const end = start + entry.directedEdgeCount * TRAFFIC_SPEED_RECORD_SIZE;
          for (let offset = start; offset < end; offset += CLEAR_ALL_CHUNK_BYTES) {
            const chunkLen = Math.min(CLEAR_ALL_CHUNK_BYTES, end - offset);
            const block = chunkLen === scratch.length ? scratch : scratch.subarray(0, chunkLen);
            if (readSync(fd, block, 0, chunkLen, offset) !== chunkLen)
              throw new Error("Truncated traffic records during recovery");
            let changed = false;
            for (let i = 0; i < chunkLen; i += TRAFFIC_SPEED_RECORD_SIZE) {
              if (hasNonZeroBreakpoint1(scratchView, i)) {
                clearedRecord.copy(block, i);
                changed = true;
              }
            }
            if (changed) writeFullSync(fd, block, chunkLen, offset);
          }
        }
      }
    }
    if (validUntil <= Date.now()) planned.clear();
    // The engine reports a current speed even for a partly measured edge.
    // Bind these exceptions to the same committed write as the route proof.
    const partialEdgeIds: number[] = [];
    const updatesByTile = new Map<number, TileRecordUpdate[]>();
    const queueTileUpdate = (dataOffset: number, index: number, record: Buffer): void => {
      let tileUpdates = updatesByTile.get(dataOffset);
      if (tileUpdates === undefined) {
        tileUpdates = [];
        updatesByTile.set(dataOffset, tileUpdates);
      }
      tileUpdates.push({ index, record });
    };

    for (const {
      offset,
      kph,
      closed,
      capped,
      contributorIds,
      shortcut,
      contribution,
      measured,
      partialShortcut,
    } of planned.values()) {
      if (!closed && (partialShortcut || (measured && measured.covered < 255))) {
        const { index, tile, level } = offset.identity;
        partialEdgeIds.push(index * 2 ** 25 + tile * 8 + level);
      }
      const record = closed
        ? CLOSED_SPEED_RECORD
        : (measured?.record ?? cachedTrafficSpeedRecord(kph));
      queueTileUpdate(offset.dataOffset, offset.identity.index, record);
      if (shortcut) {
        shortcutEdges++;
        if (closed) closedShortcuts++;
      } else {
        written++;
        if (contribution && !closed && representableTrafficSpeed(kph) !== null)
          coverage?.appliedEdge(contribution);
        if (measured && coverage && !closed) {
          const seen = new Set<string>();
          for (const part of measured.contributors)
            if (part.contribution) coverage.appliedEdge(part.contribution, seen);
        }
        if (closed) closedEdges++;
        if (capped) cappedEdges++;
      }
      // Credited only once the full batched flush and fsync succeed below; an
      // error aborts the cycle before returning, and the unresolved set is
      // subtracted so a partly-written observation drops out entirely.
      for (const id of contributorIds) writtenObservationIds.add(id);
      writtenIdentities.set(offset.identity, offset.identity);
      touchedTileDataOffsets.add(offset.dataOffset);
    }

    // Staleness reconciliation: clear every edge we wrote LAST cycle that we
    // did NOT re-write THIS cycle. Each stale identity is RE-RESOLVED through
    // the current index.bin (with the write path's bounds check), so an edge
    // whose tile vanished or whose index is now out of range in a rebuilt tar
    // is safely skipped rather than zeroed at a now-invalid offset. A row that
    // stayed in the CSV but left `waysToEdges` still clears here, because its
    // identity re-resolves via idxMap directly, bypassing `waysToEdges`.
    if (previousIdentities !== null) {
      const staleSeen = new EdgeSet();
      for (const identity of previousIdentities) {
        if (writtenIdentities.has(identity) || staleSeen.has(identity)) continue;
        staleSeen.add(identity);
        const stale = resolveIdentityOffset(idxMap, identity);
        if (stale === null) continue;
        queueTileUpdate(stale.dataOffset, stale.identity.index, clearedRecord);
      }
    }

    flushTileRecordUpdates(fd, updatesByTile);

    // Stamp each touched tile's `last_update` (offset 8) with the current epoch
    // seconds so operators can see tile freshness, and, critically, so the
    // write lands on `last_update` rather than clobbering `directed_edge_count`
    // at offset 16.
    if (touchedTileDataOffsets.size > 0) {
      const nowBuf = Buffer.alloc(8);
      nowBuf.writeBigUInt64LE(BigInt(Math.floor(Date.now() / 1000)), 0);
      const sortedTouched = [...touchedTileDataOffsets].sort((a, b) => a - b);
      for (const dataOffset of sortedTouched) {
        writeFullSync(fd, nowBuf, 8, dataOffset + TRAFFIC_TILE_LAST_UPDATE_OFFSET);
      }
    }

    fsyncSync(fd);
    const committedIdentities = writtenIdentities.toArray();
    await saveIdentities(statePath, committedIdentities);
    await saveJournal(statePath, {
      ...journal,
      phase: "committed",
      identities: committedIdentities,
      ...(partialEdgeIds.length ? { partialEdgeIds } : {}),
      uncertain: false,
    });

    const result = {
      ...(coverage ? { speedCoverage: coverage.finish(total) } : {}),
      written,
      matched,
      total,
      outOfBounds,
      closedEdges,
      cappedEdges,
      shortcutEdges,
      closedShortcuts,
      overridesUnresolved,
      appliedObservationIds: [...writtenObservationIds]
        .filter((id) => !unresolvedObservationIds.has(id))
        .sort(),
    };
    try {
      await recordTrafficGraphSuccess(deps.evidencePath ?? trafficEvidencePath(statePath), {
        ...result,
        graphIdentity: deps.expectedGraphGeneration ?? null,
        validUntil: new Date(validUntil).toISOString(),
      });
    } catch (evidenceErr) {
      // The binary publication and runtime state are already durable. Evidence
      // is an observation sidecar; a filesystem failure must not make callers
      // fall back to an older applied-condition set or report the write as
      // failed after traffic.tar was changed.
      deps.logger?.warn("traffic-live: publication evidence write failed", {
        err: (evidenceErr as Error).message,
      });
    }
    return result;
  } finally {
    closeSync(fd);
  }
}

interface TrafficJournal {
  schemaVersion: 1;
  graphGeneration: string;
  writeId?: string;
  routingGraphGeneration?: string | null;
  engineBootId?: string | null;
  phase: "pending" | "committed";
  validUntil: number;
  identities: EdgeIdentity[];
  partialEdgeIds?: number[];
  uncertain?: boolean;
}

async function readJournal(statePath: string): Promise<TrafficJournal | null> {
  let raw: string;
  try {
    raw = await readFile(`${statePath}.journal.json`, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const value = JSON.parse(raw) as TrafficJournal;
  if (
    value.schemaVersion !== 1 ||
    !value.graphGeneration ||
    !["pending", "committed"].includes(value.phase) ||
    !Number.isFinite(value.validUntil) ||
    value.validUntil > Date.now() + TRAFFIC_LEASE_MAX_MS ||
    (value.uncertain !== undefined && typeof value.uncertain !== "boolean") ||
    !Array.isArray(value.identities) ||
    // Older writers could alias an invalid level to a real tile. Recover the whole tar
    // when an identity cannot be resolved safely under the current addressing rules.
    value.identities.some(
      (id) =>
        !id ||
        numericTileKey(id.level, id.tile) < 0 ||
        !Number.isSafeInteger(id.index) ||
        id.index < 0,
    )
  )
    throw new Error("Corrupt traffic journal");
  return value;
}

/** A later write within the clock's resolution could look the same. */
const JOURNAL_SETTLED_MS = 1_000;
/** The last settled journal that was found committed, by state path. */
const committedLeases = new Map<string, { version: string; validUntil: number }>();

/**
 * When the committed journal's lease ends, `null` without such a journal. The
 * supervisor asks every few seconds and the journal lists every written edge,
 * so an unchanged file is not parsed again. Needs the traffic lock.
 */
async function committedLeaseEnd(statePath: string): Promise<number | null> {
  const file = await stat(`${statePath}.journal.json`).catch(() => null);
  const version = file && [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(":");
  const known = committedLeases.get(statePath);
  if (known && known.version === version) return known.validUntil;
  const journal = await readJournal(statePath);
  if (journal?.phase !== "committed") return null;
  if (file && version && Date.now() - file.mtimeMs > JOURNAL_SETTLED_MS)
    committedLeases.set(statePath, { version, validUntil: journal.validUntil });
  return journal.validUntil;
}

async function saveJournal(statePath: string, journal: TrafficJournal): Promise<void> {
  await atomicWriteFile(`${statePath}.journal.json`, JSON.stringify(journal), {
    durability: "full",
    mode: 0o600,
    createParentDirectory: true,
  });
}

/** Bounded acquisition: the independent supervisor fences a hung owner. */
async function withTrafficLock<T>(statePath: string, work: () => Promise<T>): Promise<T> {
  const lock = `${statePath}.lock`;
  await mkdir(dirname(statePath), { recursive: true });
  await mkdir(lock, { mode: 0o700 });
  try {
    await writeFile(
      join(lock, "owner.json"),
      JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
      { mode: 0o600 },
    );
    return await work();
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export async function writeLiveTraffic(
  deps: WriteLiveTrafficDeps,
): Promise<WriteLiveTrafficResult> {
  return withTrafficLock(deps.statePath || defaultStatePath(), () => writeLiveTrafficLocked(deps));
}

/** No network, source parsing or way-map loading: safe to run in a separate process. */
export async function expireLiveTraffic(deps: {
  tarPath: string;
  statePath: string;
  now?: number;
}): Promise<boolean> {
  return withTrafficLock(deps.statePath, async () => {
    try {
      const leaseEnd = await committedLeaseEnd(deps.statePath);
      if (leaseEnd !== null && leaseEnd > (deps.now ?? Date.now())) return false;
    } catch {
      /* Corrupt journal forces a complete, bounds-checked clear. */
    }
    await writeLiveTrafficLocked({
      ...deps,
      csv: SPEED_CSV_HEADER,
      waysToEdges: new Map(),
    });
    return true;
  });
}
