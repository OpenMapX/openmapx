import type {
  AutocompleteResult,
  BBox,
  BrandSummary,
  LabeledPlace,
  SearchResult,
} from "@openmapx/core";
import { encodeJourneyIntent, writeJourneyParams } from "@openmapx/core";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { describe, expect, it } from "vitest";
import { searchDisplayBounds } from "@/lib/placeDisplayBounds";
import { savedSuggestion } from "./localSuggestions";
import {
  resolveGeocodeAction,
  resolveLabeledPlaceAction,
  resolveSearchAction,
  type SearchAction,
  type SearchActionContext,
} from "./searchAction";

const context: SearchActionContext = {
  query: "typed text",
  stopSearch: false,
  recordHistory: true,
  dataSourceCategoryIds: ["parking"],
};
const HAMBURG: [number, number] = [10.0067, 53.5526];
const stop: TransitStop = {
  id: "db:8000002",
  name: "Hamburg Hbf",
  lat: HAMBURG[1],
  lng: HAMBURG[0],
  modes: ["rail"],
  provider: "transit-db-vendo",
};
const brand = { qid: "Q37158", name: "Starbucks", kind: ["brand"] } as unknown as BrandSummary;

/** The action without the built place, plus the place's visible fields. */
function summary(action: SearchAction) {
  if (action.kind !== "select" || action.target.kind !== "place") return action;
  const { place, ...target } = action.target;
  return {
    ...action,
    target: {
      ...target,
      place: {
        name: place.name,
        address: place.address,
        coordinates: place.coordinates,
        category: place.category,
      },
    },
  };
}

