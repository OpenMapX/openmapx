import { createHash } from "node:crypto";
import { toWebMercator } from "@openmapx/mobility-core/mercator";
import type {
  TransitReachabilityCheckRequest,
  TransitReachabilitySeed,
  TransitReachabilitySurface,
  TransitReachabilitySurfaceRequest,
} from "@openmapx/mobility-core/transit-reachability";

export const INITIAL_TRANSIT_SEED_GRID_METRES = 100;
export const MAX_TRANSIT_REACHABILITY_SEEDS = 4_096;

const PACKED_CELL_OFFSET = 33_554_432;
const PACKED_CELL_STRIDE = 67_108_864;
const MAX_FAST_SHIFT = 30;
const MIN_FAST_ABS_METRES = 1e-200;

function preferSeed(
  a: TransitReachabilitySeed,
  b: TransitReachabilitySeed,
): TransitReachabilitySeed {
  if (a.arrivalSeconds !== b.arrivalSeconds) return a.arrivalSeconds < b.arrivalSeconds ? a : b;
  if (a.lng !== b.lng) return a.lng < b.lng ? a : b;
  return a.lat <= b.lat ? a : b;
}

function compareSeeds(a: TransitReachabilitySeed, b: TransitReachabilitySeed): number {
  return a.arrivalSeconds - b.arrivalSeconds || a.lng - b.lng || a.lat - b.lat;
}

function thinAtGridExact(
  seeds: readonly TransitReachabilitySeed[],
  gridMetres: number,
): TransitReachabilitySeed[] {
  const cells = new Map<string, TransitReachabilitySeed>();
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const [x, y] = toWebMercator(seed.lng, seed.lat);
    const key = `${Math.floor(x / gridMetres)}:${Math.floor(y / gridMetres)}`;
    const current = cells.get(key);
    const next = current ? preferSeed(current, seed) : seed;
    if (next !== current) cells.set(key, next);
  }
  return [...cells.values()].sort(compareSeeds);
}

function thinSingleGrid(seeds: readonly TransitReachabilitySeed[]): TransitReachabilitySeed[] {
  const cells = new Map<number, TransitReachabilitySeed>();
  for (let i = 0; i < seeds.length; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const [x, y] = toWebMercator(seed.lng, seed.lat);
    const cellX = Math.floor(x / INITIAL_TRANSIT_SEED_GRID_METRES);
    const cellY = Math.floor(y / INITIAL_TRANSIT_SEED_GRID_METRES);
    if (
      !Number.isFinite(cellX) ||
      !Number.isFinite(cellY) ||
      Math.abs(cellX) >= PACKED_CELL_OFFSET ||
      Math.abs(cellY) >= PACKED_CELL_OFFSET
    ) {
      return thinAtGridExact(seeds, INITIAL_TRANSIT_SEED_GRID_METRES);
    }
    const key = (cellX + PACKED_CELL_OFFSET) * PACKED_CELL_STRIDE + (cellY + PACKED_CELL_OFFSET);
    const current = cells.get(key);
    const next = current ? preferSeed(current, seed) : seed;
    if (next !== current) cells.set(key, next);
  }
  return [...cells.values()].sort(compareSeeds);
}

function thinSurfaceFallback(surface: TransitReachabilitySurface): TransitReachabilitySurface {
  const seeds = surface.seeds;
  const originalSeedCount = seeds.length;
  const xs = new Float64Array(originalSeedCount);
  const ys = new Float64Array(originalSeedCount);
  for (let i = 0; i < originalSeedCount; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const [x, y] = toWebMercator(seed.lng, seed.lat);
    xs[i] = x;
    ys[i] = y;
  }

  let gridMetres = INITIAL_TRANSIT_SEED_GRID_METRES;
  const seen = new Set<string>();
  while (true) {
    seen.clear();
    let overflow = false;
    for (let i = 0; i < originalSeedCount; i++) {
      const key = `${Math.floor((xs[i] as number) / gridMetres)}:${Math.floor((ys[i] as number) / gridMetres)}`;
      seen.add(key);
      if (seen.size > MAX_TRANSIT_REACHABILITY_SEEDS) {
        overflow = true;
        break;
      }
    }
    if (!overflow) break;
    gridMetres *= 2;
  }

  const cells = new Map<string, TransitReachabilitySeed>();
  for (let i = 0; i < originalSeedCount; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const key = `${Math.floor((xs[i] as number) / gridMetres)}:${Math.floor((ys[i] as number) / gridMetres)}`;
    const current = cells.get(key);
    const next = current ? preferSeed(current, seed) : seed;
    if (next !== current) cells.set(key, next);
  }
  const thinned = [...cells.values()].sort(compareSeeds);
  return {
    ...surface,
    seeds: thinned,
    thinning: { originalSeedCount, seedCount: thinned.length, gridMetres },
  };
}

