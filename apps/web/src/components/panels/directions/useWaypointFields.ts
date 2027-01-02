import type { AutocompleteResult, LngLat } from "@openmapx/core";
import {
  sharesPrefix,
  useAutocomplete,
  useDebounce,
  useDirectionsStore,
  useMapStore,
  waypointPlace,
} from "@openmapx/core";
import { useLocale, useTranslations } from "next-intl";
import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useWaypointDrafts } from "@/components/panels/directions/useWaypointDrafts";
import { waypointPlaceholder } from "@/components/panels/directions/WaypointList";
import { STOP_SUGGESTIONS_ID } from "@/components/panels/directions/WaypointSuggestions";
import { suggestionListboxId, suggestionOptionId } from "@/components/search/AutocompleteDropdown";
import { useSuggestionKeyboard } from "@/components/search/searchBarHooks";
import { requestOutcome, useSearchShortfall } from "@/components/search/searchShortfall";
import { searchTextOf, useTypedPoint } from "@/components/search/useTypedPoint";
import { useManagedTimeout } from "@/hooks/useTimers";
import { useMapOptional } from "@/integration-api/map/MapContext";
import { useForegroundLocation } from "@/lib/mobile/useForegroundLocation";
import { useStopSearchStore } from "@/stores/stopSearchStore";
import { hasTypedStop } from "@/stores/waypointDraftStore";

/**
 * The directions panel's stop fields: typed drafts, focus, the suggestions
 * for the focused field, filling the origin from a fresh location fix, and
 * the stop whose schedule is being edited.
 */
