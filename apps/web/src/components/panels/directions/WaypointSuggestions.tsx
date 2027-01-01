"use client";

import Box from "@mui/material/Box";
import type { AutocompleteResult, LngLat } from "@openmapx/core";
import { useIntegrationRegistry } from "@openmapx/integration-framework/react";
import { AutocompleteDropdown } from "@/components/search/AutocompleteDropdown";
import { SearchShortfallNote } from "@/components/search/SearchShortfallNote";
import { SuggestionSkeleton } from "@/components/search/SuggestionSkeleton";
import type { SearchShortfallState } from "@/components/search/searchShortfall";
import { AttributionDetailsGroup } from "@/components/ui/AttributionDetailsGroup";
import { AttributionStrip } from "@/components/ui/AttributionStrip";
import { servedAttributions } from "@/lib/servedAttributions";

/** Ties the list to the stop field it belongs to; one is open at a time. */
export const STOP_SUGGESTIONS_ID = "stop-suggestions";

interface WaypointSuggestionsProps {
  suggestions: AutocompleteResult[];
  /** Set while the search has no place to offer. */
  shortfall: SearchShortfallState | null;
  /** Whether the first suggestions are on their way. */
  loading: boolean;
  query: string;
  userLocation: LngLat | null;
  highlightedIndex: number;
  onHighlight: (index: number) => void;
  onSelect: (result: AutocompleteResult) => void;
}

/** The focused stop field's suggestions or why there are none, credited to the sources that served them. */
export function WaypointSuggestions({
  suggestions,
  shortfall,
  loading,
  query,
  userLocation,
  highlightedIndex,
  onHighlight,
  onSelect,
}: WaypointSuggestionsProps) {
  const registry = useIntegrationRegistry();
  const attributions = servedAttributions(registry, suggestions);
  return (
    <Box
      sx={{
        position: "absolute",
        top: 0,
        left: 0,
        right: 0,
        bgcolor: "background.paper",
        zIndex: 2,
        boxShadow: "0 4px 12px var(--omx-shadow-soft)",
      }}
    >
      {shortfall && <SearchShortfallNote {...shortfall} />}
      {loading && <SuggestionSkeleton />}
      <AutocompleteDropdown
        suggestions={suggestions}
        onSelect={onSelect}
        highlightedIndex={highlightedIndex}
        onHighlight={onHighlight}
        idPrefix={STOP_SUGGESTIONS_ID}
        query={query}
        distanceReference={
          userLocation ? { kind: "user_location", coordinates: userLocation } : undefined
        }
      />
      {attributions.length > 0 && (
        <AttributionDetailsGroup>
          <AttributionStrip attributions={attributions} placeList inset />
        </AttributionDetailsGroup>
      )}
    </Box>
  );
}
