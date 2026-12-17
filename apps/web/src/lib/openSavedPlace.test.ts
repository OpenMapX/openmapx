import { expect, it } from "vitest";
import { savedPlaceToPlace } from "./openSavedPlace";

it("reopens a saved restaurant or label with its original identities and credits", () => {
  const ids = { osm: "node/1", overture: "00000000-0000-4000-8000-000000000001" };
  const credit = { sourceId: "osm", name: "OpenStreetMap" };
  const location = {
    id: "row",
    placeId: "osm:node/1",
    ids,
    name: "Cafe",
    address: "Main Street",
    lat: 51,
    lng: 6,
    fieldContributors: { name: [credit] },
  };
  for (const row of [
    { ...location, label: "Lunch", icon: null },
    { ...location, listId: "list", createdAt: "2026-01-01T00:00:00Z", note: null, sortOrder: 0 },
  ]) {
    expect(savedPlaceToPlace(row)).toMatchObject({
      id: location.placeId,
      ids,
      primaryScheme: "osm",
      coordinates: [6, 51],
      name: "Cafe",
      address: "Main Street",
      savedReference: true,
      fieldContributors: { name: [credit] },
    });
  }
});
