import {
  indexAt,
  isOfflinePackageCompatible,
  itemAt,
  numberAt,
  type OfflineMapPackageManifest,
  type OfflinePackageBbox,
  type OfflinePackageCompatibility,
} from "@openmapx/core";
import { createOfflinePackageStorage } from "./packageStorage";
import { LocalPmtilesReader } from "./pmtilesReader";
import type { OfflinePackageRecord, OfflinePackageStorage } from "./types";

/** An unavailable archive affects every tile that would be read from it. */
export class OfflinePackageOpenError extends Error {
  override name = "OfflinePackageOpenError";
}

export interface OfflinePackageResolver {
  refresh(): Promise<void>;
  exclude(packageId: string): void;
  packageForCoordinate(
    coordinate: [number, number],
    allowedPackageIds?: readonly string[],
  ): OfflinePackageRecord | undefined;
  packageIdsForGeometry(coordinates: readonly [number, number][]): string[];
  compatiblePackageIds(): string[];
  get(packageId: string): OfflinePackageRecord | undefined;
  openReader(packageId: string): Promise<LocalPmtilesReader>;
  close(): Promise<void>;
}

function contains(
  bbox: OfflineMapPackageManifest["coverage"]["bbox"],
  coordinate: [number, number],
): boolean {
  return (
    coordinate[0] >= bbox.west &&
    coordinate[0] <= bbox.east &&
    coordinate[1] >= bbox.south &&
    coordinate[1] <= bbox.north
  );
}

function segmentIntersectsBbox(
  bbox: OfflineMapPackageManifest["coverage"]["bbox"],
  start: [number, number],
  end: [number, number],
): boolean {
  if (contains(bbox, start) || contains(bbox, end)) return true;
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  let minimum = 0;
  let maximum = 1;
  for (const [edge, distance] of [
    [start[0] - bbox.west, -dx],
    [bbox.east - start[0], dx],
    [start[1] - bbox.south, -dy],
    [bbox.north - start[1], dy],
  ] as const) {
    if (distance === 0) {
      if (edge < 0) return false;
      continue;
    }
    const ratio = edge / distance;
    if (distance < 0) minimum = Math.max(minimum, ratio);
    else maximum = Math.min(maximum, ratio);
    if (minimum > maximum) return false;
  }
  return true;
}

function geometryIntersectsBbox(
  bbox: OfflineMapPackageManifest["coverage"]["bbox"],
  coordinates: readonly [number, number][],
): boolean {
  if (coordinates.some((coordinate) => contains(bbox, coordinate))) return true;
  let previous: [number, number] | undefined;
  for (const coordinate of coordinates) {
    if (previous) {
      const dx = coordinate[0] - previous[0];
      if (Math.abs(dx) > 180) {
        // Check the short crossing in both copies of the world. Each map
        // package is on just one side of the dateline.
        const shift = Math.sign(dx) * 360;
        if (
          segmentIntersectsBbox(bbox, previous, [coordinate[0] - shift, coordinate[1]]) ||
          segmentIntersectsBbox(bbox, [previous[0] + shift, previous[1]], coordinate)
        )
          return true;
      } else if (segmentIntersectsBbox(bbox, previous, coordinate)) return true;
    }
    previous = coordinate;
  }
  return false;
}

/**
 * Packed static R-tree over package coverage boxes.
 *
 * The tree is built once per resolver refresh and then only read, so the whole
 * structure lives in two flat typed arrays: `coordinates` holds
 * `[west, south, east, north]` per entry, first for the items themselves and
 * then for each generated parent level, and `references` maps every entry to
 * either its item index (leaf level) or the offset of its first child.
 *
 * A parent box is the union of its children, so a subtree is skipped only when
 * the query box misses that union, which no contained child can intersect.
 * Candidate pruning is therefore conservative: it can hand back boxes the exact
 * predicate later rejects, but it can never drop a box the exact predicate
 * would have accepted.
 */
const INDEX_NODE_SIZE = 16;

interface StaticBboxIndex {
  readonly size: number;
  query(
    west: number,
    south: number,
    east: number,
    north: number,
    visit: (item: number) => void,
  ): void;
}