describe("resolveSearchAction", () => {
  it.each<[string, AutocompleteResult, unknown]>([
    [
      "recent_search",
      { id: "recent-1", label: "cafes", type: "recent_search" },
      { kind: "run-recent", text: "cafes" },
    ],
    [
      "text_search",
      { id: "text-search", label: "Search typed text", type: "text_search" },
      { kind: "search-area", text: "typed text" },
    ],
    [
      "labeled_place",
      {
        id: "labeled-1",
        label: "Home",
        sublabel: "Flat — Hauptstraße 1",
        type: "labeled_place",
        coordinates: HAMBURG,
      },
      {
        kind: "select",
        query: "Home",
        target: {
          kind: "place",
          flyTo: HAMBURG,
          place: { name: "Flat", address: "Hauptstraße 1", coordinates: HAMBURG },
        },
      },
    ],
    [
      "transit_stop",
      {
        id: "stop-1",
        label: "Hamburg Hbf",
        type: "transit_stop",
        coordinates: HAMBURG,
        transitStop: stop,
      },
      { kind: "select", query: "Hamburg Hbf", target: { kind: "stop", stop, flyTo: HAMBURG } },
    ],
    [
      "brand",
      { id: "brand-Q37158", label: "Starbucks", type: "brand", brand },
      { kind: "select", query: "Starbucks", target: { kind: "brand", brand } },
    ],
    [
      "POI category",
      { id: "category-restaurants", label: "Restaurants", type: "category" },
      {
        kind: "select",
        query: "Restaurants",
        target: { kind: "category", categoryId: "restaurants" },
      },
    ],
    [
      "data-source category",
      { id: "category-parking", label: "Parking", type: "category" },
      { kind: "select", query: "Parking", target: { kind: "data-source", sourceId: "parking" } },
    ],
    [
      "plain coordinates",
      { id: "coordinate:1", label: "53.55, 10.00", type: "address", coordinates: HAMBURG },
      {
        kind: "select",
        query: "53.55, 10.00",
        target: {
          kind: "place",
          flyTo: HAMBURG,
          place: {
            name: "53.55, 10.00",
            address: "53.55, 10.00",
            coordinates: HAMBURG,
            category: "address",
          },
        },
      },
    ],
    [
      "region",
      { id: "osm:relation/62782", label: "Hamburg", type: "region", coordinates: HAMBURG },
      {
        kind: "select",
        query: "Hamburg",
        target: {
          kind: "place",
          place: { name: "Hamburg", address: "Hamburg", coordinates: HAMBURG, category: "region" },
        },
      },
    ],
    [
      "row without a position",
      { id: "nearby-freetext", label: "Search near here", type: "poi" },
      { kind: "select", query: "Search near here", target: { kind: "none" } },
    ],
  ])("resolves a %s row", (_, row, expected) => {
    const action = summary(resolveSearchAction(row, { ...context, recordHistory: false }));
    expect(action).toEqual(expected);
  });

  it.each<[string, Partial<AutocompleteResult>, BBox | undefined]>([
    [
      "a square with its extent",
      { id: "osm:way/1", rawCategory: "place/square", boundingBox: [9.9, 53.5, 10.1, 53.6] },
      [9.9, 53.5, 10.1, 53.6],
    ],
    [
      "an extent from another record together with the result's own position",
      { id: "osm:way/1", rawCategory: "place/square", boundingBox: [10.1, 53.5, 10.2, 53.6] },
      [10.007, 53.5, 10.2, 53.6],
    ],
    [
      "a village mapped as a point with its usual size",
      { id: "osm:node/1", rawCategory: "place/village" },
      [9.984, 53.539, 10.029, 53.566],
    ],
    [
      "a village from a downloaded area, known only by its position, with its usual size",
      { id: "coordinate:10.0067,53.5526", rawCategory: "place/village" },
      [9.984, 53.539, 10.029, 53.566],
    ],
    [
      "no extent of a country, which can reach across an ocean",
      { id: "osm:relation/1", rawCategory: "place/country", boundingBox: [-68.6, 11.8, 7.2, 53.7] },
      undefined,
    ],
    [
      "an area of unknown extent",
      { id: "osm:relation/1", rawCategory: "place/village" },
      undefined,
    ],
  ])("shows %s", (_, extra, expected) => {
    const row = { label: "Altona", type: "region", coordinates: HAMBURG, ...extra };
    const action = resolveSearchAction(row as AutocompleteResult, context);
    if (action.kind !== "select" || action.target.kind !== "place") throw new Error("no place");
    expect(action.target.place.boundingBox).toEqual(extra.boundingBox);
    const boundingBox = searchDisplayBounds(action.target.place);
    expect(boundingBox?.map((edge) => Math.round(edge * 1000) / 1000)).toEqual(expected);
  });

  it("flies to an area whose outline cannot be looked up", () => {
    const row = { label: "Altona", type: "region", coordinates: HAMBURG, address: "" } as const;
    const target = (id: string) => {
      const action = resolveSearchAction({ ...row, id }, context);
      if (action.kind !== "select" || action.target.kind !== "place") throw new Error("no place");
      return action.target;
    };
    expect(target("coordinate:10.0067,53.5526").flyTo).toEqual(HAMBURG);
    expect(target("osm:relation/1").flyTo).toBeUndefined();
    expect(target("coordinate:10.0067,53.5526").place.address).toBe("");
  });

  it("credits the record an extent came from", () => {
    const row: AutocompleteResult = {
      id: "osm:way/1",
      label: "Rathausmarkt",
      type: "region",
      coordinates: HAMBURG,
      boundingBox: [10, 53.5, 10.1, 53.6],
      contributors: [{ sourceId: "photon", name: "Photon" }],
      fieldContributors: { boundingBox: [{ sourceId: "nominatim", name: "Nominatim" }] },
    };
    const action = resolveSearchAction(row, context);
    if (action.kind !== "select" || action.target.kind !== "place") throw new Error("no place");
    expect(action.target.place.contributors).toEqual(
      expect.arrayContaining([expect.objectContaining({ sourceId: "nominatim" })]),
    );
  });

  it("credits a place without an address only to those who supplied the place", () => {
    const shops = [{ sourceId: "shops", name: "Shops" }];
    const towns = [{ sourceId: "towns", name: "Towns" }];
    const row: AutocompleteResult = {
      id: "osm:node/1",
      label: "Markt",
      sublabel: "Hamburg",
      address: "",
      type: "poi",
      coordinates: HAMBURG,
      contributors: [...shops, ...towns],
      fieldContributors: {
        id: shops,
        label: shops,
        address: shops,
        coordinates: shops,
        sublabel: towns,
      },
    };
    const action = resolveSearchAction(row, context);
    if (action.kind !== "select" || action.target.kind !== "place") throw new Error("no place");
    expect(action.target.place.contributors).toEqual(shops);
  });

  it("records the row and its destination in the history when asked", () => {
    const row: AutocompleteResult = {
      id: "osm:node/1",
      label: "Elbphilharmonie",
      type: "poi",
      coordinates: HAMBURG,
    };
    const action = resolveSearchAction(row, context);
    expect(action.kind === "select" && action.history).toEqual({
      search: "Elbphilharmonie",
      destination: { id: "osm:node/1", label: "Elbphilharmonie", coordinates: HAMBURG },
    });
  });

  it("looks up the stop of a place the geocoder classed as transit", () => {
    const row: AutocompleteResult = {
      id: "osm:node/2",
      label: "Hamburg Dammtor",
      type: "poi",
      coordinates: HAMBURG,
      rawCategory: "railway=station",
    };
    const action = resolveSearchAction(row, context);
    expect(
      action.kind === "select" && action.target.kind === "place" && action.target.transitLookup,
    ).toEqual({ coordinates: HAMBURG, name: "Hamburg Dammtor" });
  });

  it("picks a positioned row as a directions stop, and nothing for one without a position", () => {
    const stopSearch = { ...context, stopSearch: true };
    expect(
      resolveSearchAction(
        { id: "a", label: "Hamburg Hbf", type: "poi", coordinates: HAMBURG },
        stopSearch,
      ),
    ).toEqual({ kind: "pick-stop", coordinates: HAMBURG, label: "Hamburg Hbf" });
    expect(resolveSearchAction({ id: "b", label: "Cafes", type: "category" }, stopSearch)).toEqual({
      kind: "none",
    });
    expect(
      resolveSearchAction({ id: "c", label: "cafes", type: "recent_search" }, stopSearch),
    ).toEqual({ kind: "run-recent", text: "cafes" });
  });
});

