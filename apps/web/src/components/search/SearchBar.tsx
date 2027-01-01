"use client";

import Box from "@mui/material/Box";
import InputBase from "@mui/material/InputBase";
import type { Theme } from "@mui/material/styles";
import useMediaQuery from "@mui/material/useMediaQuery";
import type { AutocompleteResult, LabeledPlace } from "@openmapx/core";
import {
  PANEL,
  useCategorySearchStore,
  useDataSourceStore,
  useDirectionsStore,
  useMapStore,
  usePlaceStore,
  useSearchStore,
  useSidebarStore,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useRef } from "react";
import { SEARCH_INPUT_ID } from "@/components/command-palette/constants";
import { NlpConsentDialog } from "@/components/ui/NlpConsentDialog";
import { usePlaceEnrichment } from "@/hooks/usePlaceEnrichment";
import { useMap } from "@/integration-api/map/MapContext";
import { launchTextSearch } from "@/lib/launchExplore";
import { SEARCH_BAR_HEIGHT } from "@/lib/layout";
import { useBackDismiss } from "@/lib/useBackDismiss";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { openTripFrom } from "@/stores/sharedTripStore";
import { suggestionListboxId, suggestionOptionId } from "./AutocompleteDropdown";
import { exploreFromNearbyRow, applySearchAction as runSearchAction } from "./applySearchAction";
import { SearchBarLeading, SearchBarTrailing } from "./SearchBarControls";
import { SearchBarFrame } from "./SearchBarFrame";
import { FullScreenSearchResults, InlineSearchResults, searchVisibility } from "./SearchResults";
import { resolveLabeledPlaceAction, resolveSearchAction, type SearchAction } from "./searchAction";
import {
  useDelayedBlur,
  useNearbyAnchor,
  usePendingStopSelection,
  useSettlePendingSubmission,
  useStopSearchSession,
  useSubmitAfterFlush,
  useSuggestionKeyboard,
  useViewportSnapshot,
} from "./searchBarHooks";
import {
  captureViewport,
  finishSubmit,
  type SearchEnterContext,
  submitSearch,
  submitStop,
} from "./searchEnter";
import type { NlpSubmissionContext, SearchBarSurface } from "./searchSubmission";
import { useSearchSubmission } from "./useSearchSubmission";
import { useSuggestionRows } from "./useSuggestionRows";
import { searchTextOf } from "./useTypedPoint";
import { VoiceSearchButton, type VoiceSearchHandle } from "./VoiceSearchButton";

export type { SearchBarSurface } from "./searchSubmission";

/**
 * The map-obstruction registry is keyed by id alone, so each surface needs its
 * own, otherwise the second bar to mount overwrites the first's entry and
 * either one's unmount deletes it.
 */
const OBSTRUCTION_ID: Record<SearchBarSurface, string> = {
  map: "search-bar",
  "street-level": "street-level-search-bar",
};

export interface SearchBarProps {
  surface?: SearchBarSurface;
}

