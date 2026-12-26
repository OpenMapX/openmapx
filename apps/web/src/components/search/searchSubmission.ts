import type { AutocompleteResult, BoundingBox, LngLat, SearchResult } from "@openmapx/core";
import {
  enterAction,
  isPlausibleDestination,
  isTransitRawCategory,
  textMatchScore,
} from "@openmapx/core";
import { isConfidentPlaceMatch, typedAddressIn } from "@/lib/placeMatch";

export type SearchBarSurface = "map" | "street-level";

/** Explicit submission owns this snapshot even while suggestions or consent settle. */
export type NlpSubmissionContext = Readonly<{
  query: string;
  aiSearchEnabled: boolean;
  selectionRevision: number;
  mapCenter: LngLat | null;
  mapBbox: BoundingBox | null;
}>;

type SubmissionDecision =
  | { kind: "open-row"; row: AutocompleteResult }
  | { kind: "choose-row"; row: AutocompleteResult | undefined }
  | { kind: "open-geocode"; result: SearchResult; address: string | undefined; isTransit: boolean }
  | { kind: "search" };

/** Resolve plain Enter without applying selection, map or NLP effects. Ranking stays authoritative. */
export function decideSearchSubmission({
  query,
  rankedSuggestions,
  proximity,
  zoom,
  geocodeQuery,
  geocodeResults,
  offline = false,
  settled = true,
}: {
  query: string;
  rankedSuggestions: readonly AutocompleteResult[];
  proximity: LngLat | undefined;
  zoom: number | undefined;
  geocodeQuery: string;
  geocodeResults: readonly SearchResult[] | undefined;
  /** The rows are all there is: nothing can search the area. */
  offline?: boolean;
  /** Whether the rows answer exactly the typed text, rather than being the first or earlier ones. */
  settled?: boolean;
}): SubmissionDecision {
  const context = { query: query.trim(), proximity, zoom };
  // A place found later can be the one meant, so none is opened while an area is still read.
  if (offline && !settled) return { kind: "choose-row", row: rankedSuggestions[0] };
  const action = enterAction(rankedSuggestions, context);
  if (action.kind === "open") {
    const { row } = action;
    // This device guesses the street of a house, so only an address typed in full is opened.
    const guessed = offline && row.type === "address" && textMatchScore(row, context.query) < 1;
    return { kind: guessed ? "choose-row" : "open-row", row };
  }
  if (action.kind === "choose" || offline) return { kind: "choose-row", row: rankedSuggestions[0] };
  const first = action.weak && geocodeQuery === query ? geocodeResults?.[0] : undefined;
  if (first) {
    const isTransit = Boolean(first.rawCategory && isTransitRawCategory(first.rawCategory));
    const address = typedAddressIn(query, first.label);
    const isPreciseType = first.type !== "poi" || isTransit || address !== undefined;
    const asRow = {
      id: first.id,
      label: first.label,
      coordinates: first.coordinates,
      type: first.type,
      rawCategory: first.rawCategory,
    };
    if (
      isPreciseType &&
      isConfidentPlaceMatch(query.trim(), first) &&
      isPlausibleDestination(asRow, context)
    ) {
      // Keep the original record: selection needs source receipts and field provenance.
      return { kind: "open-geocode", result: first, address, isTransit };
    }
  }
  return { kind: "search" };
}