export function useWaypointFields() {
  const t = useTranslations("directions");
  const locale = useLocale();
  const { isOpen, waypoints, setWaypoint, setWaypointSchedule, removeWaypoint } =
    useDirectionsStore(
      useShallow((s) => ({
        isOpen: s.isOpen,
        waypoints: s.waypoints,
        setWaypoint: s.setWaypoint,
        setWaypointSchedule: s.setWaypointSchedule,
        removeWaypoint: s.removeWaypoint,
      })),
    );
  const userLocation = useMapStore((s) => s.userLocation);
  const mapContext = useMapOptional();
  const [focusedField, setFocusedField] = useState<number | null>(null);
  // A choice or Escape closes the suggestions while the field keeps the focus.
  const [listClosed, setListClosed] = useState(false);
  // Enter was pressed and waits for the suggestions for the typed text.
  const [entered, setEntered] = useState(false);
  const [scheduleEditIndex, setScheduleEditIndex] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const { values: inputValues, setDraft, clearDraft, replacedStop } = useWaypointDrafts(waypoints);
  const blurTimer = useManagedTimeout();

  const myLocationLabel = t("myLocation");
  const requestFix = useForegroundLocation();
  // A fix that arrived while the origin held typed text. If that text is
  // emptied the fix still answers where the person is, so it fills the origin
  // then.
  const withheldFix = useRef<{ originId: string; location: LngLat } | null>(null);
  useEffect(() => {
    withheldFix.current = null;
    if (!isOpen || useDirectionsStore.getState().transitSelection) return;
    const requestedOrigin = useDirectionsStore.getState().waypoints[0];
    if (!requestedOrigin || requestedOrigin.coords !== null) return;

    let active = true;
    // Through the adapter, so the installed shell answers from the one location
    // producer it already owns rather than opening a second one.
    void requestFix({ maxAgeMs: 0 }).then((result) => {
      if (!active || result.status !== "ok") return;
      const directions = useDirectionsStore.getState();
      const origin = directions.waypoints[0];
      if (
        !directions.isOpen ||
        directions.transitSelection ||
        origin?.id !== requestedOrigin.id ||
        origin.coords !== null
      )
        return;
      const location: LngLat = [result.fix.lng, result.fix.lat];
      useMapStore.getState().setUserLocation(location);
      // Text being typed into the origin is the person's own choice of start.
      if (hasTypedStop(origin.id)) {
        withheldFix.current = { originId: origin.id, location };
        return;
      }
      setWaypoint(0, location, myLocationLabel);
    });

    return () => {
      active = false;
    };
  }, [isOpen, myLocationLabel, setWaypoint, requestFix]);

  // Autocomplete for the currently focused waypoint input
  const suggesting = focusedField !== null && !listClosed;
  const activeQuery = suggesting ? (inputValues[focusedField] ?? "") : "";
  const debouncedActiveQuery = useDebounce(activeQuery, 300);
  // Rank suggestions near the visible map. A cheap ref read each render; the
  // hook rounds the point, so small pans keep the same query key.
  const suggestionMap = mapContext?.mapRef.current;
  const suggestionCenter = suggestionMap?.getCenter();
  const suggestionBias =
    suggestionMap && suggestionCenter
      ? {
          proximity: [suggestionCenter.lng, suggestionCenter.lat] as LngLat,
          zoom: suggestionMap.getZoom(),
        }
      : null;
  const typedPoint = useTypedPoint({
    text: activeQuery.trim(),
    locale,
    enabled: suggesting,
    mapCenter: suggestionBias?.proximity ?? null,
  });
  // The delayed text can still be that of the field left just now, or of text since emptied.
  const searched =
    !typedPoint.isPoint && activeQuery.trim() && sharesPrefix(debouncedActiveQuery, activeQuery)
      ? debouncedActiveQuery.trim()
      : "";
  const search = useAutocomplete(searched, locale, suggestionBias);
  const found = searched ? (search.data ?? []) : [];
  const suggestions = typedPoint.isPoint ? (typedPoint.row ? [typedPoint.row] : []) : found;
  const showSuggestions = suggesting && suggestions.length > 0;
  /** Whether the suggestions are those for the text as typed. */
  const settled = typedPoint.isPoint
    ? typedPoint.ready
    : debouncedActiveQuery === activeQuery && !search.isFetching && !search.isPlaceholderData;
  // A chosen stop is not being searched for, so it needs no match.
  const focusedStop = focusedField === null ? undefined : waypoints[focusedField];
  const typed = focusedStop && !focusedStop.coords && !focusedStop.label ? activeQuery.trim() : "";
  const shortfallKind = useSearchShortfall(
    typed,
    typedPoint.isPoint
      ? typedPoint.outcome
      : settled
        ? requestOutcome(search, suggestions.length > 0)
        : undefined,
  );
  const shortfall = shortfallKind && {
    kind: shortfallKind,
    pending: !settled,
    retry: () => {
      if (typedPoint.isPoint) typedPoint.retry();
      else void search.refetch();
    },
  };
  /** Whether the first suggestions for the typed text are on their way. */
  const loading = typed.length >= 2 && !settled && !showSuggestions && !shortfall;
  const listOpen = showSuggestions || shortfall !== null || loading;

  const fillMyLocation = useCallback(() => {
    if (!userLocation) return;
    const origin = waypoints[0];
    if (origin) clearDraft(origin.id);
    setWaypoint(0, userLocation, myLocationLabel);
  }, [userLocation, waypoints, clearDraft, setWaypoint, myLocationLabel]);

  // The dropdown must outlive the blur long enough for a click on a suggestion,
  // but a pending blur belongs to the field that fired it, not the next one.
  const onBlur = useCallback(() => {
    setEntered(false);
    blurTimer.schedule(() => {
      setFocusedField(null);
    }, 150);
  }, [blurTimer]);

  // On a phone the stop card opens a full-screen search; on desktop the
  // suggestions open under the field.
  const onFocus = useCallback(
    (index: number) => {
      blurTimer.cancel();
      setFocusedField(index);
      setListClosed(false);
    },
    [blurTimer],
  );

  /** Puts back the stop that was chosen before its field was typed in. */
  const restoreStop = useCallback(
    (index: number) => {
      const waypoint = waypoints[index];
      const replaced = waypoint && replacedStop(waypoint.id);
      if (!replaced) return;
      clearDraft(waypoint.id);
      setWaypoint(index, replaced.coords, replaced.label, replaced.place);
      // Choosing a place drops the zone of the stop's times; this is still the same place.
      if (replaced.schedule) setWaypointSchedule(index, replaced.schedule);
    },
    [waypoints, replacedStop, clearDraft, setWaypoint, setWaypointSchedule],
  );

  const onInputChange = useCallback(
    (index: number, value: string) => {
      const waypoint = waypoints[index];
      if (!waypoint) return;
      setListClosed(false);
      setEntered(false);
      const withheld = withheldFix.current;
      if (value.trim() === "" && withheld?.originId === waypoint.id && waypoint.coords === null) {
        withheldFix.current = null;
        clearDraft(waypoint.id);
        setWaypoint(index, withheld.location, myLocationLabel);
        return;
      }
      const text = value && searchTextOf(value);
      const earlier = replacedStop(waypoint.id);
      if (earlier && text === earlier.label) {
        restoreStop(index);
        return;
      }
      // Text names no place until a suggestion is chosen. Left in place, the
      // earlier stop would still be planned, drawn, shared and navigated to
      // under a field that says something else.
      const replaced = waypoint.coords ? waypoint : earlier;
      if (waypoint.coords || waypoint.label) setWaypoint(index, null, "");
      if (text || replaced) setDraft(waypoint.id, { text, replaced });
      else clearDraft(waypoint.id);
    },
    [waypoints, replacedStop, restoreStop, setDraft, clearDraft, setWaypoint, myLocationLabel],
  );

  const selectSuggestion = (result: AutocompleteResult) => {
    if (!result.coordinates || focusedField === null) return;
    const { label, coordinates } = result;
    const waypoint = waypoints[focusedField];
    if (waypoint) clearDraft(waypoint.id);
    setWaypoint(focusedField, coordinates, label, waypointPlace(result));
    setListClosed(true);
  };

  const keyboard = useSuggestionKeyboard({
    rows: suggestions,
    open: listOpen,
    canReopen: focusedField !== null && Boolean(inputValues[focusedField]?.trim()),
    isComposing: () => false,
    onEscape: () => {
      setListClosed(true);
      setEntered(false);
    },
    onReopen: () => setListClosed(false),
    onChoose: selectSuggestion,
    onEnter: () => {
      if (!focusedStop || !hasTypedStop(focusedStop.id)) return;
      // Escape may have closed the list whose first row Enter takes.
      setListClosed(false);
      if (settled && shortfall && shortfall.kind !== "none") shortfall.retry();
      else setEntered(true);
    },
  });

  // Enter alone takes the first suggestion, as the phone's stop search does,
  // but only for typed text: a chosen stop stays as it is.
  const chooseFirst = useEffectEvent(() => {
    const waypoint = focusedField === null ? undefined : waypoints[focusedField];
    if (waypoint && hasTypedStop(waypoint.id) && suggestions[0]) selectSuggestion(suggestions[0]);
  });
  useEffect(() => {
    if (!entered || !settled) return;
    setEntered(false);
    chooseFirst();
  }, [entered, settled]);

  /** What makes a field a combobox with the suggestions as its list. */
  const inputProps = (index: number) => {
    const open = showSuggestions && index === focusedField;
    return {
      role: "combobox",
      autoComplete: "off",
      "aria-autocomplete": "list",
      "aria-expanded": open,
      "aria-controls": open ? suggestionListboxId(STOP_SUGGESTIONS_ID) : undefined,
      "aria-activedescendant":
        open && keyboard.highlightedIndex >= 0
          ? suggestionOptionId(STOP_SUGGESTIONS_ID, keyboard.highlightedIndex)
          : undefined,
      onKeyDown: keyboard.handleKeyDown,
    } as const;
  };

  const onRemove = useCallback(
    (index: number) => {
      const waypoint = waypoints[index];
      if (waypoint) clearDraft(waypoint.id);
      removeWaypoint(index);
    },
    [waypoints, clearDraft, removeWaypoint],
  );

  const focusWaypoint = (index: number) => {
    listRef.current?.querySelectorAll("input")[index]?.focus();
  };

  // A phone chooses a stop in the main full-screen search, as a search
  // that fills the stop instead of opening the place.
  const openStopSearch = (index: number) => {
    const waypoint = waypoints[index];
    if (!waypoint) return;
    useStopSearchStore.getState().open({
      initialQuery: inputValues[index] ?? "",
      placeholder: waypointPlaceholder(t, index, waypoints.length),
      onPick: ({ coordinates, label, place }) => {
        clearDraft(waypoint.id);
        setWaypoint(index, coordinates, label, place);
      },
    });
  };

  return {
    listRef,
    inputValues,
    onInputChange: (index: number, value: string) => {
      keyboard.highlightRow(null);
      onInputChange(index, value);
    },
    onFocus: (index: number) => {
      keyboard.highlightRow(null);
      onFocus(index);
    },
    onBlur,
    onRemove,
    replacedStop,
    restoreStop,
    onUseMyLocation: userLocation ? fillMyLocation : undefined,
    focusWaypoint,
    openStopSearch,
    suggestions,
    suggestionQuery: activeQuery,
    shortfall,
    loading,
    listOpen,
    highlightedIndex: keyboard.highlightedIndex,
    highlightAt: keyboard.highlightAt,
    inputProps,
    selectSuggestion,
    userLocation,
    scheduleEditIndex,
    editSchedule: setScheduleEditIndex,
  };
}
