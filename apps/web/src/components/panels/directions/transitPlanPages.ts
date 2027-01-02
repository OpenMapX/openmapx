import { rankItineraries, type TransitRoutePreference, transitItineraryKey } from "@openmapx/core";
import { transitItineraryFingerprint } from "@openmapx/core/navigation";
import type { TripItinerary } from "@openmapx/mobility-core/transit";

/** Stable identity survives object replacement and prefers authoritative records to composites. */
export function sameTransitItinerary(a: TripItinerary, b: TripItinerary): boolean {
  return (
    a.source === b.source &&
    a.instance === b.instance &&
    a.datasetEpoch === b.datasetEpoch &&
    ((Boolean(a.id) && a.id === b.id) ||
      (a.legs.length > 0 &&
        b.legs.length > 0 &&
        transitItineraryFingerprint(a) === transitItineraryFingerprint(b)))
  );
}
export function findTransitItinerary(
  items: readonly TripItinerary[],
  selected: TripItinerary,
): number {
  const reference = items.indexOf(selected);
  return reference >= 0 ? reference : items.findIndex((it) => sameTransitItinerary(it, selected));
}

/** Preserve the planner's source-qualified identity, including providers without itinerary IDs. */
function itineraryKey(itinerary: TripItinerary, provider: string | undefined): string {
  return `${itinerary.instance ?? ""}:${itinerary.datasetEpoch ?? ""}:${transitItineraryKey(itinerary, provider)}`;
}

/** Merge one page without altering its records or their captured contributor receipts. */
export function mergeTransitItineraryPage({
  existing,
  incoming,
  provider,
  page,
  preference,
}: {
  existing: readonly TripItinerary[];
  incoming: readonly TripItinerary[];
  provider?: string;
  page: "initial" | "previous" | "next";
  preference: TransitRoutePreference;
}): TripItinerary[] {
  const combined =
    page === "initial"
      ? [...incoming]
      : page === "previous"
        ? [...incoming, ...existing]
        : [...existing, ...incoming];
  const authoritative = combined.filter((it) => it.id);
  const seen = new Set<string>();
  const deduped = combined.filter((itinerary) => {
    if (!itinerary.id && authoritative.some((it) => sameTransitItinerary(it, itinerary)))
      return false;
    const key = itineraryKey(itinerary, provider);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return rankItineraries(deduped, preference);
}

/** Put one more itinerary where the list's order has it. */
export function insertTransitItinerary(
  items: readonly TripItinerary[],
  itinerary: TripItinerary,
  preference: TransitRoutePreference,
): TripItinerary[] {
  const start = Date.parse(itinerary.startTime);
  const later = items.findIndex((item) => Date.parse(item.startTime) > start);
  const combined = [...items];
  combined.splice(later < 0 ? items.length : later, 0, itinerary);
  return rankItineraries(combined, preference);
}

/** Keep the current list and authoritative refresh identity; ignore callbacks from an older search. */
export function selectTransitAlternative(
  existing: readonly TripItinerary[],
  parent: TripItinerary,
  candidate: TripItinerary,
): { itineraries: TripItinerary[]; index: number } | null {
  const parentIndex = existing.indexOf(parent);
  if (parentIndex < 0) return null;
  const found = findTransitItinerary(existing, candidate);
  if (found >= 0) return { itineraries: [...existing], index: found };
  const itineraries = [...existing];
  itineraries.splice(parentIndex + 1, 0, candidate);
  return { itineraries, index: parentIndex + 1 };
}