describe("resolveGeocodeAction", () => {
  const result: SearchResult = {
    id: "osm:node/3",
    label: "Hamburg Hbf",
    address: "Hachmannplatz 16, Hamburg",
    type: "poi",
    coordinates: HAMBURG,
  } as SearchResult;

  it("opens the confident match without changing the typed text", () => {
    expect(summary(resolveGeocodeAction(result, "Hachmannplatz 16", false))).toEqual({
      kind: "select",
      query: null,
      target: {
        kind: "place",
        flyTo: HAMBURG,
        place: {
          name: "Hachmannplatz 16",
          address: "Hachmannplatz 16, Hamburg",
          coordinates: HAMBURG,
          category: "poi",
        },
      },
    });
  });

  it("looks up a transit match's stop", () => {
    const action = resolveGeocodeAction(result, undefined, true);
    expect(
      action.kind === "select" && action.target.kind === "place" && action.target.transitLookup,
    ).toEqual({ coordinates: HAMBURG, name: "Hamburg Hbf" });
  });

  it("calls a match by its name rather than its full label", () => {
    const labeled = {
      ...result,
      name: "Hamburg Hbf",
      label: "Hamburg Hbf, 20099 Hamburg, Germany",
    };
    const action = resolveGeocodeAction(labeled, undefined, true);
    if (action.kind !== "select" || action.target.kind !== "place") throw new Error("no place");
    expect(action.target.place.name).toBe("Hamburg Hbf");
    expect(action.target.transitLookup?.name).toBe("Hamburg Hbf");
  });
});

