import { indexAt } from "./indexAt";
import { numberAt } from "./numberAt";

const DEFAULT_BUCKET_SIZE_DEGREES = 0.002;
const METERS_PER_LATITUDE_DEGREE = 111_320;
const MINIMUM_LATITUDE_COSINE = 0.01;
const MAX_PACKED_BUCKET_COORD = 1_000_000;
const BUCKET_OFFSET = 2_000_000;
const BUCKET_STRIDE = 4_000_000;
const SPARSE_PROBE_THRESHOLD = 256;

export interface SpatialClusteringOptions<T> {
  coordinates: (item: T) => readonly [longitude: number, latitude: number];
  searchRadiusMeters: number;
  shouldJoin: (first: T, second: T) => boolean;
}

class UnionFind {
  private readonly parent: Int32Array;
  private readonly rank: Int32Array;

  constructor(size: number) {
    this.parent = new Int32Array(size);
    for (let index = 0; index < size; index++) this.parent[index] = index;
    this.rank = new Int32Array(size);
  }

  find(index: number): number {
    let root = index;
    while (true) {
      const parent = indexAt(this.parent, root);
      if (parent === root) break;
      root = parent;
    }
    let current = index;
    while (current !== root) {
      const next = indexAt(this.parent, current);
      this.parent[current] = root;
      current = next;
    }
    return root;
  }

  union(first: number, second: number): number {
    const firstRoot = this.find(first);
    const secondRoot = this.find(second);
    if (firstRoot === secondRoot) return firstRoot;

    const firstRank = numberAt(this.rank, firstRoot);
    const secondRank = numberAt(this.rank, secondRoot);
    if (firstRank < secondRank) {
      this.parent[firstRoot] = secondRoot;
      return secondRoot;
    }
    if (firstRank > secondRank) {
      this.parent[secondRoot] = firstRoot;
      return firstRoot;
    }
    this.parent[secondRoot] = firstRoot;
    this.rank[firstRoot] = firstRank + 1;
    return firstRoot;
  }
}

function packBucketKey(bx: number, by: number): number {
  return (bx + BUCKET_OFFSET) * BUCKET_STRIDE + (by + BUCKET_OFFSET);
}

function clustersAreCompatible<T>(
  first: number[],
  second: number[],
  items: readonly T[],
  shouldJoin: (first: T, second: T) => boolean,
): boolean {
  for (let i = 0; i < first.length; i++) {
    const firstIndex = first[i];
    if (firstIndex === undefined) continue;
    const firstItem = items[firstIndex];
    if (firstItem === undefined) continue;
    for (let j = 0; j < second.length; j++) {
      const secondIndex = second[j];
      if (secondIndex === undefined) continue;
      const secondItem = items[secondIndex];
      if (secondItem !== undefined && !shouldJoin(firstItem, secondItem)) return false;
    }
  }
  return true;
}