const EMPTY_BBOX_INDEX: StaticBboxIndex = { size: 0, query() {} };

/** Spread the low 16 bits of `value` so that Morton codes can interleave them. */
function spreadBits(value: number): number {
  let bits = value & 0xffff;
  bits = (bits | (bits << 8)) & 0x00ff00ff;
  bits = (bits | (bits << 4)) & 0x0f0f0f0f;
  bits = (bits | (bits << 2)) & 0x33333333;
  bits = (bits | (bits << 1)) & 0x55555555;
  return bits;
}

/** Smallest level boundary strictly above `value`, i.e. the end of its level. */
function levelEndAbove(bounds: readonly number[], value: number): number {
  let low = 0;
  let high = bounds.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (numberAt(bounds, middle) > value) high = middle;
    else low = middle + 1;
  }
  return indexAt(bounds, low);
}

function createStaticBboxIndex(items: readonly OfflinePackageBbox[]): StaticBboxIndex {
  const count = items.length;
  if (count === 0) return EMPTY_BBOX_INDEX;

  const levelBounds = [count * 4];
  let levelCount = count;
  let entryCount = count;
  do {
    levelCount = Math.ceil(levelCount / INDEX_NODE_SIZE);
    entryCount += levelCount;
    levelBounds.push(entryCount * 4);
  } while (levelCount > 1);

  const coordinates = new Float64Array(entryCount * 4);
  const references = new Uint32Array(entryCount);

  let west = Number.POSITIVE_INFINITY;
  let south = Number.POSITIVE_INFINITY;
  let east = Number.NEGATIVE_INFINITY;
  let north = Number.NEGATIVE_INFINITY;
  for (const item of items) {
    west = Math.min(west, item.west);
    south = Math.min(south, item.south);
    east = Math.max(east, item.east);
    north = Math.max(north, item.north);
  }

  // Order the leaves along a Morton curve over box centres so that siblings are
  // spatially close and parent boxes stay tight. Ordering only affects how much
  // the tree prunes, never which boxes a query can reach.
  const spanX = east - west || 1;
  const spanY = north - south || 1;
  const leaves = items.map((bbox, item) => {
    const centreX = Math.floor((65535 * ((bbox.west + bbox.east) / 2 - west)) / spanX);
    const centreY = Math.floor((65535 * ((bbox.south + bbox.north) / 2 - south)) / spanY);
    return { bbox, item, code: (spreadBits(centreX) | (spreadBits(centreY) << 1)) >>> 0 };
  });
  leaves.sort((a, b) => a.code - b.code);
  for (const [slot, { bbox, item }] of leaves.entries()) {
    coordinates[slot * 4] = bbox.west;
    coordinates[slot * 4 + 1] = bbox.south;
    coordinates[slot * 4 + 2] = bbox.east;
    coordinates[slot * 4 + 3] = bbox.north;
    references[slot] = item;
  }

  let write = count * 4;
  let read = 0;
  for (const end of levelBounds.slice(0, -1)) {
    while (read < end) {
      const child = read;
      let nodeWest = Number.POSITIVE_INFINITY;
      let nodeSouth = Number.POSITIVE_INFINITY;
      let nodeEast = Number.NEGATIVE_INFINITY;
      let nodeNorth = Number.NEGATIVE_INFINITY;
      for (let slot = 0; slot < INDEX_NODE_SIZE && read < end; slot++) {
        nodeWest = Math.min(nodeWest, numberAt(coordinates, read++));
        nodeSouth = Math.min(nodeSouth, numberAt(coordinates, read++));
        nodeEast = Math.max(nodeEast, numberAt(coordinates, read++));
        nodeNorth = Math.max(nodeNorth, numberAt(coordinates, read++));
      }
      references[write >> 2] = child;
      coordinates[write++] = nodeWest;
      coordinates[write++] = nodeSouth;
      coordinates[write++] = nodeEast;
      coordinates[write++] = nodeNorth;
    }
  }

  const itemEnd = count * 4;
  const root = coordinates.length - 4;
  return {
    size: count,
    query(queryWest, querySouth, queryEast, queryNorth, visit) {
      const pending: number[] = [];
      let node: number | undefined = root;
      while (node !== undefined) {
        const end = Math.min(node + INDEX_NODE_SIZE * 4, levelEndAbove(levelBounds, node));
        for (let position = node; position < end; position += 4) {
          if (
            queryEast < numberAt(coordinates, position) ||
            queryNorth < numberAt(coordinates, position + 1) ||
            queryWest > numberAt(coordinates, position + 2) ||
            querySouth > numberAt(coordinates, position + 3)
          ) {
            continue;
          }
          const reference = indexAt(references, position >> 2);
          if (node >= itemEnd) pending.push(reference);
          else visit(reference);
        }
        node = pending.pop();
      }
    },
  };
}

