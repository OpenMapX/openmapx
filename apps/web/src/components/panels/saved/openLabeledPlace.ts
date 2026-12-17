import type { LabeledPlace, LngLat } from "@openmapx/core";
import { PANEL, usePlaceStore, useSidebarStore } from "@openmapx/core";
import { savedPlaceToPlace } from "@/lib/openSavedPlace";

/** Opens a labelled place (Home, Work, a custom label) in the place panel and flies to it. */
export function openLabeledPlace(
  label: LabeledPlace,
  flyTo: (center: LngLat, zoom?: number) => void,
): void {
  usePlaceStore.getState().setSelectedPlace(savedPlaceToPlace(label));
  useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
  flyTo([label.lng, label.lat], 15);
}

/** The user's Home and Work, in that order, among their labelled places. */
export function homeAndWork(labels: readonly LabeledPlace[] | undefined) {
  return (["home", "work"] as const).flatMap((key) => {
    const label = labels?.find((l) => l.label.toLowerCase() === key);
    return label ? [{ key, label }] : [];
  });
}
