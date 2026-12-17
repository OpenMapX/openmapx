import type { AutocompleteResult, LabeledPlace, SavedList, SavedPlace } from "@openmapx/core";
import { makeId, normalizeSearchTerm, useSavedOwner } from "@openmapx/core";
import { savedPlaceContributorsForPlace } from "@openmapx/core/saved-place-contributors";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

// The offline mirror seeds the same owner-scoped queries. Never load a list
// just for search, and never fall back to another account's cache.
export function useCachedSavedPlaces() {
  const client = useQueryClient();
  const owner = useSavedOwner();
  const read = useCallback(() => {
    const lists = client.getQueryData<SavedList[]>(["savedLists", owner]);
    const current = lists && new Set(lists.map((list) => list.id));
    const places =
      owner === null
        ? []
        : client
            .getQueriesData<SavedPlace[]>({ queryKey: ["savedListPlaces", owner] })
            .flatMap(([[, , id], rows]) =>
              !current || current.has(String(id)) ? (rows ?? []) : [],
            );
    return { owner, places };
  }, [client, owner]);
  const [snapshot, setSnapshot] = useState(read);
  useEffect(() => {
    setSnapshot(read());
    return client.getQueryCache().subscribe(({ type, query }) => {
      const [root, account] = query.queryKey;
      if (
        account === owner &&
        (root === "savedListPlaces" || root === "savedLists") &&
        (type === "updated" || type === "removed")
      )
        setSnapshot(read());
    });
  }, [client, owner, read]);
  return snapshot.owner === owner ? snapshot.places : [];
}

export const savedRecord = Symbol("savedRecord");
type SavedRow = AutocompleteResult & { [savedRecord]: SavedPlace | LabeledPlace };

export function savedSuggestion(
  place: SavedPlace | LabeledPlace,
  label: string,
  query: string,
): SavedRow[] {
  if (
    ![label, place.name, place.address].some(
      (text) => text && normalizeSearchTerm(text).includes(query),
    )
  )
    return [];
  const labeled = "label" in place;
  return [
    {
      id: labeled ? `labeled-${place.id}` : `saved-${place.id}`,
      ids: place.ids ?? undefined,
      ...savedPlaceContributorsForPlace(place.fieldContributors),
      placeId:
        place.placeId ??
        makeId(labeled ? "label" : "saved", labeled ? { label: place.id } : { saved: place.id }),
      label,
      sublabel: labeled
        ? place.name + (place.address ? ` — ${place.address}` : "")
        : (place.address ?? undefined),
      coordinates: [place.lng, place.lat],
      type: "labeled_place",
      labelKey: labeled ? place.label : undefined,
      [savedRecord]: place,
    },
  ];
}
