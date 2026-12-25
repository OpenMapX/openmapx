import { withContributors } from "./contributors.js";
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
  const inventories = [motis, ...supplements];
  const stations = structuredClone(inventories.flatMap((item) => item.stations));
  const vehicles = structuredClone(inventories.flatMap((item) => item.vehicles));
  const authoritative = new Set(stations.slice(0, motis.stations.length));
  const mergedStations = dedupStations(stations, authoritative);
  // A station already counts the vehicles that stand at it. Some feeds name the
  // station of a vehicle and publish a count of zero there.
  const counting = new Set(
    mergedStations.filter((station) => station.availableVehicles).map((station) => station.id),
  );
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
 * a dead parser); this top-level bound guarantees each adapter — and the MOTIS
 * snapshot — settles regardless of any orphan inside it, so a single flaky feed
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
  const capture = <T extends SharedMobilityStation | SharedMobilityVehicle>(item: T): T =>
    item.contributors !== undefined || !config.resolveContributors
      ? item
      : withContributors(item, config.resolveContributors(item.sources));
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