interface ResolverEntry {
  recordId: string;
  packageId: string;
  bbox: OfflinePackageBbox;
  area: number;
  generatedAt: string;
  /** Position in record order, used to break otherwise complete ties. */
  order: number;
}

interface ResolverSnapshot {
  entries: ResolverEntry[];
  index: StaticBboxIndex;
  compatibleIds: string[];
}

const EMPTY_SNAPSHOT: ResolverSnapshot = {
  entries: [],
  index: EMPTY_BBOX_INDEX,
  compatibleIds: [],
};

/**
 * The published package-selection order: smallest coverage area first, then the
 * newest dataset, then the lexically smallest package ID. Record order is the
 * final tiebreak so that the winner does not depend on the order in which the
 * index happens to hand candidates back.
 */
function compareEntries(a: ResolverEntry, b: ResolverEntry): number {
  return (
    a.area - b.area ||
    b.generatedAt.localeCompare(a.generatedAt) ||
    a.packageId.localeCompare(b.packageId) ||
    a.order - b.order
  );
}

function buildResolverSnapshot(
  records: ReadonlyMap<string, OfflinePackageRecord>,
  compatibility: OfflinePackageCompatibility,
): ResolverSnapshot {
  const entries: ResolverEntry[] = [];
  for (const record of records.values()) {
    if (record.status !== "ready") continue;
    if (!isOfflinePackageCompatible(record.manifest, compatibility)) continue;
    const { bbox } = record.manifest.coverage;
    entries.push({
      recordId: record.id,
      packageId: record.manifest.packageId,
      bbox,
      area: (bbox.east - bbox.west) * (bbox.north - bbox.south),
      generatedAt: record.manifest.dataset.generatedAt,
      order: entries.length,
    });
  }
  if (entries.length === 0) return EMPTY_SNAPSHOT;
  return {
    entries,
    index: createStaticBboxIndex(entries.map((entry) => entry.bbox)),
    compatibleIds: entries.map((entry) => entry.recordId).sort(),
  };
}

