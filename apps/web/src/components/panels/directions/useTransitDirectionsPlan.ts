"use client";

import type { DirectionsState } from "@openmapx/core";
import {
  buildTransitPlanParams,
  itemAt,
  type TransitPlanQuery,
  transitChainQueryKey,
  transitItineraryKey,
  transitPlanQueryKey,
  useDirectionsStore,
  useTransitChainPlan,
  useTransitPlan,
} from "@openmapx/core";
import { contributorsForRecords } from "@openmapx/mobility-core/contributors";
import type { Freshness } from "@openmapx/mobility-core/freshness";
import type { TripItinerary } from "@openmapx/mobility-core/transit";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  findTransitItinerary,
  insertTransitItinerary,
  mergeTransitItineraryPage,
  sameTransitItinerary,
  selectTransitAlternative,
} from "./transitPlanPages";
import { useTransitPlanRequest } from "./useTransitPlanRequest";

export type TransitDirectionsSnapshot = Pick<
  DirectionsState,
  | "waypoints"
  | "transitDepartureTime"
  | "transitArrivalTime"
  | "transitPreferredModes"
  | "transitRoutePreference"
  | "transitAccessMode"
  | "wheelchairRequired"
  | "maxTransfers"
  | "transferBuffer"
  | "requireBikeTransport"
  | "bikeHillPreference"
  | "deutschlandticketOnly"
> & { enabled: boolean; timeMode: "now" | "depart" | "arrive" };

/** Paging state owned by exactly one routing query; a different query never inherits it. */
interface TransitPagingOwner {
  identity: string;
  token?: string;
  direction: "previous" | "next";
  /** The token at the other end of the list, which this page did not move. */
  otherEnd?: string;
}

/** Raw (undebounced) value of the time the active mode edits, so edits retire paging at once. */
function rawTimeIdentity(value: "now" | Date | null): string | number | null {
  return value instanceof Date ? value.getTime() : value;
}

export type TransitDirectionsPlan = ReturnType<typeof useTransitDirectionsPlan>;

