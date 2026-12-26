"use client";

import { type LngLat, sharesPrefix } from "@openmapx/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useEffectEvent, useState } from "react";
import { OFFLINE_PACKAGE_CHANGED_EVENT } from "@/lib/offlineAreas/packageDownload";
import {
  type FoundNames,
  type OfflineNameIndex,
  openOfflineNames,
  searchNames,
} from "@/lib/offlineSearch";

/** When the downloaded areas can have changed. A window beside another one is focused, not shown. */
const VISIT_EVENTS = [OFFLINE_PACKAGE_CHANGED_EVENT, "focus", "visibilitychange"];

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
    if (names !== index) {
      setIndex(names);
      update({ kind: "opening" });
    }
    if (!names) return update({ kind: "no-areas" });
    const complete = await names.prepare(proximity, {
      signal,
      onProgress: (progress) => update({ kind: "preparing", ...progress }),
    });
    update({ kind: complete ? "ready" : "incomplete" });
  });
  // Areas can come and go in this window, and in another one until the person returns from it.
  // Every visit asks anew what is stored and searches again, without the rows found earlier.
  // Nobody listens while the search is closed, so opening it again is another visit.
  const [visit, setVisit] = useState(0);
  useEffect(() => {
    if (!active) return;
    const look = () => {
      if (document.visibilityState === "visible") setVisit((count) => count + 1);
    };
    for (const event of VISIT_EVENTS) window.addEventListener(event, look);
    return () => {
      for (const event of VISIT_EVENTS) window.removeEventListener(event, look);
      setVisit((count) => count + 1);
    };
  }, [active]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each visit looks at the areas again
  useEffect(() => {
    if (!active) return;
    const leave = new AbortController();
    void prepare(leave.signal);
    return () => leave.abort();
  }, [active, visit]);

  // The closest parts come first, so rows gain little from each later one:
  // they refresh after 1, 2, 4, 8, … parts and at the end.
  const stage = status.kind === "preparing" ? Math.floor(Math.log2(status.done)) : status.kind;
  const enabled = active && index !== undefined;
  const { data, isFetching, isPlaceholderData } = useQuery<FoundNames>({
    queryKey: ["offline-suggestions", query, locale, proximity, zoom, stage, visit],
    queryFn: ({ signal }) =>
      index
        ? searchNames(index, { query, locale, proximity, zoom, signal })
        : { rows: [], complete: true },
    enabled,
    networkMode: "always",
    refetchOnWindowFocus: false,
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[6] === visit && sharesPrefix(`${previousQuery.queryKey[1]}`, query)
        ? previous
        : undefined,
    gcTime: 0,
  });

  return {
    /** "incomplete" also when an area could not be read for this text. */
    status:
      status.kind === "ready" && enabled && data?.complete === false
        ? ({ kind: "incomplete" } satisfies OfflineSearchStatus)
        : status,
    suggestions: enabled ? data?.rows : undefined,
    /** Whether the search has ended, for the typed text and with every area it could read. */
    settled:
      status.kind === "no-areas" ||
      ((status.kind === "ready" || status.kind === "incomplete") &&
        !isFetching &&
        !isPlaceholderData),
  };
}