export function createOfflinePackageResolver(
  storage: OfflinePackageStorage,
  compatibility: OfflinePackageCompatibility,
): OfflinePackageResolver {
  let records = new Map<string, OfflinePackageRecord>();
  const readers = new Map<string, Promise<LocalPmtilesReader>>();
  // Compatible records, their selection rank and the bbox index are prepared
  // once per refresh. Coordinate and geometry lookups then only read this
  // snapshot; they never rebuild, filter or sort the full record set.
  let snapshot = EMPTY_SNAPSHOT;
  let revision = 0;
  let appliedRevision = 0;

  return {
    async refresh() {
      const request = ++revision;
      const listed = await storage.list();
      // An older list must not undo a newer refresh or put back an excluded map.
      if (request < appliedRevision) return;
      appliedRevision = request;
      const next = new Map<string, OfflinePackageRecord>();
      for (const record of listed) if (record.status !== "unsupported") next.set(record.id, record);
      records = next;
      snapshot = buildResolverSnapshot(records, compatibility);
      for (const [packageId, reader] of readers) {
        if (!records.has(packageId) || records.get(packageId)?.status !== "ready") {
          readers.delete(packageId);
          await reader.then(
            (value) => value.close(),
            () => {},
          );
        }
      }
    },

    // A read-only client can discover damage while opening an archive.
    // Drop it from this snapshot only. A later refresh will check storage anew.
    exclude(packageId) {
      appliedRevision = ++revision;
      if (!records.delete(packageId)) return;
      snapshot = buildResolverSnapshot(records, compatibility);
      const reader = readers.get(packageId);
      readers.delete(packageId);
      void reader?.then((value) => value.close()).catch(() => {});
    },

    packageForCoordinate(coordinate, allowedPackageIds) {
      const current = snapshot;
      if (current.entries.length === 0) return undefined;
      const allowed = allowedPackageIds ? new Set(allowedPackageIds) : undefined;
      let best: ResolverEntry | undefined;
      current.index.query(
        coordinate[0],
        coordinate[1],
        coordinate[0],
        coordinate[1],
        (item: number) => {
          // The bbox index is built over these entries, so each item names one.
          const entry = itemAt(current.entries, item, "offline package entry");
          if (allowed && !allowed.has(entry.recordId)) return;
          if (!contains(entry.bbox, coordinate)) return;
          if (!best || compareEntries(entry, best) < 0) best = entry;
        },
      );
      return best ? records.get(best.packageId) : undefined;
    },

    packageIdsForGeometry(coordinates) {
      const current = snapshot;
      if (current.entries.length === 0 || coordinates.length === 0) return [];
      // The polyline lies inside its own bbox, so any package box it truly
      // touches also touches this box. Around the antimeridian the box widens
      // to the whole longitude range, which costs extra candidates but can
      // never drop a real one.
      let west = Number.POSITIVE_INFINITY;
      let south = Number.POSITIVE_INFINITY;
      let east = Number.NEGATIVE_INFINITY;
      let north = Number.NEGATIVE_INFINITY;
      for (const coordinate of coordinates) {
        west = Math.min(west, coordinate[0]);
        south = Math.min(south, coordinate[1]);
        east = Math.max(east, coordinate[0]);
        north = Math.max(north, coordinate[1]);
      }
      // The vertices of a crossing can all be short of the seam. Include
      // the packages between those vertices and ±180° in the exact test.
      if (east - west > 180) {
        west = -180;
        east = 180;
      }
      const packageIds: string[] = [];
      current.index.query(west, south, east, north, (item: number) => {
        const entry = itemAt(current.entries, item, "offline package entry");
        if (geometryIntersectsBbox(entry.bbox, coordinates)) packageIds.push(entry.recordId);
      });
      return packageIds.sort();
    },

    compatiblePackageIds() {
      return [...snapshot.compatibleIds];
    },

    get(packageId) {
      return records.get(packageId);
    },

    async openReader(packageId) {
      const record = records.get(packageId);
      if (record?.status !== "ready")
        throw new OfflinePackageOpenError("offline package is not ready");
      if (!isOfflinePackageCompatible(record.manifest, compatibility)) {
        throw new OfflinePackageOpenError("offline package is incompatible with the current map");
      }
      const existing = readers.get(packageId);
      if (existing) return existing;
      const opening = storage
        .openReady(packageId)
        .then(LocalPmtilesReader.open)
        .catch((cause) => {
          if (readers.get(packageId) === opening) readers.delete(packageId);
          throw new OfflinePackageOpenError(
            cause instanceof Error ? cause.message : String(cause),
            { cause },
          );
        });
      readers.set(packageId, opening);
      return opening;
    },

    async close() {
      const pending = [...readers.values()];
      readers.clear();
      await Promise.all(
        pending.map((reader) =>
          reader.then(
            (value) => value.close(),
            () => {},
          ),
        ),
      );
    },
  };
}

let defaultResolver: OfflinePackageResolver | undefined;

export function configureDefaultOfflinePackageResolver(
  compatibility: OfflinePackageCompatibility,
): OfflinePackageResolver {
  if (defaultResolver) return defaultResolver;
  defaultResolver = createOfflinePackageResolver(createOfflinePackageStorage(), compatibility);
  void defaultResolver.refresh();
  return defaultResolver;
}

export function getDefaultOfflinePackageResolver(): OfflinePackageResolver | undefined {
  return defaultResolver;
}
