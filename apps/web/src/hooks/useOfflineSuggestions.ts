"use client";

import { type LngLat, sharesPrefix } from "@openmapx/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import {
  type FoundNames,
  type OfflineNameIndex,
  openOfflineNames,
  searchNames,
} from "@/lib/offlineSearch";

/** What a search without a connection can use on this device. */
export type OfflineSearchStatus =
  | { kind: "opening" }
  | { kind: "no-areas" }
  /** The names of `done` in `total` parts of the areas can be searched so far. */
  | { kind: "preparing"; done: number; total: number }
  | { kind: "ready" }
  /** An area's map file cannot be read; the others can be searched. */
  | { kind: "incomplete" };

interface OfflineSuggestionsInput {
  /** The text to find in the downloaded areas, or "" while the server answers. */
  query: string;
  locale: string;
  proximity: LngLat | null;
  zoom: number | undefined;
}

/** Search rows from the names in the downloaded areas. */
export function useOfflineSuggestions({ query, locale, proximity, zoom }: OfflineSuggestionsInput) {
  const active = query.trim().length >= 2;
  const [index, setIndex] = useState<OfflineNameIndex>();
  const [status, setStatus] = useState<OfflineSearchStatus>({ kind: "opening" });

  const prepare = useEffectEvent(async (signal: AbortSignal) => {
    const update = (next: OfflineSearchStatus) => {
      if (!signal.aborted) setStatus(next);
    };
    const names = await openOfflineNames();
    if (signal.aborted) return;
    setIndex(names);
    if (!names) return update({ kind: "no-areas" });
    const complete = await names.prepare(proximity, {
      signal,
      onProgress: (progress) => update({ kind: "preparing", ...progress }),
    });
    update({ kind: complete ? "ready" : "incomplete" });
  });
  useEffect(() => {
    if (!active) return;
    const leave = new AbortController();
    void prepare(leave.signal);
    return () => leave.abort();
  }, [active]);

  // The closest parts come first, so rows gain little from each later one:
  // they refresh after 1, 2, 4, 8, … parts and at the end.
  const stage = status.kind === "preparing" ? Math.floor(Math.log2(status.done)) : status.kind;
  const enabled = active && index !== undefined;
  const { data, isFetching, isPlaceholderData } = useQuery<FoundNames>({
    queryKey: ["offline-suggestions", query, locale, proximity, zoom, stage],
    queryFn: ({ signal }) =>
      index
        ? searchNames(index, { query, locale, proximity, zoom, signal })
        : { rows: [], complete: true },
    enabled,
    networkMode: "always",
    // An area can have been removed in the tab the person comes back from.
    refetchOnWindowFocus: "always",
    placeholderData: (previous, previousQuery) =>
      sharesPrefix(`${previousQuery?.queryKey[1]}`, query) ? previous : undefined,
    gcTime: 0,
  });

  return {
    status:
      status.kind === "ready" && enabled && data?.complete === false
        ? ({ kind: "incomplete" } satisfies OfflineSearchStatus)
        : status,
    suggestions: enabled ? data?.rows : undefined,
    settled:
      status.kind === "no-areas" ||
      ((status.kind === "ready" || status.kind === "incomplete") &&
        !isFetching &&
        !isPlaceholderData),
  };
}