describe("resolveLabeledPlaceAction", () => {
  const home = {
    id: "lp-1",
    label: "home",
    name: "Flat",
    address: "Hauptstraße 1",
    lat: HAMBURG[1],
    lng: HAMBURG[0],
  } as LabeledPlace;

  it.each(["Flat", ""])("does not copy a private search label to a stop (%s)", (name) => {
    const [row] = savedSuggestion(
      { ...home, name, placeId: "osm:node/42" },
      "Private office",
      "private",
    );
    if (!row) throw new Error("Missing saved suggestion");
    const action = resolveSearchAction(row, { ...context, stopSearch: true });
    expect(action).toMatchObject({
      kind: "pick-stop",
      label: name || "53.552600,10.006700",
      place: { placeId: "osm:node/42" },
    });
    expect(JSON.stringify(action)).not.toContain("Private office");
  });
  it.each(["Flat", " "])("shares the public name of a recent saved suggestion (%s)", (name) => {
    const [row] = savedSuggestion(
      { ...home, name, placeId: "osm:node/42" },
      "Private office",
      "private",
    );
    if (!row) throw new Error("Missing saved suggestion");
    const opened = resolveSearchAction(row, context);
    if (opened.kind !== "select" || !opened.history) throw new Error("Missing recent destination");
    const picked = resolveSearchAction(
      { ...opened.history.destination, type: "recent_search" },
      { ...context, stopSearch: true },
    );
    if (picked.kind !== "pick-stop") throw new Error("Missing stop");
    const draft = {
      mode: "driving" as const,
      waypoints: [
        { coords: HAMBURG, label: "Start" },
        { coords: picked.coordinates, label: picked.label, place: picked.place },
      ],
    };
    expect(encodeJourneyIntent(draft)?.waypoints.at(-1)).toMatchObject({
      label: name.trim() || "53.552600,10.006700",
      place: { placeId: "osm:node/42" },
    });
    const params = new URLSearchParams();
    writeJourneyParams(params, draft);
    expect(params.getAll("waypoint").at(-1)).toBe(
      `53.5526,10.0067,${name.trim() || "53.552600,10.006700"}`,
    );
  });
  it("opens the saved place, or picks it as a directions stop", () => {
    expect(summary(resolveLabeledPlaceAction(home, false))).toEqual({
      kind: "select",
      query: "home",
      target: {
        kind: "place",
        flyTo: HAMBURG,
        place: { name: "Flat", address: "Hauptstraße 1", coordinates: HAMBURG },
      },
    });
    expect(resolveLabeledPlaceAction(home, true)).toEqual({
      kind: "pick-stop",
      coordinates: HAMBURG,
      label: "Flat",
    });
  });
});

it.each([
  ["its stored place id", "osm:node/42", "osm:node/42"],
  ["its label handle", "label:row-1", "label:row-1"],
])("opens a labelled row as the place it labels, by %s", (_, placeId, id) => {
  const action = resolveSearchAction(
    {
      id: "labeled-row-1",
      placeId,
      label: "Home",
      sublabel: "Flat — Hauptstraße 1",
      type: "labeled_place",
      coordinates: HAMBURG,
    },
    { ...context, recordHistory: false },
  );
  expect(action.kind === "select" && action.target.kind === "place" && action.target.place.id).toBe(
    id,
  );
});

it("opens a recent destination at its stored coordinates or picks it as a stop", () => {
  const row: AutocompleteResult = {
    id: "osm:node/42",
    label: "Fixture Gardens",
    type: "recent_search",
    coordinates: HAMBURG,
  };
  expect(resolveSearchAction(row, context)).toMatchObject({
    kind: "select",
    target: {
      kind: "place",
      flyTo: HAMBURG,
      place: { id: row.id, name: row.label, coordinates: HAMBURG },
    },
  });
  expect(resolveSearchAction(row, { ...context, stopSearch: true })).toEqual({
    kind: "pick-stop",
    place: { placeId: row.id, ids: { osm: "node/42" } },
    label: row.label,
    coordinates: HAMBURG,
  });
});
