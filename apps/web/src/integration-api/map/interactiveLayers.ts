/**
 * A shared mutable set of MapLibre layer IDs that have their own click
 * handlers. MapClickHandler reads this set on every click to avoid clearing
 * `selectedPlace` when one of these layers was the actual click target.
 *
 * Other components (e.g. MapStylePoiClickHandler, CategoryResultMarkers) add
 * layer IDs here when they mount and remove them when they unmount.
 */
export const INTERACTIVE_LAYER_IDS = new Set<string>([
  "category-results-layer",
  "mapillary-sequence-layer",
  "mapillary-photo-layer",
  "mapillary-pano-layer",
]);

const owners = new Map<string, number>();

/** Share click protection across SDK and overlay registrations, leaving host entries alone. */
export function retainInteractiveLayers(ids: readonly string[]): () => void {
  const retained = new Set(ids);
  for (const id of retained) {
    if (!owners.has(id) && INTERACTIVE_LAYER_IDS.has(id)) {
      retained.delete(id);
      continue;
    }
    owners.set(id, (owners.get(id) ?? 0) + 1);
    INTERACTIVE_LAYER_IDS.add(id);
  }
  return () => {
    for (const id of retained) {
      const remaining = (owners.get(id) ?? 1) - 1;
      if (remaining > 0) owners.set(id, remaining);
      else {
        owners.delete(id);
        INTERACTIVE_LAYER_IDS.delete(id);
      }
    }
    retained.clear();
  };
}