export function clusterSpatialItems<T>(
  items: readonly T[],
  options: SpatialClusteringOptions<T>,
): T[][] {
  const count = items.length;
  if (count === 0) return [];

  const { searchRadiusMeters } = options;
  if (!Number.isFinite(searchRadiusMeters) || searchRadiusMeters <= 0) {
    throw new RangeError("searchRadiusMeters must be a positive finite number");
  }

  const latitudeDegrees = searchRadiusMeters / METERS_PER_LATITUDE_DEGREE;
  const latitudeRange = Math.ceil(latitudeDegrees / DEFAULT_BUCKET_SIZE_DEGREES);

  const lats = new Float64Array(count);
  const bxs = new Float64Array(count);
  const bys = new Float64Array(count);
  const buckets = new Map<number, number[]>();
  const fallbackBuckets = new Map<string, number[]>();

  for (let index = 0; index < count; index++) {
    const item = items[index];
    if (item === undefined) continue;
    const [longitude, latitude] = options.coordinates(item);
    lats[index] = latitude;
    const bx = Math.floor(longitude / DEFAULT_BUCKET_SIZE_DEGREES);
    const by = Math.floor(latitude / DEFAULT_BUCKET_SIZE_DEGREES);
    bxs[index] = bx;
    bys[index] = by;
    if (
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      Math.abs(bx) > MAX_PACKED_BUCKET_COORD ||
      Math.abs(by) > MAX_PACKED_BUCKET_COORD
    ) {
      const fallbackKey = `${bx},${by}`;
      const members = fallbackBuckets.get(fallbackKey);
      if (members) members.push(index);
      else fallbackBuckets.set(fallbackKey, [index]);
      continue;
    }
    const key = packBucketKey(bx, by);
    const members = buckets.get(key);
    if (members) members.push(index);
    else buckets.set(key, [index]);
  }

  const unionFind = new UnionFind(count);
  const clusterMembers: (number[] | undefined)[] = new Array(count);
  for (let index = 0; index < count; index++) clusterMembers[index] = [index];

  const tryJoin = (index: number, item: T, candidateIndex: number): void => {
    if (candidateIndex <= index) return;

    const firstRoot = unionFind.find(index);
    const secondRoot = unionFind.find(candidateIndex);
    if (firstRoot === secondRoot) return;

    const candidate = items[candidateIndex];
    if (candidate === undefined || !options.shouldJoin(item, candidate)) return;

    const firstMembers = clusterMembers[firstRoot];
    const secondMembers = clusterMembers[secondRoot];
    if (!firstMembers || !secondMembers) return;

    if (
      (firstMembers.length > 1 || secondMembers.length > 1) &&
      !clustersAreCompatible(firstMembers, secondMembers, items, options.shouldJoin)
    ) {
      return;
    }

    const root = unionFind.union(firstRoot, secondRoot);
    let kept: number[];
    let absorbed: number[];
    if (firstMembers.length >= secondMembers.length) {
      kept = firstMembers;
      absorbed = secondMembers;
    } else {
      kept = secondMembers;
      absorbed = firstMembers;
    }
    for (let m = 0; m < absorbed.length; m++) {
      const member = absorbed[m];
      if (member !== undefined) kept.push(member);
    }
    clusterMembers[firstRoot] = undefined;
    clusterMembers[secondRoot] = undefined;
    clusterMembers[root] = kept;
  };

  const hasFallback = fallbackBuckets.size > 0;
  const sparseMatches: number[] = [];

  for (let index = 0; index < count; index++) {
    const item = items[index];
    if (item === undefined) continue;
    const latitude = numberAt(lats, index);
    const bx = numberAt(bxs, index);
    const by = numberAt(bys, index);

    // Multiplying by a precomputed conversion factor can widen the range by one bucket.
    const cosine = Math.max(
      Math.abs(Math.cos((latitude * Math.PI) / 180)),
      MINIMUM_LATITUDE_COSINE,
    );
    const longitudeDegrees = searchRadiusMeters / (METERS_PER_LATITUDE_DEGREE * cosine);
    const longitudeRange = Math.ceil(longitudeDegrees / DEFAULT_BUCKET_SIZE_DEGREES) + 1;
    if (!Number.isFinite(longitudeRange)) continue;

    if (!Number.isFinite(bx) || !Number.isFinite(by)) {
      if (!hasFallback) continue;
      for (let dx = -longitudeRange; dx <= longitudeRange; dx++) {
        const gx = bx + dx;
        for (let dy = -latitudeRange; dy <= latitudeRange; dy++) {
          const candidateIndexes = fallbackBuckets.get(`${gx},${by + dy}`);
          if (!candidateIndexes) continue;
          for (let k = 0; k < candidateIndexes.length; k++) {
            const candidateIndex = candidateIndexes[k];
            if (candidateIndex !== undefined) tryJoin(index, item, candidateIndex);
          }
        }
      }
      continue;
    }

    const gridProbeCount = (2 * longitudeRange + 1) * (2 * latitudeRange + 1);
    if (gridProbeCount > SPARSE_PROBE_THRESHOLD && count - index - 1 < gridProbeCount) {
      sparseMatches.length = 0;
      for (let candidateIndex = index + 1; candidateIndex < count; candidateIndex++) {
        const cbx = numberAt(bxs, candidateIndex);
        const cby = numberAt(bys, candidateIndex);
        if (Math.abs(cbx - bx) <= longitudeRange && Math.abs(cby - by) <= latitudeRange) {
          sparseMatches.push(candidateIndex);
        }
      }
      if (sparseMatches.length > 1) {
        sparseMatches.sort(
          (a, b) =>
            numberAt(bxs, a) - numberAt(bxs, b) || numberAt(bys, a) - numberAt(bys, b) || a - b,
        );
      }
      for (let k = 0; k < sparseMatches.length; k++) {
        const candidateIndex = sparseMatches[k];
        if (candidateIndex !== undefined) tryJoin(index, item, candidateIndex);
      }
      continue;
    }

    const inPackedBounds =
      Math.abs(bx) + longitudeRange <= MAX_PACKED_BUCKET_COORD &&
      Math.abs(by) + latitudeRange <= MAX_PACKED_BUCKET_COORD;

    if (inPackedBounds) {
      for (let dx = -longitudeRange; dx <= longitudeRange; dx++) {
        const colBase = (bx + dx + BUCKET_OFFSET) * BUCKET_STRIDE + (by + BUCKET_OFFSET);
        for (let dy = -latitudeRange; dy <= latitudeRange; dy++) {
          const candidateIndexes = buckets.get(colBase + dy);
          if (!candidateIndexes) continue;
          for (let k = 0; k < candidateIndexes.length; k++) {
            const candidateIndex = candidateIndexes[k];
            if (candidateIndex !== undefined) tryJoin(index, item, candidateIndex);
          }
        }
      }
    } else {
      for (let dx = -longitudeRange; dx <= longitudeRange; dx++) {
        const gx = bx + dx;
        const gxPacked = Math.abs(gx) <= MAX_PACKED_BUCKET_COORD;
        const colBase = gxPacked ? (gx + BUCKET_OFFSET) * BUCKET_STRIDE + BUCKET_OFFSET : 0;
        for (let dy = -latitudeRange; dy <= latitudeRange; dy++) {
          const gy = by + dy;
          const candidateIndexes =
            gxPacked && Math.abs(gy) <= MAX_PACKED_BUCKET_COORD
              ? buckets.get(colBase + gy)
              : hasFallback
                ? fallbackBuckets.get(`${gx},${gy}`)
                : undefined;
          if (!candidateIndexes) continue;
          for (let k = 0; k < candidateIndexes.length; k++) {
            const candidateIndex = candidateIndexes[k];
            if (candidateIndex !== undefined) tryJoin(index, item, candidateIndex);
          }
        }
      }
    }
  }

  const clusterIndexByRoot = new Int32Array(count).fill(-1);
  const clusters: T[][] = [];
  for (let index = 0; index < count; index++) {
    const item = items[index];
    if (item === undefined) continue;
    const root = unionFind.find(index);
    const clusterIdx = clusterIndexByRoot[root] ?? -1;
    if (clusterIdx === -1) {
      clusterIndexByRoot[root] = clusters.length;
      clusters.push([item]);
    } else {
      clusters[clusterIdx]?.push(item);
    }
  }
  return clusters;
}
