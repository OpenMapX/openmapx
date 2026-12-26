import type { SearchResult } from "@openmapx/core";
import { API_ENDPOINTS, ApiClientError, apiClient } from "@openmapx/core";
import { waitFor } from "@testing-library/react";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { parseGeojson } from "./geojson";
import { resolveImportPlaces } from "./resolve";
import type { ImportList } from "./types";

function firstList(lists: readonly ImportList[]): ImportList {
  const [list] = lists;
  assert.isDefined(list, "an import list");
  return list;
}

function firstPlace(lists: readonly ImportList[]): ImportList["places"][number] {
  const [place] = firstList(lists).places;
  assert.isDefined(place, "a place in the first list");
  return place;
}

const result = (overrides: Partial<SearchResult> = {}): SearchResult => ({
  id: "osm:node:1",
  label: "Café West, Berlin",
  name: "Café West",
  coordinates: [13, 52],
  confidence: 1,
  type: "poi",
  provider: "geocoding-photon",
  ...overrides,
});
const lists = (status: "approximate" | "needsLookup" = "approximate"): ImportList[] => [
  {
    name: "Trip",
    source: "Trip.csv",
    places: [
      { name: "Cafe West", status, ...(status === "approximate" ? { lat: 52, lng: 13 } : {}) },
    ],
  },
];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
describe("import coordinate resolution", () => {
  it("waits out a geocoding 429 and retries instead of leaving the place unresolved", async () => {
    vi.useFakeTimers();
    const get = vi
      .spyOn(apiClient, "get")
      .mockRejectedValueOnce(new ApiClientError(429, null, 3))
      .mockResolvedValue([result()]);
    const pending = resolveImportPlaces(lists(), { signal: new AbortController().signal });

    await vi.advanceTimersByTimeAsync(2_999);
    expect(get).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const resolved = await pending;

    expect(get).toHaveBeenCalledTimes(2);
    expect(firstPlace(resolved)).toMatchObject({ status: "located" });
  });
  it("stops waiting when the import is cancelled", async () => {
    vi.useFakeTimers();
    vi.spyOn(apiClient, "get").mockRejectedValue(new ApiClientError(429, null, 30));
    const controller = new AbortController();
    const pending = resolveImportPlaces(lists(), { signal: controller.signal });
    const outcome = pending.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(1_000);
    controller.abort(new DOMException("Cancelled", "AbortError"));

    expect(await outcome).toMatchObject({ name: "AbortError" });
  });
  it("uses our API with language/proximity and retains served source evidence", async () => {
    const get = vi.spyOn(apiClient, "get").mockResolvedValue([result()]);
    const resolved = await resolveImportPlaces(lists(), {
      lang: "de",
      signal: new AbortController().signal,
    });
    expect(get).toHaveBeenCalledWith(
      API_ENDPOINTS.geocode,
      { q: "Cafe West", lang: "de", lat: "52.00", lng: "13.00" },
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(firstPlace(resolved)).toMatchObject({
      status: "located",
      lat: 52,
      lng: 13,
      placeId: "osm:node:1",
      geocoder: { provider: "geocoding-photon" },
    });
  });
  it("replaces only coordinate ownership with the matched coordinate receipts", async () => {
    const old = { sourceId: "file", name: "File publisher" };
    const geo = { sourceId: "geo", name: "Coordinate publisher" };
    const hidden = { sourceId: "hidden", name: "Hidden name publisher" };
    vi.spyOn(apiClient, "get").mockResolvedValue([
      result({
        contributors: [hidden],
        fieldContributors: { name: [hidden], coordinates: [geo], "coordinates.0": [] },
      }),
    ]);
    const input = lists();
    firstPlace(input).fieldContributors = { name: [old], address: [], lat: [old], lng: [old] };
    expect(firstPlace(await resolveImportPlaces(input)).fieldContributors).toEqual({
      name: [old],
      address: [],
      lat: [geo],
      lng: [],
    });
    expect(firstPlace(input).fieldContributors?.lat).toEqual([old]);
  });
  it.each([
    ["credited", [{ sourceId: "geo", name: "Coordinate publisher" }]],
    ["uncredited", undefined],
  ])(
    "marks a file's own name and address as needing no credit beside a %s match",
    async (_, geo) => {
      vi.spyOn(apiClient, "get").mockResolvedValue([result({ contributors: geo })]);
      const input = lists();
      Object.assign(firstPlace(input), { address: "Main Street 1", note: "Try the cake" });
      expect(firstPlace(await resolveImportPlaces(input))).toMatchObject({
        name: "Cafe West",
        address: "Main Street 1",
        note: "Try the cake",
        placeId: "osm:node:1",
        fieldContributors: { name: [], address: [], ...(geo && { lat: geo, lng: geo }) },
      });
    },
  );
  it.each([
    ["no credits", undefined, { name: [], address: [] }],
    [
      "credits that cannot be read",
      { name: [{ sourceId: "publisher", name: "Publisher" }], openingHours: [] },
      {},
    ],
  ])(
    "tells a file with %s apart when it needs a lookup",
    async (_, fieldContributors, expected) => {
      vi.spyOn(apiClient, "get").mockResolvedValue([result({ address: "Main Street 1" })]);
      const input = parseGeojson(
        {
          features: [
            {
              geometry: { type: "Point", coordinates: [0, 0] },
              properties: {
                google_maps_url: "https://www.google.com/maps/search/Cafe+West",
                Title: "Cafe West",
                address: "Main Street 1",
                fieldContributors,
              },
            },
          ],
        },
        "Saved Places.json",
      );
      expect(firstPlace(input).status).toBe("needsLookup");
      const place = firstPlace(await resolveImportPlaces(input));
      expect(place).toMatchObject({ name: "Cafe West", status: "located" });
      expect(place.fieldContributors).toEqual(expected);
    },
  );
  it("clears old coordinate receipts when a new match has unknown ownership", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue([result()]);
    const input = lists();
    firstPlace(input).fieldContributors = { name: [], lat: [{ sourceId: "old", name: "Old" }] };
    expect(firstPlace(await resolveImportPlaces(input)).fieldContributors).toEqual({ name: [] });
  });
  it("leaves exact file captures untouched without lookup", async () => {
    const get = vi.spyOn(apiClient, "get");
    const input = lists();
    firstPlace(input).status = "exact";
    firstPlace(input).fieldContributors = { lat: [], lng: [] };
    expect(await resolveImportPlaces(input)).toEqual(input);
    expect(get).not.toHaveBeenCalled();
  });
  it.each([
    result({ coordinates: [13.1, 52] }),
    result({ name: "Different shop", label: "Different shop, Berlin" }),
  ])("rejects distant or mismatched results", async (match) => {
    vi.spyOn(apiClient, "get").mockResolvedValue([match]);
    expect(firstPlace(await resolveImportPlaces(lists()))).toMatchObject({
      status: "approximate",
      lat: 52,
      lng: 13,
    });
  });
  it("never auto-locates an unhinted name-only chain from provider confidence", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue([
      result({
        name: "Starbucks",
        label: "Starbucks, Berlin",
        address: "Alexanderplatz 1, 10178 Berlin",
      }),
    ]);
    const value = lists("needsLookup");
    firstPlace(value).name = "Starbucks";
    expect(firstPlace(await resolveImportPlaces(value)).status).toBe("unresolved");
  });
  it.each([
    ["Rua Augusta 20, 1100 Lisbon", "Rua Augusta 20, 1100 Lisbon", "Cafe West", "located"],
    ["Rua Augusta 20, 1100 Lisbon", "Rua Augusta 21, 1100 Lisbon", "Cafe West", "unresolved"],
    ["Rua Augusta 20, 1100 Lisbon", "Rua Augusta 20, 1101 Lisbon", "Cafe West", "unresolved"],
    ["Main Road 20, SW1A London", "Main Road 20, SW1B London", "Cafe West", "unresolved"],
    ["Rua Augusta 20, 1100 Lisbon", "", "Cafe West", "unresolved"],
    ["Rua Augusta 20, 1100 Lisbon", "Rua Augusta 20, 1100 Lisbon", "Other cafe", "unresolved"],
  ])(
    "requires a matching address and name without a hint: %s / %s / %s",
    async (address, candidateAddress, name, status) => {
      vi.spyOn(apiClient, "get").mockResolvedValue([
        result({
          name,
          address: candidateAddress,
          label: "Cafe West, Rua Augusta 20, 1100 Lisbon",
          confidence: 1,
        }),
      ]);
      const value = lists("needsLookup");
      firstPlace(value).address = address;
      expect(firstPlace(await resolveImportPlaces(value)).status).toBe(status);
    },
  );
  it("requires the house number for an address-only lookup", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue([
      result({ name: "Main Street 12", label: "Main Street 12, Berlin", type: "address" }),
    ]);
    const value = lists("needsLookup");
    firstList(value).places[0] = {
      name: "Main Street 20",
      address: "Main Street 20",
      status: "needsLookup",
    };
    expect(firstPlace(await resolveImportPlaces(value)).status).toBe("unresolved");
  });
  it("accepts a matching address-only result regardless of provider confidence", async () => {
    vi.spyOn(apiClient, "get").mockResolvedValue([
      result({
        confidence: 0,
        name: "City Hall",
        label: "Main Street 20, Berlin",
        address: "Main Street 20, Berlin",
      }),
    ]);
    const value = lists("needsLookup");
    firstList(value).places[0] = {
      name: "Main Street 20",
      address: "Main Street 20",
      status: "needsLookup",
    };
    expect(firstPlace(await resolveImportPlaces(value)).status).toBe("located");
  });
  it("bounds concurrency at three, deduplicates identical queries, and reports progress", async () => {
    let active = 0;
    let maximum = 0;
    const release: (() => void)[] = [];
    const get = vi.spyOn(apiClient, "get").mockImplementation(async () => {
      active++;
      maximum = Math.max(maximum, active);
      await new Promise<void>((resolve) => release.push(resolve));
      active--;
      return [] as never;
    });
    const value = lists("needsLookup");
    firstList(value).places = Array.from({ length: 7 }, (_, i) => ({
      name: `Place ${i % 6}`,
      status: "needsLookup",
    }));
    const onProgress = vi.fn();
    const pending = resolveImportPlaces(value, { onProgress });
    await waitFor(() => expect(release).toHaveLength(3));
    release.splice(0).forEach((fn) => {
      fn();
    });
    await waitFor(() => expect(get).toHaveBeenCalledTimes(6));
    release.splice(0).forEach((fn) => {
      fn();
    });
    const resolved = await pending;
    expect(maximum).toBe(3);
    expect(get).toHaveBeenCalledTimes(6);
    expect(onProgress).toHaveBeenLastCalledWith(7, 7);
    expect(firstList(resolved).places.every((p) => p.status === "unresolved")).toBe(true);
  });
  it("aborts pending requests and never starts further work", async () => {
    const controller = new AbortController();
    const get = vi
      .spyOn(apiClient, "get")
      .mockImplementation(
        (_path, _params, options) =>
          new Promise((_resolve, reject) =>
            (options as { signal?: AbortSignal } | undefined)?.signal?.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            ),
          ),
      );
    const value = lists("needsLookup");
    firstList(value).places = Array.from({ length: 10 }, (_, i) => ({
      name: `Place ${i}`,
      status: "needsLookup",
    }));
    const pending = resolveImportPlaces(value, { signal: controller.signal });
    expect(get).toHaveBeenCalledTimes(3);
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(get).toHaveBeenCalledTimes(3);
  });
});
