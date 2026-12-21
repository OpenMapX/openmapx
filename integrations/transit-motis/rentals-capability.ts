import type { RentalProviderGroup } from "@motis-project/motis-client";
import { rentals as motisRentals } from "@motis-project/motis-client";
import type { TransitRentalFormFactor } from "@openmapx/integration-framework";
import type { MotisInstance } from "@openmapx/mobility-core/motis-client";

/**
 * Form factors OpenMapX can offer as a transit access mode. MOTIS may report
 * others (e.g. "OTHER"); those aren't selectable, so they're filtered out.
 */
const ROUTABLE: readonly TransitRentalFormFactor[] = [
  "BICYCLE",
  "CARGO_BICYCLE",
  "SCOOTER_STANDING",
  "SCOOTER_SEATED",
  "CAR",
  "MOPED",
];
const ROUTABLE_SET = new Set<string>(ROUTABLE);

/**
 * The routable rental form factors present across a MOTIS `/rentals` provider
 * groups response, in a stable order. Pure — unit-tested independently of the
 * network.
 */
export function routableFormFactorsFromGroups(
  groups: Pick<RentalProviderGroup, "formFactors">[] | undefined,
): TransitRentalFormFactor[] {
  const present = new Set<string>();
  for (const group of groups ?? []) {
    for (const factor of group.formFactors ?? []) {
      if (ROUTABLE_SET.has(factor)) present.add(factor);
    }
  }
  return ROUTABLE.filter((factor) => present.has(factor));
}

const REFRESH_TTL_MS = 15 * 60_000;
const MIN_RETRY_MS = 30_000;
// Keep each generation's answers and pending requests with its own client.
interface RentalState {
  factors: TransitRentalFormFactor[];
  retryAt: number;
  pending?: Promise<void>;
}
const cache = new WeakMap<MotisInstance, RentalState>();

export async function refreshRentalFormFactors(instance: MotisInstance): Promise<void> {
  const state = cache.get(instance) ?? { factors: [], retryAt: 0 };
  if (state.pending) return state.pending;
  if (Date.now() < state.retryAt) return;
  cache.set(instance, state);
  state.pending = probe(instance, state);
  try {
    await state.pending;
  } finally {
    state.pending = undefined;
  }
}

async function probe(instance: MotisInstance, state: RentalState): Promise<void> {
  try {
    const { data } = await motisRentals({ client: instance.client, query: {}, throwOnError: true });
    state.factors = routableFormFactorsFromGroups(data.providerGroups);
    state.retryAt = Date.now() + REFRESH_TTL_MS;
  } catch {
    // Preserve the last successful answer during an outage.
    state.retryAt = Date.now() + MIN_RETRY_MS;
  }
}

export function getRentalFormFactors(instance: MotisInstance): TransitRentalFormFactor[] {
  return cache.get(instance)?.factors ?? [];
}
