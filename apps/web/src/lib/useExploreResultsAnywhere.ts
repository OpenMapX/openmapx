"use client";

import { useCategorySearchStore, useExploreResults, useTransitStops } from "@openmapx/core";
import { useQuery } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { useEffect } from "react";
import { create } from "zustand";
import { isUnanswered } from "@/lib/navigation/navigationConnectivity";
import { refreshOfflinePackageRuntime } from "@/lib/offlineAreas/runtime";
import { onOfflineAreaVisit } from "@/lib/offlineAreas/visits";
import {
  findCategoryPlaces,
  isOfflineCategory,
  openOfflineNames,
  stopLabelKey,
} from "@/lib/offlineSearch";
import type { TileKind } from "@/lib/offlineSearch/tileNames";
import { useNetworkStatus } from "@/lib/useNetworkStatus";
import { useOsmValueLabel } from "@/lib/useOsmValueLabel";

/** What a category search without a connection found on this device, or why it could not look. */
export type DeviceResultsStatus =
  | "searching"
  | "ready"
  /** Only the part around the middle of the map was searched. */
  | "around"
  /** Some map files cannot be read; the places come from the others. */
  | "incomplete"
  | "unreadable"
  | "no-areas"
  | "not-covered"
  | "not-on-maps";

const HAS_PLACES: ReadonlySet<DeviceResultsStatus> = new Set(["ready", "around", "incomplete"]);
const STATUS_OF_AREAS = {
  none: "not-covered",
  unreadable: "unreadable",
  some: "incomplete",
  all: "ready",
} as const;

/**
 * Whether the server left the last category search unanswered. The list, the
 * pins and the filters share it, also with a list that opens again meanwhile.
 */
const useServerGone = create(() => false);

/** The downloaded areas, looked up again whenever they can have changed. */
function useAreaIds(enabled: boolean) {
  const { data, refetch } = useQuery({
    queryKey: ["offline-areas"],
    queryFn: async () => {
      await refreshOfflinePackageRuntime();
      return (await (await openOfflineNames())?.packageIds()) ?? [];
    },
    enabled,
    networkMode: "always",
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  useEffect(
    () => (enabled ? onOfflineAreaVisit(() => void refetch()) : undefined),
    [enabled, refetch],
  );
  return data;
}

/** The places of a category in the downloaded areas. */
function useDeviceResults(category: string | null) {
  const locale = useLocale();
  const transit = useTranslations("transit");
  const valueLabel = useOsmValueLabel();
  const bbox = useCategorySearchStore((s) => s.searchBbox);
  const kindLabel = (kind: TileKind) => {
    const stop = stopLabelKey(kind);
    return stop ? transit(stop) : valueLabel("place", kind.subclass);
  };
  const onMaps = category !== null && isOfflineCategory(category);
  const areaIds = useAreaIds(onMaps && bbox !== null);
  const { data, isError } = useQuery({
    queryKey: ["offline-category", category, bbox, locale, areaIds],
    queryFn: async ({ signal }) => {
      const index = await openOfflineNames();
      if (!index || !category || !bbox) return null;
      return findCategoryPlaces(index, { category, bbox, locale, kindLabel, signal });
    },
    enabled: onMaps && bbox !== null && areaIds !== undefined,
    networkMode: "always",
    refetchOnWindowFocus: false,
  });
  let status: DeviceResultsStatus = "searching";
  if (!onMaps) status = "not-on-maps";
  else if (isError) status = "unreadable";
  else if (data === null) status = "no-areas";
  else if (data)
    status = data.clipped && data.areas === "all" ? "around" : STATUS_OF_AREAS[data.areas];
  return { status, ...(HAS_PLACES.has(status) && data) };
}

/**
 * The explore results, for a category from the downloaded areas while the
 * server does not answer. As in the search bar, it then stays out of reach
 * until it answers again, and this device only stands in where it can: with a
 * connection the failure is shown otherwise.
 */
export function useExploreResultsAnywhere(): ReturnType<typeof useExploreResults> & {
  /** Set while the results come from this device. */
  device?: DeviceResultsStatus;
} {
  const server = useExploreResults(useLocale());
  const { online } = useNetworkStatus();
  const category = useCategorySearchStore((s) =>
    s.mode === "category" && s.adHocFilter === null ? s.activeCategory : null,
  );
  const bbox = useCategorySearchStore((s) => s.searchBbox);
  const stops = useTransitStops(server.isTransitCategory ? bbox : null);
  const { data, error, partial } = server.isTransitCategory
    ? { ...stops, partial: stops.freshness?.isPartial }
    : { ...server, data: server.rawResults };

  const wasGone = useServerGone();
  // An empty list whose sources failed is no answer, but any other error is.
  const found = data !== undefined && !(partial && data.length === 0);
  const failed = isUnanswered(error) || (!online && !found);
  const answered = error ? !failed : found;
  const gone = category !== null && (failed || (wasGone && !answered));
  useEffect(() => useServerGone.setState(gone, true), [gone]);

  const device = useDeviceResults(gone ? category : null);
  if (!gone) return server;
  if (online && device.status !== "searching" && !HAS_PLACES.has(device.status)) return server;
  return {
    ...server,
    rawResults: device.places,
    // Nothing to filter by: the maps know neither opening hours nor attributes.
    filtered: device.places,
    providerFiltered: device.places,
    isLoading: device.status === "searching",
    isError: false,
    error: null,
    partial: false,
    truncated: device.truncated ?? false,
    total: device.total,
    relaxed: [],
    isTransitCategory: false,
    device: device.status,
  };
}