/** Composes existing transit acquisition, page publication and captured navigation policy. */
export function useTransitDirectionsPlan(snapshot: TransitDirectionsSnapshot) {
  const { enabled, timeMode, transitDepartureTime, transitArrivalTime, transitRoutePreference } =
    snapshot;
  // An imported provider result owns its query until the next edit. Its stations
  // are not replacements for the user's stops or appointment windows.
  const selection = useDirectionsStore((s) => s.transitSelection);
  const reference = selection?.kind === "reference" ? selection.params : null;
  const search = selection?.kind === "search" ? selection.params : null;
  const pending = useDirectionsStore((s) => s.pendingTransitSelection);
  const [selectionToOpen, setSelectionToOpen] = useState<{
    index: number;
    itineraryKey: string;
    itinerary: TripItinerary;
    queryIdentity: string;
  } | null>(null);
  const lastPublication = useRef<{ data: unknown; identity: string } | null>(null);
  const itineraries = useDirectionsStore((s) => s.transitItineraries);
  const request = useTransitPlanRequest(snapshot);
  const { planArgs } = request;
  const origin = search?.origin ?? request.origin;
  const destination = search?.destination ?? request.destination;
  const transitDepartAtStr = request.departAt;
  const transitArriveByStr = request.arriveBy;
  const transitIsChained = !selection && request.isChained;
  const planningActive =
    enabled && (Boolean(search) || request.allWaypointsFilled) && !transitIsChained;

  // Page tokens are signed against the query that issued them, so paging belongs
  // to that query's canonical request. The serializer collapses equivalent
  // coordinates and option lists; an implicit time is a marker because the hook
  // reads the clock when it searches.
  const pagingIdentity = reference
    ? JSON.stringify(transitPlanQueryKey({ kind: "reference", params: reference }))
    : planningActive && origin && destination
      ? JSON.stringify([
          buildTransitPlanParams({
            origin,
            destination,
            time: transitArriveByStr ?? transitDepartAtStr ?? "now",
            arriveBy: transitArriveByStr !== undefined,
            ...planArgs,
          }),
          timeMode,
          rawTimeIdentity(
            timeMode === "depart"
              ? transitDepartureTime
              : timeMode === "arrive"
                ? transitArrivalTime
                : null,
          ),
        ])
      : "inactive";
  const [storedPaging, setStoredPaging] = useState<TransitPagingOwner>({
    identity: pagingIdentity,
    direction: "next",
  });
  // Retire a previous query's paging synchronously: an effect would first let one
  // render and request pair the changed inputs with the old token.
  let paging = storedPaging;
  if (storedPaging.identity !== pagingIdentity) {
    paging = { identity: pagingIdentity, direction: "next" };
    setStoredPaging(paging);
  }
  const transitPageToken = paging.token;
  const transitPageDirection = paging.direction;

  const queryForTime = (time: string, arriveBy: boolean): TransitPlanQuery | null =>
    reference
      ? { kind: "reference", params: reference }
      : origin && destination
        ? {
            kind: "search",
            params: {
              origin,
              destination,
              time,
              arriveBy,
              ...planArgs,
              pageToken: transitPageToken,
            },
          }
        : null;
  const currentQuery = queryForTime(
    transitArriveByStr ?? transitDepartAtStr ?? "now",
    Boolean(transitArriveByStr),
  );
  const rawTime =
    timeMode === "arrive"
      ? transitArrivalTime
      : timeMode === "depart"
        ? transitDepartureTime
        : null;
  const rawQuery = queryForTime(
    rawTime instanceof Date ? rawTime.toISOString() : "now",
    timeMode === "arrive" && rawTime instanceof Date,
  );
  const currentKey = currentQuery ? JSON.stringify(transitPlanQueryKey(currentQuery)) : "inactive";
  const rawKey = rawQuery ? JSON.stringify(transitPlanQueryKey(rawQuery)) : "inactive";
  const waitingForSelection = Boolean(pending && currentKey !== pending.requestKey);

  // While the picker settles, the previous time no longer owns the preview.
  const transitChainQuery = useTransitChainPlan(
    !selection && currentKey === rawKey ? request.chainRequest : null,
  );
  const queryIdentity =
    transitIsChained && request.chainRequest
      ? JSON.stringify(transitChainQueryKey(request.chainRequest))
      : pagingIdentity;
  const chainData =
    transitIsChained && !transitChainQuery.isError ? transitChainQuery.data : undefined;
  const chainPreview = useMemo(
    () =>
      chainData?.segments.length
        ? { legs: chainData.segments.flatMap(({ itinerary }) => itinerary.legs) }
        : null,
    [chainData],
  );

  const transitPlanQuery = useTransitPlan({
    enabled: !waitingForSelection,
    reference,
    origin: planningActive ? origin : null,
    destination: planningActive ? destination : null,
    departAt: transitDepartAtStr,
    arriveBy: transitArriveByStr,
    ...planArgs,
    pageToken: transitPageToken,
  });
  const { data: transitPlanData, freshness } = transitPlanQuery;
  // A page continues the list at its own end only.
  const pageTokens = {
    previous:
      transitPageToken && transitPageDirection === "next"
        ? paging.otherEnd
        : transitPlanData?.previousPageToken,
    next:
      transitPageToken && transitPageDirection === "previous"
        ? paging.otherEnd
        : transitPlanData?.nextPageToken,
  };
  const loadPage = (direction: "previous" | "next") => {
    const token = pageTokens[direction];
    if (!planningActive || reference || !token) return;
    const otherEnd = pageTokens[direction === "next" ? "previous" : "next"];
    // Only the rendered owner may advance; callbacks from an earlier query or page no-op.
    setStoredPaging((current) =>
      current === paging ? { identity: paging.identity, token, direction, otherEnd } : current,
    );
  };
  // Earlier and later pages share a list. Retain the envelope that supplied
  // each record without passing UI metadata into navigation or saved trips.
  const [freshnessByItinerary] = useState(() => new WeakMap<TripItinerary, Freshness>());
  const attributions = contributorsForRecords(itineraries);
  const queryOwner = useRef(pagingIdentity);
  queryOwner.current = pagingIdentity;
  const publishedOwner = useRef<string | null>(null);
  // What the person picked from this search. The first connection is active
  // without anybody having chosen it, and gives way to a newer first one.
  const chosen = useRef<{ identity: string; itinerary: TripItinerary } | null>(null);
  const choose = (itinerary: TripItinerary) => {
    chosen.current = { identity: pagingIdentity, itinerary };
  };
  const selectAlternative = (
    parent: TripItinerary,
    candidate: TripItinerary,
  ): TripItinerary | null => {
    if (queryOwner.current !== pagingIdentity) return null;
    const state = useDirectionsStore.getState();
    if (state.pendingTransitSelection) return null;
    const selected = selectTransitAlternative(state.transitItineraries, parent, candidate);
    if (!selected) return null;
    // The selection's index points into its own itinerary list.
    const itinerary = itemAt(selected.itineraries, selected.index, "selected itinerary");
    choose(itinerary);
    state.setTransitItineraries(selected.itineraries);
    state.setActiveItineraryIndex(selected.index);
    return itinerary;
  };
  useEffect(() => {
    const store = useDirectionsStore.getState();
    if (pending && rawKey !== pending.requestKey) {
      store.cancelTransitSelection(pending);
      return;
    }
    // A chain is a map preview, never a point-to-point itinerary that can be
    // selected, paged or handed to navigation. Retire the other plan on a switch.
    if (store.transitChainPreview !== chainPreview) {
      useDirectionsStore.setState({ transitChainPreview: chainPreview });
    }
    if (!planningActive && !reference) {
      lastPublication.current = null;
      publishedOwner.current = null;
      chosen.current = null;
      if (store.transitItineraries.length) store.setTransitItineraries([]);
      return;
    }
    if (waitingForSelection || !transitPlanData?.itineraries) return;
    const identity = `${currentKey}|${transitRoutePreference}|${transitPageDirection}`;
    if (
      lastPublication.current?.data === transitPlanData &&
      lastPublication.current.identity === identity
    )
      return;
    const active = store.transitItineraries[store.activeItineraryIndex];
    const sameSearch = publishedOwner.current === pagingIdentity;
    publishedOwner.current = pagingIdentity;
    if (freshness) {
      for (const item of transitPlanData.itineraries) freshnessByItinerary.set(item, freshness);
    }
    let items = mergeTransitItineraryPage({
      existing: transitPageToken ? store.transitItineraries : [],
      incoming: transitPlanData.itineraries,
      provider: transitPlanData.provider,
      page: transitPageToken ? transitPageDirection : "initial",
      preference: transitRoutePreference,
    });
    const held = chosen.current;
    if (
      !pending &&
      sameSearch &&
      held?.identity === pagingIdentity &&
      active &&
      sameTransitItinerary(active, held.itinerary)
    ) {
      const match = findTransitItinerary(items, active);
      // A newer answer can leave it out, as it does once the connection has left.
      if (match < 0) items = insertTransitItinerary(items, active, transitRoutePreference);
      chosen.current = { identity: pagingIdentity, itinerary: items[match] ?? active };
    }
    lastPublication.current = { data: transitPlanData, identity };
    store.setTransitItineraries(items, currentKey);
    if (pending) {
      const index = items.findIndex(
        (item) => transitItineraryKey(item, transitPlanData.provider) === pending.itineraryKey,
      );
      const itinerary = items[index];
      if (store.completeTransitSelection(pending) && itinerary) {
        store.setActiveItineraryIndex(index);
        chosen.current = { identity: pagingIdentity, itinerary };
        setSelectionToOpen({
          index,
          itineraryKey: pending.itineraryKey,
          itinerary,
          queryIdentity: pagingIdentity,
        });
      }
    } else if (sameSearch && active) {
      const index = findTransitItinerary(items, active);
      if (index >= 0) store.setActiveItineraryIndex(index);
    }
  }, [
    chainPreview,
    planningActive,
    reference,
    transitPlanData,
    freshness,
    freshnessByItinerary,
    pending,
    rawKey,
    currentKey,
    waitingForSelection,
    transitRoutePreference,
    transitPageToken,
    transitPageDirection,
    pagingIdentity,
  ]);

  return {
    queryIdentity,
    choose,
    selectAlternative,
    isChained: transitIsChained,
    isImported: Boolean(selection),
    planQuery: waitingForSelection
      ? { ...transitPlanQuery, data: undefined, isLoading: true, isFetching: true }
      : transitPlanQuery,
    selectionToOpen,
    chainQuery: transitChainQuery,
    itineraries,
    freshnessByItinerary,
    replanOptions: request.replanOptions,
    attributions,
    paging: {
      isPage: Boolean(transitPageToken),
      direction: transitPageDirection,
      previousToken: reference || waitingForSelection ? undefined : pageTokens.previous,
      nextToken: reference || waitingForSelection ? undefined : pageTokens.next,
      loadPrevious: () => loadPage("previous"),
      loadNext: () => loadPage("next"),
    },
  };
}
