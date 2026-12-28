import { afterEach, expect, it, vi } from "vitest";
import { restoreSavedPlace, savedPlaceToPlace } from "./openSavedPlace";

vi.mock("@/lib/navigation/trip/tripOwner", () => ({
  currentAccount: () => ({ data: { user: { id: "a" } } }),
}));

afterEach(() => vi.unstubAllGlobals());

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

it("reopens a place of a list another account shares after a reload", async () => {
  const place = {
    id: "0193e4a0-0000-7000-8000-000000000101",
    listId: "0193e4a0-0000-7000-8000-000000000001",
    name: "Lake",
    address: null,
    lat: 52,
    lng: 13,
    placeId: "osm:node/1",
  };
  const headers = { "cache-control": "private, no-store", pragma: "no-cache", vary: "Cookie" };
  const fetcher = vi.fn(async (url: string, _init: RequestInit) =>
    url.includes("/api/shares/received/")
      ? Response.json({ places: [place] }, { headers })
      : Response.json({ error: "List not found" }, { status: 404, headers }),
  );
  vi.stubGlobal("fetch", fetcher);
  const { savedRow } = savedPlaceToPlace(place);
  await expect(restoreSavedPlace("osm:node/1", `#savedRow=${savedRow}`)).resolves.toMatchObject({
    name: "Lake",
    savedRow,
  });
  // Another tab can have changed the account meanwhile; the server then refuses.
  expect(fetcher).toHaveBeenCalledTimes(2);
  for (const [, init] of fetcher.mock.calls)
    expect(new Headers(init.headers).get("x-openmapx-expected-user")).toBe("a");
});