export function SearchBar({ surface = "map" }: SearchBarProps) {
  const t = useTranslations("search");
  const locale = useLocale();
  const isMobile = useMediaQuery<Theme>((theme) => theme.breakpoints.down("sm"));
  const query = useSearchStore((s) => s.query);
  const isFocused = useSearchStore((s) => s.isFocused);
  const { setQuery, setIsFocused } = useSearchStore.getState();
  const { selectWithEnrichment, cancelEnrichment } = usePlaceEnrichment();
  const directionsOpen = useDirectionsStore((s) => s.isOpen);
  const { flyTo, fitBounds, mapRef } = useMap();
  const userLocation = useMapStore((s) => s.userLocation);
  const inputRef = useRef<HTMLInputElement>(null);
  const isComposingRef = useRef(false);
  // Nearby/Explore mode: a place is the anchor. Reuses this search bar, adding a
  // brand-coloured pill and routing selections to the place-anchored category search.
  const anchor = useNearbyAnchor(inputRef);
  const nearbyMode = anchor !== null;
  const { stopSearch, finish: finishStopSearch } = useStopSearchSession(inputRef);
  const submitAfterFlush = useSubmitAfterFlush(inputRef);
  const submission = useSearchSubmission({
    surface,
    query,
    locale,
    directionsOpen,
    cancelEnrichment,
    executeResolvedSubmit,
    captureViewport: () => captureViewport(mapRef.current),
    blurInput: () => inputRef.current?.blur(),
    searchText: (text) => launchTextSearch(mapRef.current, text),
  });
  const { nlp } = submission;
  const pendingStop = useRef<{ request: typeof stopSearch; query: string } | null>(null);
  const voice = useRef<VoiceSearchHandle>(null);
  const cancelLookup = () => {
    pendingStop.current = null;
    submission.cancelSubmission();
  };
  const cancelSubmission = () => {
    voice.current?.cancel();
    cancelLookup();
  };
  const { cancelBlur, handleBlur } = useDelayedBlur(() => {
    pendingStop.current = null;
    submission.cancelPending();
  });

  const { mapCenter, mapZoom } = useViewportSnapshot(mapRef);
  const suggestions = useSuggestionRows({
    query,
    locale,
    // Rows are asked for only while someone can see them or an Enter waits on them.
    suggesting: isFocused || submission.pending,
    submitted: submission.pending,
    mapCenter,
    mapZoom,
    nearbyMode,
    stopSearch: stopSearch !== null,
  });
  const rows = suggestions.rows;
  const q = query.trim();
  const visible = searchVisibility({
    focused: isFocused,
    nearbyMode,
    stopSearch: stopSearch !== null,
    query: q,
    rows,
    fetching: suggestions.fetching,
    offline: suggestions.offline !== undefined,
    shortfall: suggestions.shortfall !== null,
    syntheticResult: suggestions.syntheticResult,
    nlpShowCard: nlp.showCard,
    nlpPending: nlp.pending,
  });
  const keyboard = useSuggestionKeyboard({
    rows,
    open: visible.showSuggestions,
    canReopen: q.length > 0,
    isComposing: () => isComposingRef.current,
    onEscape: () => {
      cancelSubmission();
      setIsFocused(false);
    },
    onReopen: () => setIsFocused(true),
    onChoose: (row) => handleSelectAny(row),
  });

  const { settled, submitReady } = suggestions;
  useSettlePendingSubmission(submitReady, submission.settlePending);

  // Mobile: when the search is focused, the bar takes over the full viewport
  // Pure CSS transition: same component,same focus/dropdown state,
  // just a different layout.
  const fullScreen = isMobile && isFocused;

  const handleBack = () => {
    cancelSubmission();
    setIsFocused(false);
    inputRef.current?.blur();
    if (stopSearch) finishStopSearch();
  };
  // The full-screen search is a screen of its own on a phone; Back leaves it.
  useBackDismiss(fullScreen, handleBack);

  const updateQuery = (newValue: string) => {
    cancelSubmission();
    // In nearby mode keep the anchor (don't clearCategory. That would drop it);
    // the nearby dropdown re-filters and a selection relaunches the search.
    if (!nearbyMode) {
      // If user modifies the query while a category/data source is active, clear it
      const categories = useCategorySearchStore.getState();
      if (categories.activeCategory !== null) categories.clearCategory();
      const dataSources = useDataSourceStore.getState();
      if (dataSources.activeSource !== null) dataSources.setActiveSource(null);
    }
    keyboard.highlightRow(null);
    setQuery(newValue);
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    updateQuery(searchTextOf(e.target.value));
    // Typing again after Escape reopens the list.
    setIsFocused(true);
  };

  // A copied train connection is opened, not searched for; the field would join its lines.
  const handlePaste = (e: React.ClipboardEvent) => {
    if (stopSearch || !openTripFrom(e.clipboardData.getData("text"))) return;
    e.preventDefault();
    cancelSubmission();
    setIsFocused(false);
    inputRef.current?.blur();
  };

  const handleVoiceResult = (transcript: string, isFinal: boolean) => {
    // An interim result replaces the lookup but still needs the rest of the utterance.
    cancelLookup();
    setQuery(transcript);
    if (isFinal) submitAfterFlush();
  };

  // A past search runs again, the same as typing it and pressing Enter.
  const handleSelectRecent = (recent: string) => {
    cancelBlur();
    updateQuery(recent);
    setIsFocused(true);
    inputRef.current?.focus();
    // Choosing a stop lists the matches to pick from instead of running the search.
    if (!stopSearch) submitAfterFlush();
  };

  const handleClearRecent = () => {
    cancelBlur();
    useRecentSearchStore.getState().clear();
    setIsFocused(true);
    inputRef.current?.focus();
  };

  const applySearchAction = (action: SearchAction) =>
    runSearchAction(action, {
      input: inputRef.current,
      mapRef,
      flyTo,
      fitBounds,
      selectWithEnrichment,
      stopSearch,
      finishStopSearch,
      runRecent: handleSelectRecent,
    });

  const handleSelect = (result: AutocompleteResult, recordHistory = true) => {
    cancelSubmission();
    applySearchAction(
      resolveSearchAction(result, {
        query: q,
        stopSearch: stopSearch !== null,
        recordHistory,
        dataSourceCategoryIds: suggestions.dataSourceCategories.map((category) => category.id),
      }),
    );
  };

  const enter: SearchEnterContext = {
    query,
    inputRef,
    mapRef,
    anchor,
    rankedSuggestions: suggestions.rankedSuggestions,
    syntheticResult: suggestions.syntheticResult,
    namesPoint: suggestions.namesPoint,
    settled: submitReady,
    offline: suggestions.offline,
    shortfall: suggestions.shortfall,
    mapCenter,
    mapZoom,
    geocodeQuery: suggestions.geocodeQuery,
    geocodeResults: suggestions.geocodeResults,
    beginSubmission: submission.beginSubmission,
    deferSubmission: submission.deferSubmission,
    runSubmission: submission.runSubmission,
    startNlp: submission.startNlp,
    select: handleSelect,
    apply: applySearchAction,
    chooseRow: (row) => {
      setIsFocused(true);
      keyboard.highlightRow(row);
    },
  };

  // Stop picking runs while directions are open, outside the ordinary search
  // submission lifetime. A timeout must never pick a placeholder destination.
  usePendingStopSelection({
    pendingStop,
    stopSearch,
    query,
    isFocused,
    settled,
    onPickFirstStop: () => submitStop(rows, enter),
  });

  const handleSubmit = (e: React.FormEvent) => {
    // AuthDialog is portaled from the mobile account avatar inside this form.
    // React portal events follow the component tree, so its inner form's submit
    // reaches this handler unless we limit search handling to this form itself.
    if (e.target !== e.currentTarget) return;
    e.preventDefault();
    if (isComposingRef.current || !q) return;
    voice.current?.cancel();
    if (nearbyMode && suggestions.offline) return enter.chooseRow(rows[0]);
    if (!stopSearch) return submitSearch(enter);
    if (!settled && !suggestions.syntheticResult) {
      pendingStop.current = { request: stopSearch, query };
      return;
    }
    submitStop(rows, enter);
  };

  function executeResolvedSubmit(nlpContext: NlpSubmissionContext) {
    finishSubmit(nlpContext, enter);
  }

  // Nearby mode: route a category pick / free-text to the place-anchored search.
  const handleNearbySelect = (result: AutocompleteResult) => {
    cancelSubmission();
    if (!anchor) return;
    setIsFocused(false);
    inputRef.current?.blur();
    exploreFromNearbyRow(result, anchor, q, mapRef.current);
  };

  const handleSelectAny = (result: AutocompleteResult) => {
    if (nearbyMode) handleNearbySelect(result);
    else handleSelect(result);
  };

  // Cancel nearby search (the brand pill's ✕): exit nearby mode and reopen the
  // place the search was started from.
  const handleCancelNearby = () => {
    cancelSubmission();
    const place = anchor;
    useCategorySearchStore.getState().clearCategory();
    setQuery("");
    setIsFocused(false);
    if (place) {
      usePlaceStore.getState().setSelectedPlace(place);
      useSidebarStore.getState().openSidebar(PANEL.PLACE);
    }
  };

  const handleSelectLabeledPlace = (place: LabeledPlace) => {
    cancelSubmission();
    applySearchAction(resolveLabeledPlaceAction(place, stopSearch !== null));
  };

  if (directionsOpen && !stopSearch) return null;

  const listIdPrefix = OBSTRUCTION_ID[surface];
  const { highlightedIndex } = keyboard;
  const showDropdown = visible.showSuggestions;
  const showEmptySearch = visible.showEmpty;
  const nlpData = nlp.data;
  const results = {
    empty: {
      onSelectPlace: handleSelectLabeledPlace,
      onSelectRecent: handleSelectRecent,
      onClearRecent: handleClearRecent,
    },
    list: {
      showCoverage: !nearbyMode && !stopSearch && !suggestions.syntheticResult && q.length >= 3,
      offline: nearbyMode || suggestions.syntheticResult ? undefined : suggestions.offline,
      shortfall: suggestions.shortfall,
      rows,
      highlightedIndex,
      onHighlight: keyboard.highlightAt,
      onSelect: handleSelectAny,
      // Rows are measured from the person when located, else from the map centre.
      distanceReference: userLocation
        ? { kind: "user_location" as const, coordinates: userLocation }
        : mapCenter
          ? { kind: "search_area_center" as const, coordinates: mapCenter }
          : null,
      query: q,
      idPrefix: listIdPrefix,
      nlpCard:
        visible.showNlpCard && nlpData
          ? {
              intent: nlpData.intent,
              aiLabel: nlpData.ai ? nlpData.providerLabel : undefined,
              onActivate: nlp.activate,
            }
          : null,
      nlpParsing: nlp.pending && !stopSearch,
    },
    showSuggestions: showDropdown,
    showSkeleton: visible.showSkeleton,
  };
  const placeholder = stopSearch
    ? stopSearch.placeholder
    : anchor
      ? t("searchNearbyName", { name: anchor.name })
      : t("placeholder");
  // The list can also hold only a note, such as that nothing matches.
  const listShown = showDropdown && rows.length > 0;
  const activeOption = listShown && highlightedIndex >= 0;

  return (
    <>
      {!nearbyMode && nlp.showConsent && (
        <NlpConsentDialog
          open
          providers={nlp.consentProviders}
          onAccept={nlp.acceptConsent}
          onDecline={nlp.declineConsent}
        />
      )}
      {/* Full-screen backdrop on mobile while the search is focused: the
          bar and results panel float on this white surface, hiding the map
          and bottom sheet underneath. */}
      {fullScreen && (
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            bgcolor: "background.paper",
            zIndex: 12,
          }}
        />
      )}
      <SearchBarFrame
        obstructionId={OBSTRUCTION_ID[surface]}
        onMap={surface === "map"}
        isMobile={isMobile}
        fullScreen={fullScreen}
        focused={isFocused}
        openBelow={showDropdown || showEmptySearch}
        onFocusCapture={cancelBlur}
        onBlurCapture={handleBlur}
      >
        {/* Search input row */}
        <Box
          component="form"
          onSubmit={handleSubmit}
          sx={{
            display: "flex",
            alignItems: "center",
            height: SEARCH_BAR_HEIGHT,
            px: 0.5,
          }}
        >
          <SearchBarLeading fullScreen={fullScreen} isMobile={isMobile} onBack={handleBack} />
          <InputBase
            inputRef={inputRef}
            value={query}
            onChange={handleChange}
            onPaste={handlePaste}
            onKeyDown={keyboard.handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              isComposingRef.current = false;
            }}
            onFocus={() => setIsFocused(true)}
            placeholder={placeholder}
            inputProps={{
              id: SEARCH_INPUT_ID,
              "aria-label": t("ariaLabel"),
              role: "combobox",
              "aria-autocomplete": "list",
              "aria-expanded": listShown,
              "aria-controls": listShown ? suggestionListboxId(listIdPrefix) : undefined,
              "aria-activedescendant": activeOption
                ? suggestionOptionId(listIdPrefix, highlightedIndex)
                : undefined,
            }}
            sx={{
              flex: 1,
              typography: "body1",
              "& input": {
                padding: 0,
                paddingLeft: "8px",
              },
            }}
          />
          <VoiceSearchButton ref={voice} onStart={cancelLookup} onResult={handleVoiceResult} />
          <SearchBarTrailing
            fullScreen={fullScreen}
            nearbyMode={nearbyMode}
            hasQuery={query.length > 0}
            onCancelSubmission={cancelSubmission}
            onClear={() => {
              cancelSubmission();
              setQuery("");
              inputRef.current?.focus();
            }}
            onCancelNearby={handleCancelNearby}
          />
        </Box>
        {/* Skipped on mobile-fullscreen, where the results are a full-width
            sibling panel below the bar. */}
        {!fullScreen && <InlineSearchResults showEmpty={showEmptySearch} {...results} />}
      </SearchBarFrame>
      {fullScreen && (
        <FullScreenSearchResults
          showEmpty={q.length === 0 && !nearbyMode}
          {...results}
          onFocusCapture={cancelBlur}
          onBlurCapture={handleBlur}
        />
      )}
    </>
  );
}
