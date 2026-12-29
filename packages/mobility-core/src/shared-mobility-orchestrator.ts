import { snapshotContributors, withContributors } from "./contributors.js";
import { dedupStations, dedupVehicles } from "./dedup.js";
import type { MotisRentalsClient } from "./motis-rentals.js";
import type { Attribution } from "./types/attribution.js";
import type { BoundingBox } from "./types/geometry.js";
import type {
  MotisRentalSnapshot,
  SharedMobilityStation,
  SharedMobilityVehicle,
  VehicleFormFactor,
} from "./types/shared-mobility.js";

/**
 * Recursively clones plain JSON-compatible records, arrays, and Dates to
 * preserve full deep-mutation isolation without structuredClone overhead.
 * Falls back to structuredClone for exotic non-plain object prototypes.
 */
function cloneValue<T>(value: T, seen?: WeakMap<object, unknown>): T {
  if (value === null || typeof value !== "object") return value;
  const memo = seen ?? new WeakMap<object, unknown>();
  const existing = memo.get(value);
  if (existing !== undefined) return existing as T;
  if (Array.isArray(value)) {
    const len = value.length;
    const out = new Array(len);
    memo.set(value, out);
    for (let i = 0; i < len; i++) {
      out[i] = cloneValue(value[i], memo);
    }
    return out as unknown as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
    memo.set(value, out);
    const record = value as Record<string, unknown>;
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const cloned = cloneValue(record[key], memo);
      if (key === "__proto__") {
        Object.defineProperty(out, key, {
          value: cloned,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[key] = cloned;
      }
    }
    return out as T;
  }
  if (value instanceof Date) {
    const copy = new Date(value.getTime());
    memo.set(value, copy);
    return copy as unknown as T;
  }
  const copy = structuredClone(value);
  memo.set(value, copy);
  return copy;
}

export interface SharedMobilityInventory {
  stations: SharedMobilityStation[];
  vehicles: SharedMobilityVehicle[];
}

export interface SharedMobilityAdapter {
  id: string;
  fetch(bbox: BoundingBox): Promise<SharedMobilityInventory>;
}

export interface SharedMobilitySourceDecision {
  local: "healthy" | "partial" | "error";
  calledAdapters: string[];
  partial: boolean;
}

export interface SharedMobilityOrchestratorConfig {
  category: "bike" | "scooter" | "car";
  motisFormFactors: VehicleFormFactor[];
  adapters: SharedMobilityAdapter[];
  onDecision?: (decision: SharedMobilitySourceDecision) => void;
  fetchMotis: MotisRentalsClient["fetchMotisRentals"];
  resolveContributors?: (sourceIds: readonly string[]) => Attribution[];
}

export interface SharedMobilityOrchestratorResult extends SharedMobilityInventory {
  snapshot: MotisRentalSnapshot | null;
  decision: SharedMobilitySourceDecision;
}

export type SharedMobilityCategory = SharedMobilityOrchestratorConfig["category"];

interface SharedMobilityDecisionRecord {
  category: SharedMobilityCategory;
  decision: SharedMobilitySourceDecision;
  recordedAt: string;
}

const latestDecisions = new Map<SharedMobilityCategory, SharedMobilityDecisionRecord>();

export function getSharedMobilityOperationsState(): {
  decisions: SharedMobilityDecisionRecord[];
} {
  return {
    decisions: [...latestDecisions.values()].sort((left, right) =>
      left.category.localeCompare(right.category),
    ),
  };
}

/**
 * Merge direct metadata into MOTIS inventory without allowing stale direct
 * operational state to replace MOTIS coordinates, availability, status,
 * provider/type identity, station assignment, or return constraints.
 */
export function mergeMotisFirstInventory(
  motis: Pick<MotisRentalSnapshot, "stations" | "vehicles" | "unavailableVehicles">,
  supplements: SharedMobilityInventory[],
): SharedMobilityInventory {
  // Both the snapshot and the adapter results can be cache-owned. Deduplication
  // and subsequent Entur enrichment may write to any retained record.
  const stations: SharedMobilityStation[] = [];
  const vehicles: SharedMobilityVehicle[] = [];
  for (const station of motis.stations) {
    stations.push(cloneValue(station));
  }
  for (const vehicle of motis.vehicles) {
    vehicles.push(cloneValue(vehicle));
  }
  for (const supplement of supplements) {
    for (const station of supplement.stations) {
      stations.push(cloneValue(station));
    }
    for (const vehicle of supplement.vehicles) {
      vehicles.push(cloneValue(vehicle));
    }
  }
  const authoritative = new Set<SharedMobilityStation>();
  for (let i = 0; i < motis.stations.length; i++) {
    const station = stations[i];
    if (station) authoritative.add(station);
  }
  const mergedStations = dedupStations(stations, authoritative);
  // A station already counts the vehicles that stand at it. Some feeds name the
  // station of a vehicle and publish a count of zero there.
  const counting = new Set<string>();
  for (const station of stations) {
    if (station.availableVehicles) counting.add(station.id);
  }
  return {
    stations: mergedStations,
    vehicles: dedupVehicles(vehicles, motis.unavailableVehicles).filter(
      ({ stationId }) => !stationId || !counting.has(stationId),
    ),
  };
}

/** Wall-clock bounds so a hung/orphaned upstream fetch can't stall orchestration. */
const MOTIS_FETCH_TIMEOUT_MS = 12_000;
const ADAPTER_FETCH_TIMEOUT_MS = 15_000;

/**
 * Race a fetch against an independent timer that rejects on expiry. A
 * malformed upstream response can crash undici's HTTP parser and leave the
 * originating fetch permanently unsettled (its own AbortController can't rescue
 * a dead parser); this top-level bound guarantees each adapter (and the MOTIS
 * snapshot) settles regardless of any orphan inside it, so a single flaky feed
 * can't hang the whole shared-mobility request.
 */
function boundFetch<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Shared mobility fetch deadline exceeded")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function orchestrateSharedMobility(
  bbox: BoundingBox,
  config: SharedMobilityOrchestratorConfig,
): Promise<SharedMobilityOrchestratorResult> {
  const fetchSnapshot = async () =>
    boundFetch(
      config.fetchMotis(
        [bbox.west, bbox.south, bbox.east, bbox.north],
        config.motisFormFactors,
        config.resolveContributors,
      ),
      MOTIS_FETCH_TIMEOUT_MS,
    );
  // Every source is always asked, whatever MOTIS answers, so none waits for another.
  const [snapshot, settled] = await Promise.all([
    fetchSnapshot().catch(() => null),
    Promise.allSettled(
      config.adapters.map(async (adapter) =>
        boundFetch(adapter.fetch(bbox), ADAPTER_FETCH_TIMEOUT_MS),
      ),
    ),
  ]);
  let local: SharedMobilitySourceDecision["local"] = "error";
  if (snapshot) {
    const { stations, vehicles } = snapshot.completeness ?? {};
    local = stations && vehicles ? "healthy" : "partial";
  }
  const supplements = settled.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const resolveContributors = config.resolveContributors;
  const singleSourceContributors = new Map<string, readonly Attribution[]>();
  const multiSourceContributors = new Map<string, readonly Attribution[]>();
  const resolveSnappedContributors = (
    resolve: (sourceIds: readonly string[]) => Attribution[],
    sources: readonly string[],
  ): readonly Attribution[] => {
    const singleKey = sources.length === 1 ? sources[0] : undefined;
    if (singleKey !== undefined) {
      let snapped = singleSourceContributors.get(singleKey);
      if (snapped === undefined) {
        snapped = snapshotContributors(resolve.call(config, sources));
        singleSourceContributors.set(singleKey, snapped);
      }
      return snapped;
    }
    const key = JSON.stringify(sources);
    let snapped = multiSourceContributors.get(key);
    if (snapped === undefined) {
      snapped = snapshotContributors(resolve.call(config, sources));
      multiSourceContributors.set(key, snapped);
    }
    return snapped;
  };
  const capture = <T extends SharedMobilityStation | SharedMobilityVehicle>(item: T): T => {
    if (item.contributors !== undefined || !resolveContributors) return item;
    const snapped = resolveSnappedContributors(resolveContributors, item.sources);
    if ("fieldContributors" in item && item.fieldContributors !== undefined) {
      return withContributors(item, snapped);
    }
    return { ...item, contributors: [...snapped] };
  };
  const capturedInventory = (items: SharedMobilityInventory | null): SharedMobilityInventory => ({
    stations: (items?.stations ?? []).map(capture),
    vehicles: (items?.vehicles ?? []).map(capture),
  });
  const resultInventory = mergeMotisFirstInventory(
    { ...capturedInventory(snapshot), unavailableVehicles: snapshot?.unavailableVehicles },
    supplements.map(capturedInventory),
  );
  const decision: SharedMobilitySourceDecision = {
    local,
    calledAdapters: config.adapters.map((adapter) => adapter.id),
    partial: local !== "healthy" || settled.some((result) => result.status === "rejected"),
  };
  latestDecisions.set(config.category, {
    category: config.category,
    decision,
    recordedAt: new Date().toISOString(),
  });
  config.onDecision?.(decision);
  return { ...resultInventory, snapshot, decision };
}
