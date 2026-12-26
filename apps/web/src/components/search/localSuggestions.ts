import type {
  AutocompleteResult,
  LabeledPlace,
  LngLat,
  SavedList,
  SavedPlace,
} from "@openmapx/core";
import { makeId, normalizeSearchTerm, useSavedOwner } from "@openmapx/core";
import { savedPlaceContributorsForPlace } from "@openmapx/core/saved-place-contributors";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useState } from "react";

function samePlaces(a: readonly SavedPlace[], b: readonly SavedPlace[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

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
    const refresh = () =>
      setSnapshot((prev) => {
        const next = read();
        return prev.owner === next.owner && samePlaces(prev.places, next.places) ? prev : next;
      });
    refresh();
    return client.getQueryCache().subscribe(({ type, query }) => {
      const [root, account] = query.queryKey;
      if (
        account === owner &&
        (root === "savedListPlaces" || root === "savedLists") &&
        (type === "updated" || type === "removed")
      )
        refresh();
    });
  }, [client, owner, read]);
  return snapshot.owner === owner ? snapshot.places : [];
}

export const savedRecord = Symbol("savedRecord");
export type SavedRow = AutocompleteResult & { [savedRecord]: SavedPlace | LabeledPlace };

export function toSavedRow(
  place: SavedPlace | LabeledPlace,
  label: string,
  id?: string,
  placeId?: string,
  sublabel?: string,
  coordinates?: LngLat,
): SavedRow {
  const labeled = "label" in place;
  return {
    id: id ?? (labeled ? `labeled-${place.id}` : `saved-${place.id}`),
    ids: place.ids ?? undefined,
    ...savedPlaceContributorsForPlace(place.fieldContributors),
    placeId:
      placeId ??
      place.placeId ??
      makeId(labeled ? "label" : "saved", labeled ? { label: place.id } : { saved: place.id }),
    label,
    sublabel:
      sublabel !== undefined
        ? sublabel
        : labeled
          ? place.name + (place.address ? ` — ${place.address}` : "")
          : (place.address ?? undefined),
    coordinates: coordinates ?? [place.lng, place.lat],
    type: "labeled_place",
    labelKey: labeled ? place.label : undefined,
    [savedRecord]: place,
  };
}

export function savedSuggestion(
  place: SavedPlace | LabeledPlace,
  label: string,
  query: string,
): SavedRow[] {
  const matched =
    (label && normalizeSearchTerm(label).includes(query)) ||
    (place.name && place.name !== label && normalizeSearchTerm(place.name).includes(query)) ||
    (place.address &&
      place.address !== label &&
      place.address !== place.name &&
      normalizeSearchTerm(place.address).includes(query));
  if (!matched) return [];
  return [toSavedRow(place, label)];
}