export function thinTransitReachabilitySurface(
  surface: TransitReachabilitySurface,
): TransitReachabilitySurface {
  const seeds = surface.seeds;
  const originalSeedCount = seeds.length;
  if (originalSeedCount === 0) {
    return {
      ...surface,
      seeds: [],
      thinning: {
        originalSeedCount: 0,
        seedCount: 0,
        gridMetres: INITIAL_TRANSIT_SEED_GRID_METRES,
      },
    };
  }
  if (originalSeedCount <= MAX_TRANSIT_REACHABILITY_SEEDS) {
    const thinned = thinSingleGrid(seeds);
    return {
      ...surface,
      seeds: thinned,
      thinning: {
        originalSeedCount,
        seedCount: thinned.length,
        gridMetres: INITIAL_TRANSIT_SEED_GRID_METRES,
      },
    };
  }

  const cx0 = new Int32Array(originalSeedCount);
  const cy0 = new Int32Array(originalSeedCount);
  for (let i = 0; i < originalSeedCount; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const [x, y] = toWebMercator(seed.lng, seed.lat);
    const cellX = Math.floor(x / INITIAL_TRANSIT_SEED_GRID_METRES);
    const cellY = Math.floor(y / INITIAL_TRANSIT_SEED_GRID_METRES);
    if (
      !Number.isFinite(cellX) ||
      !Number.isFinite(cellY) ||
      Math.abs(cellX) >= PACKED_CELL_OFFSET ||
      Math.abs(cellY) >= PACKED_CELL_OFFSET ||
      (x !== 0 && Math.abs(x) < MIN_FAST_ABS_METRES) ||
      (y !== 0 && Math.abs(y) < MIN_FAST_ABS_METRES)
    ) {
      return thinSurfaceFallback(surface);
    }
    cx0[i] = cellX;
    cy0[i] = cellY;
  }

  let shift = 0;
  const seen = new Set<number>();
  while (shift <= MAX_FAST_SHIFT) {
    seen.clear();
    let overflow = false;
    for (let i = 0; i < originalSeedCount; i++) {
      const key =
        (((cx0[i] as number) >> shift) + PACKED_CELL_OFFSET) * PACKED_CELL_STRIDE +
        (((cy0[i] as number) >> shift) + PACKED_CELL_OFFSET);
      seen.add(key);
      if (seen.size > MAX_TRANSIT_REACHABILITY_SEEDS) {
        overflow = true;
        break;
      }
    }
    if (!overflow) break;
    shift++;
  }
  if (shift > MAX_FAST_SHIFT) {
    return thinSurfaceFallback(surface);
  }

  const gridMetres = INITIAL_TRANSIT_SEED_GRID_METRES * 2 ** shift;
  const cells = new Map<number, TransitReachabilitySeed>();
  for (let i = 0; i < originalSeedCount; i++) {
    const seed = seeds[i] as TransitReachabilitySeed;
    const key =
      (((cx0[i] as number) >> shift) + PACKED_CELL_OFFSET) * PACKED_CELL_STRIDE +
      (((cy0[i] as number) >> shift) + PACKED_CELL_OFFSET);
    const current = cells.get(key);
    const next = current ? preferSeed(current, seed) : seed;
    if (next !== current) cells.set(key, next);
  }
  const thinned = [...cells.values()].sort(compareSeeds);
  return {
    ...surface,
    seeds: thinned,
    thinning: { originalSeedCount, seedCount: thinned.length, gridMetres },
  };
}

function normalizedQuery(request: TransitReachabilitySurfaceRequest) {
  return {
    origin: {
      lng: Number(request.origin.lng.toFixed(5)),
      lat: Number(request.origin.lat.toFixed(5)),
    },
    queryTime: request.queryTime,
    thresholdsMinutes: request.thresholdsMinutes,
    transitModes: request.transitModes ?? [],
    walkProfileId: request.walkProfileId,
    direction: request.direction,
  };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function transitSurfaceCacheKey(
  request: TransitReachabilitySurfaceRequest,
  datasetEpoch: string | null,
): string {
  return `reachability:surface:${datasetEpoch ?? "unknown"}:${hash(normalizedQuery(request))}`;
}

export function transitCheckCacheKey(
  request: TransitReachabilityCheckRequest,
  datasetEpoch: string | null,
): string {
  return `reachability:check:${datasetEpoch ?? "unknown"}:${hash({
    ...normalizedQuery(request),
    destinations: request.destinations.map(({ id, lng, lat }) => ({
      id,
      lng: Number(lng.toFixed(5)),
      lat: Number(lat.toFixed(5)),
    })),
  })}`;
}
