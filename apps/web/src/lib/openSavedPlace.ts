import {
  coordinateId,
  createPlace,
  expectedOwner,
  idsFromPrimary,
  type LabeledPlace,
  PANEL,
  type PlaceSelection,
  type PublicSharePlace,
  type ReceivedPlace,
  type SavedPlace,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import { savedPlaceContributorsForPlace } from "@openmapx/core/saved-place-contributors";
import {
  listSavedLabels,
  listSavedListPlaces,
  unwrapSavedResponse,
} from "@openmapx/core/saved-places-sdk";
import {
  listReceivedListPlaces,
  resolvePublicShare,
  SHARE_TOKEN_PATTERN,
  unwrapSharingResponse,
} from "@openmapx/core/sharing-sdk";
import { currentAccount } from "@/lib/navigation/trip/tripOwner";

/** A saved label belongs to search, never to a destination that can be shared. */
export function savedPlaceName(place: Pick<SavedPlace, "name" | "lng" | "lat">): string {
  return place.name.trim() || coordinateId([place.lng, place.lat]);
}

export function savedPlaceToPlace(
  place: ReceivedPlace | LabeledPlace | PublicSharePlace,
): PlaceSelection {
  const scheme = "label" in place ? "label" : "saved";
  const identity =
    idsFromPrimary(place.placeId) ??
    ("id" in place
      ? {
          primaryScheme: scheme,
          ids: { [scheme]: place.id },
        }
      : { primaryScheme: "coordinate", ids: { coordinate: coordinateId([place.lng, place.lat]) } });
  return {
    savedReference: true,
    savedRow:
      "listId" in place
        ? `${place.listId}:${place.id}`
        : "id" in place
          ? `label:${place.id}`
          : "shared",
    ...createPlace({
      ...identity,
      ids: { ...place.ids, ...identity.ids },
      ...savedPlaceContributorsForPlace(place.fieldContributors),
      name: savedPlaceName(place),
      address: place.address ?? "",
      coordinates: [place.lng, place.lat],
    }),
  };
}

/** The places of a list of the caller's, or of one another account shares with them. */
async function readableListPlaces(listId: string, options: RequestInit): Promise<ReceivedPlace[]> {
  const own = await listSavedListPlaces(listId, options);
  if (own.status !== 404) return unwrapSavedResponse(own).places;
  return unwrapSharingResponse(await listReceivedListPlaces(listId, options)).places;
}

// Fragments keep the locator out of HTTP requests and referrers. Re-read
// the authorized row so a revoked share or a deleted place cannot be replayed.
export async function restoreSavedPlace(id: string, hash: string) {
  const params = new URLSearchParams(hash.slice(1));
  const token = params.get("sharedPlace");
  if (token && new RegExp(SHARE_TOKEN_PATTERN).test(token)) {
    const result = await resolvePublicShare(token, { cache: "no-store" });
    if (result.status !== 200 || result.data.type !== "list") return;
    const matches = result.data.places.filter(
      (row) => (row.placeId ?? `coordinate:${coordinateId([row.lng, row.lat])}`) === id,
    );
    if (matches.length === 1 && matches[0]) return savedPlaceToPlace(matches[0]);
    return;
  }
  const locator = params.get("savedRow");
  if (!locator || !/^(?:label|[a-f0-9-]{36}):[a-f0-9-]{36}$/i.test(locator)) return;
  const [listId, rowId] = locator.split(":");
  if (!listId || !rowId) return;
  // The page belongs to nobody until the account is known. It then mounts
  // again and reads the link again.
  const userId = currentAccount()?.data?.user?.id;
  if (!userId) return;
  const options = expectedOwner(userId);
  const rows =
    listId === "label"
      ? unwrapSavedResponse(await listSavedLabels(options)).labels
      : await readableListPlaces(listId, options);
  const row = rows.find((item) => item.id === rowId);
  if (!row) return;
  const place = savedPlaceToPlace(row);
  return place.id === id ? place : undefined;
}

export function openSavedPlace(
  place: ReceivedPlace,
  flyTo: (coordinates: [number, number], zoom: number) => void,
) {
  usePlaceStore.getState().setSelectedPlace(savedPlaceToPlace(place));
  useSidebarStore.getState().openDetail(PANEL.PLACE_CARD);
  flyTo([place.lng, place.lat], 15);
}
