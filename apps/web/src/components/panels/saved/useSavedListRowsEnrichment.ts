"use client";

import {
  directPlaceDetailsId,
  type Place,
  type PlaceSelection,
  usePlaceDetails,
} from "@openmapx/core";
import { useLocale } from "next-intl";
import { type RefObject, useEffect, useState } from "react";

/**
 * Observes `[data-saved-place-key]` elements within `rootRef` so only rows near
 * the viewport trigger detail enrichment queries.
 */
export function useNearbySavedRows(rootRef: RefObject<HTMLDivElement | null>, rowToken: unknown) {
  const [nearby, setNearby] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    void rowToken;
    if (!rootRef.current || typeof IntersectionObserver === "undefined") return;
    const elements = rootRef.current.querySelectorAll("[data-saved-place-key]");
    if (elements.length === 0) return;
    const observer = new IntersectionObserver(
      (entries) => {
        setNearby((previous) => {
          const next = new Set(previous);
          for (const entry of entries) {
            const key = (entry.target as HTMLElement).dataset.savedPlaceKey;
            if (key) {
              if (entry.isIntersecting) next.add(key);
              else next.delete(key);
            }
          }
          return next;
        });
      },
      { rootMargin: "120px 0px" },
    );
    for (const row of elements) observer.observe(row);
    return () => observer.disconnect();
  }, [rootRef, rowToken]);

  return nearby;
}

/**
 * Runs `usePlaceDetails` for a single active saved-list row and reports its
 * settled result back to the list's bounded-concurrency queue.
 */
export function useSavedPlaceResolution(
  place: PlaceSelection,
  identity: string,
  onComplete: (key: string, place: Place | null | undefined) => void,
) {
  const locale = useLocale();
  // Match useMergedPlace's inputs so opening the card reuses this query.
  const detailsId = directPlaceDetailsId(place, false);
  const details = usePlaceDetails(
    detailsId,
    place.coordinates,
    place.name,
    locale,
    Boolean(place.address),
    place.savedReference,
  );
  useEffect(() => {
    if (details.isFetching) return;
    if (detailsId === null || details.isError) onComplete(identity, null);
    else if (details.data !== undefined || details.isPaused) onComplete(identity, details.data);
  }, [
    detailsId,
    details.data,
    details.isError,
    details.isFetching,
    details.isPaused,
    identity,
    onComplete,
  ]);
}
