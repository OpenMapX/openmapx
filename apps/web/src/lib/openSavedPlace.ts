import {
  coordinateId,
  createPlace,
  idsFromPrimary,
  type LabeledPlace,
  PANEL,
  type SavedPlace,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import { savedPlaceContributorsForPlace } from "@openmapx/core/saved-place-contributors";

export function savedPlaceToPlace(place: SavedPlace | LabeledPlace) {
  const scheme = "label" in place ? "label" : "saved";
  const identity = (place.placeId ? idsFromPrimary(place.placeId) : null) ?? {
    primaryScheme: scheme,
    ids: { [scheme]: place.id },
  };
  return {
    savedReference: true,
    ...createPlace({
      ...identity,
      ids: { ...place.ids, ...identity.ids },
      ...savedPlaceContributorsForPlace(place.fieldContributors),
      name: place.name || ("label" in place ? place.label : coordinateId([place.lng, place.lat])),
      address: place.address ?? "",
      coordinates: [place.lng, place.lat],
    }),
  };
}

export function openSavedPlace(
  place: SavedPlace,
  flyTo: (coordinates: [number, number], zoom: number) => void,
) {
  usePlaceStore.getState().setSelectedPlace(savedPlaceToPlace(place));
  useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
  flyTo([place.lng, place.lat], 15);
}
