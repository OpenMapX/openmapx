import type { AutocompleteResult, LabeledPlace, LngLat, SavedPlace } from "@openmapx/core";
import {
  compareSearchSuggestions,
  configureApiClient,
  DEFAULT_AUTOCOMPLETE_ROW_LIMITS,
  normalizeSearchTerm,
} from "@openmapx/core";
import { savedMatchKeys } from "@openmapx/core/place-ids";
import { renderHook } from "@testing-library/react";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { createQueryWrapper, createTestQueryClient } from "@/test";
import { savedRecord, savedSuggestion } from "../localSuggestions";
import * as savedPlaceIndexModule from "../savedPlaceIndex";
import {
  buildLabeledPlaceIndex,
  buildSavedPlaceIndex,
  fastNormalizeSearchTerm,
  matchIndexedSavedPlaces,
  selectTopSavedRows,
} from "../savedPlaceIndex";
import { useSuggestionRows } from "../useSuggestionRows";

const session: {
  labeledPlaces: LabeledPlace[];
  remoteSuggestions: AutocompleteResult[];
} = {
  labeledPlaces: [],
  remoteSuggestions: [],
};

vi.mock("next-intl", async () => {
  const { mockNextIntl } = await import("@/test/intl");
  return mockNextIntl();
});

vi.mock("@openmapx/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/core")>();
  return {
    ...actual,
    useChipTranslations: () => ({ data: {} }),
    useDataSources: () => ({ data: undefined }),
    useSession: () => ({ data: null }),
    useSavedOwner: () => "test-owner",
    useLabeledPlaces: () => ({ data: session.labeledPlaces }),
    useCountryFromCoordinates: () => ({ data: null }),
    useGeocoding: () => ({ data: undefined, isFetching: false }),
    useSearchSuggestions: () => ({
      data: { suggestions: session.remoteSuggestions, attributions: [], partial: false },
      isFetching: false,
      isPlaceholderData: false,
    }),
  };
});

vi.mock("@openmapx/integration-framework/react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@openmapx/integration-framework/react")>();
  return {
    ...actual,
    useIntegrationRegistry: () => ({
      getWithSearchCategory: () => [],
    }),
  };
});

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function makePlace(overrides: Partial<SavedPlace> & { id: string }): SavedPlace {
  return {
    listId: "list-1",
    name: "Place",
    address: null,
    lat: 52.52,
    lng: 13.405,
    note: null,
    createdAt: "2026-01-01T00:00:00Z",
    placeId: null,
    ids: null,
    fieldContributors: undefined,
    ...overrides,
  } as SavedPlace;
}

function makeLabeledPlace(
  overrides: Partial<LabeledPlace> & { id: string; label: string },
): LabeledPlace {
  return {
    name: "Labeled Place",
    address: null,
    lat: 52.52,
    lng: 13.405,
    placeId: null,
    ids: null,
    fieldContributors: undefined,
    ...overrides,
  } as LabeledPlace;
}

function referencePipeline(
  labeledPlaces: readonly LabeledPlace[],
  savedPlaces: readonly SavedPlace[],
  query: string,
  proximity: LngLat | undefined,
  translateLabel: (key: "home" | "work") => string = (k) => k,
) {
  const q = query.trim();
  const term = normalizeSearchTerm(q);
  if (!term) return { rows: [], keys: new Set<string>() };
  const labels = labeledPlaces.flatMap((lp) =>
    savedSuggestion(
      lp,
      lp.label === "home" || lp.label === "work" ? translateLabel(lp.label) : lp.label,
      term,
    ),
  );
  const saved = [
    ...labels,
    ...savedPlaces.flatMap((place) =>
      savedSuggestion(place, place.name || place.address || "", term),
    ),
  ];
  const keys = new Set<string>();
  const uniqueLocal = (row: (typeof saved)[number]) => {
    const identity = savedMatchKeys(row.placeId ?? row.id, row.ids);
    const duplicate = identity.some((key) => keys.has(key));
    for (const key of identity) keys.add(key);
    return !duplicate;
  };
  const context = { query: q, proximity };
  const rows = saved
    .filter(uniqueLocal)
    .sort((a, b) => compareSearchSuggestions(a, b, context))
    .slice(0, DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total);
  return { rows, keys };
}

describe("savedPlaceIndex", () => {
  it("fastNormalizeSearchTerm matches normalizeSearchTerm across ASCII and Unicode inputs", () => {
    const samples = [
      "",
      "   ",
      "Cafe",
      "Café Einstein",
      "  MÜNCHEN—Hbf  ",
      "King's Cross & Sons, 123-B!",
      "Friedrichstraße 100",
      "Zürich / São Paulo / Łódź",
      "foo_bar__baz",
      "a\tb\nc",
      "10115 Berlin",
    ];
    for (const sample of samples) {
      expect(fastNormalizeSearchTerm(sample)).toBe(normalizeSearchTerm(sample));
    }
  });

  it("matches reference IDs, ordering, contributor metadata, and deduplication across edge cases", () => {
    const contributors = {
      name: [{ sourceId: "osm", name: "OpenStreetMap" }],
      address: [{ sourceId: "photon", name: "Photon" }],
      lat: [{ sourceId: "osm", name: "OpenStreetMap" }],
      lng: [{ sourceId: "osm", name: "OpenStreetMap" }],
    };
    const labeled: LabeledPlace[] = [
      makeLabeledPlace({
        id: "l-home",
        label: "home",
        name: "Schwedter Straße 26",
        address: "10119 Berlin",
        lat: 52.531,
        lng: 13.404,
        placeId: "osm:node/1",
        ids: { osm: "node/1" },
        fieldContributors: contributors,
      }),
      makeLabeledPlace({
        id: "l-work",
        label: "work",
        name: "Café Einstein",
        address: "Unter den Linden 42, Berlin",
        lat: 52.517,
        lng: 13.388,
        placeId: "osm:node/2",
        ids: { osm: "node/2" },
      }),
    ];
    const gers = "540af3e8-50fa-4ce4-af4a-0fbe932f1e60";
    const saved: SavedPlace[] = [
      // Duplicate of labeled home via OSM colon/slash alias
      makePlace({
        id: "s-dup-home",
        name: "Schwedter Straße 26",
        address: "10119 Berlin",
        placeId: "osm:node:1",
        ids: { osm: "node:1", overture: gers },
      }),
      // Transitive duplicate via shared GERS id from the skipped row above
      makePlace({
        id: "s-dup-transitive",
        name: "Schwedter Café",
        address: "Berlin",
        placeId: `gers:${gers}`,
        ids: { gers },
      }),
      // Same coordinates tie-break by id.localeCompare
      makePlace({
        id: "s-tie-b",
        name: "Café Central",
        address: "Marktplatz 1, München",
        lat: 48.137,
        lng: 11.576,
        fieldContributors: contributors,
      }),
      makePlace({
        id: "s-tie-a",
        name: "Café Central",
        address: "Marktplatz 1, München",
        lat: 48.137,
        lng: 11.576,
        fieldContributors: contributors,
      }),
      // Address-only fallback label (empty name)
      makePlace({
        id: "s-addr-only",
        name: "",
        address: "Bahnhofstraße 5, Zürich",
        lat: 47.3769,
        lng: 8.5417,
      }),
      // Town-prefixed station (nameWithoutItsTown)
      makePlace({
        id: "s-aachen-hbf",
        name: "Aachen Hauptbahnhof",
        address: "Bahnhofplatz, Aachen",
        lat: 50.7678,
        lng: 6.0914,
      }),
      // Repeated label prefix in address
      makePlace({
        id: "s-einstein",
        name: "Einstein",
        address: "Einstein, Unter den Linden, Berlin",
        lat: 52.517,
        lng: 13.389,
        fieldContributors: contributors,
      }),
      // Apostrophe and street abbreviation
      makePlace({
        id: "s-kings",
        name: "King's Cross Bakery",
        address: "Friedrichstr. 100, São Paulo",
        lat: -23.5505,
        lng: -46.6333,
      }),
      // Cross-list duplicate saved place (lower-ranked first entry wins dedup)
      makePlace({
        id: "s-cross-1",
        listId: "list-a",
        name: "Bäckerei Nord",
        address: "Café Allee 1, Berlin",
        placeId: "osm:way/999",
        ids: { osm: "way/999" },
      }),
      makePlace({
        id: "s-cross-2",
        listId: "list-b",
        name: "Café",
        address: "Berlin",
        placeId: "osm:way/999",
        ids: { osm: "way/999" },
      }),
    ];

    const translate = (k: "home" | "work") => (k === "home" ? "Home" : "Work");
    const labeledIdx = buildLabeledPlaceIndex(labeled, "Home", "Work");
    const savedIdx = buildSavedPlaceIndex(saved);

    const queries = [
      "cafe",
      "café",
      "home",
      "schwedter",
      "berlin",
      "munchen",
      "zurich",
      "sao paulo",
      "hauptbahnhof",
      "einstein",
      "king's",
      "friedrichstr",
      "a",
    ];
    const proximities: Array<LngLat | undefined> = [[13.405, 52.52], [11.576, 48.137], undefined];

    for (const query of queries) {
      const matched = matchIndexedSavedPlaces(
        labeledIdx,
        savedIdx,
        query,
        DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
      );
      for (const proximity of proximities) {
        const expected = referencePipeline(labeled, saved, query, proximity, translate);
        const actual = selectTopSavedRows(
          matched,
          proximity,
          DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
        );

        expect(actual.map((r) => r.id)).toEqual(expected.rows.map((r) => r.id));
        expect(actual).toEqual(expected.rows);
        for (let i = 0; i < actual.length; i++) {
          expect(actual[i]?.[savedRecord]).toBe(expected.rows[i]?.[savedRecord]);
        }
        for (const key of expected.keys) {
          expect(matched.hasMatchKey(key)).toBe(true);
        }
        expect(matched.hasMatchKey("osm:node/999999999")).toBe(false);
      }
    }
  });

  it("matches reference ranking 100% identically across randomized datasets with ties and duplicates", () => {
    const rng = createRng(42);
    const names = [
      "Café",
      "Café Central",
      "Berlin Coffee Lab",
      "München Hauptbahnhof",
      "Aachen Hauptbahnhof",
      "King's Cross",
      "Friedrichstraße 100",
      "Zürich HB",
      "São Paulo Roasters",
      "Schwedter Straße 26",
      "Einstein",
      "Bäckerei am Markt",
      "",
    ];
    const addresses = [
      "Unter den Linden 42, Berlin",
      "Bayerstraße 10, München",
      "Bahnhofplatz, Aachen",
      "Friedrichstr. 100, Berlin",
      "Bahnhofstraße 5, Zürich",
      "Avenida Paulista 1000, São Paulo",
      "Einstein, Berlin",
      null,
    ];

    const saved: SavedPlace[] = [];
    for (let i = 0; i < 120; i++) {
      const baseName = names[Math.floor(rng() * names.length)] ?? "";
      const suffix = rng() < 0.4 ? "" : ` ${Math.floor(rng() * 5)}`;
      const duplicateId = rng() < 0.15 ? Math.floor(rng() * 10) + 1 : 1000 + i;
      saved.push(
        makePlace({
          id: `rand-${i}`,
          name: baseName ? `${baseName}${suffix}` : "",
          address: addresses[Math.floor(rng() * addresses.length)] ?? null,
          lat: 48 + Math.floor(rng() * 6) * 0.5,
          lng: 10 + Math.floor(rng() * 6) * 0.5,
          placeId: `osm:node/${duplicateId}`,
          ids: { osm: `node/${duplicateId}` },
        }),
      );
    }

    const labeled: LabeledPlace[] = [
      makeLabeledPlace({
        id: "rl-1",
        label: "home",
        name: "Café Central",
        address: "Berlin",
        lat: 52.52,
        lng: 13.405,
        placeId: "osm:node/1",
        ids: { osm: "node/1" },
      }),
    ];

    const labeledIdx = buildLabeledPlaceIndex(labeled, "home", "work");
    const savedIdx = buildSavedPlaceIndex(saved);
    const queries = [
      "a",
      "ca",
      "cafe",
      "ber",
      "munchen",
      "einstein",
      "hbf",
      "strasse",
      "sao",
      "100",
    ];
    const centers: Array<LngLat | undefined> = [[13.4, 52.5], [11.5, 48.1], undefined];

    for (const q of queries) {
      const matched = matchIndexedSavedPlaces(
        labeledIdx,
        savedIdx,
        q,
        DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
      );
      for (const center of centers) {
        const expected = referencePipeline(labeled, saved, q, center);
        const actual = selectTopSavedRows(matched, center, DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total);
        expect(actual.map((r) => r.id)).toEqual(expected.rows.map((r) => r.id));
        expect(actual).toEqual(expected.rows);
      }
    }
  });
});

describe("useSuggestionRows saved-place indexing and offline behavior", () => {
  const originalFetch = globalThis.fetch;

  beforeAll(() => {
    configureApiClient({ baseUrl: "http://offline.invalid", credentials: "omit" });
    globalThis.fetch = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
  });

  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    session.labeledPlaces = [];
    session.remoteSuggestions = [];
    useRecentSearchStore.setState({ entries: [], destinations: [] });
  });

  it("reuses the precomputed saved-place index across query, mapCenter, and mapZoom changes", () => {
    const buildSpy = vi.spyOn(savedPlaceIndexModule, "buildSavedPlaceIndex");
    const matchSpy = vi.spyOn(savedPlaceIndexModule, "matchIndexedSavedPlaces");

    const places = Array.from({ length: 200 }, (_, i) =>
      makePlace({
        id: `reuse-${i}`,
        name: `Café Place ${i}`,
        address: `Hauptstraße ${i + 1}, München`,
        lat: 48.1 + i * 0.001,
        lng: 11.5 + i * 0.001,
        placeId: `osm:node/${i + 1}`,
        ids: { osm: `node/${i + 1}` },
      }),
    );

    const queryClient = createTestQueryClient();
    queryClient.setQueryDefaults(["savedListPlaces"], { gcTime: Infinity });
    queryClient.setQueryData(["savedListPlaces", "test-owner", "list-1"], places);

    const { result, rerender, unmount } = renderHook(
      ({
        query,
        mapCenter,
        mapZoom,
      }: {
        query: string;
        mapCenter: LngLat | null;
        mapZoom: number;
      }) =>
        useSuggestionRows({
          query,
          locale: "en",
          suggesting: true,
          mapCenter,
          mapZoom,
          nearbyMode: false,
          stopSearch: false,
        }),
      {
        wrapper: createQueryWrapper(queryClient),
        initialProps: { query: "", mapCenter: [11.576, 48.137] as LngLat | null, mapZoom: 13 },
      },
    );

    const initialBuildCalls = buildSpy.mock.calls.length;
    expect(initialBuildCalls).toBe(1);

    // Changing query must not rebuild the saved-place index.
    rerender({ query: "c", mapCenter: [11.576, 48.137], mapZoom: 13 });
    rerender({ query: "ca", mapCenter: [11.576, 48.137], mapZoom: 13 });
    rerender({ query: "cafe", mapCenter: [11.576, 48.137], mapZoom: 13 });
    expect(buildSpy).toHaveBeenCalledTimes(initialBuildCalls);

    const matchCallsBeforePan = matchSpy.mock.calls.length;
    // Panning and zooming must not rebuild the index OR re-run query matching.
    rerender({ query: "cafe", mapCenter: [11.62, 48.18], mapZoom: 14 });
    rerender({ query: "cafe", mapCenter: [11.65, 48.2], mapZoom: 15 });
    expect(buildSpy).toHaveBeenCalledTimes(initialBuildCalls);
    expect(matchSpy).toHaveBeenCalledTimes(matchCallsBeforePan);
    expect(result.current.rankedSuggestions.filter((r) => r.type === "labeled_place")).toHaveLength(
      DEFAULT_AUTOCOMPLETE_ROW_LIMITS.total,
    );

    buildSpy.mockRestore();
    matchSpy.mockRestore();
    unmount();
    queryClient.clear();
  });

  it("deduplicates remote rows against non-top-10 matching saved places and works offline", () => {
    const places = Array.from({ length: 25 }, (_, i) =>
      makePlace({
        id: `off-${i}`,
        name: `Café Alpha ${i}`,
        address: `Street ${i}, Berlin`,
        lat: 52.5 + i * 0.01,
        lng: 13.4 + i * 0.01,
        placeId: `osm:node/${2000 + i}`,
        ids: { osm: `node/${2000 + i}` },
      }),
    );
    // Remote row duplicates saved place #24 (outside top 10 by distance), plus one unique remote row.
    session.remoteSuggestions = [
      {
        id: "osm:node/2024",
        placeId: "osm:node/2024",
        ids: { osm: "node/2024" },
        label: "Café Alpha 24",
        type: "poi",
        coordinates: [13.64, 52.74],
      },
      {
        id: "osm:node/9999",
        label: "Café Unique Remote",
        type: "poi",
        coordinates: [13.405, 52.52],
      },
    ];

    const queryClient = createTestQueryClient();
    queryClient.setQueryDefaults(["savedListPlaces"], { gcTime: Infinity });
    queryClient.setQueryData(["savedListPlaces", "test-owner", "list-1"], places);

    const { result, unmount } = renderHook(
      () =>
        useSuggestionRows({
          query: "cafe alpha",
          locale: "en",
          suggesting: true,
          mapCenter: [13.4, 52.5],
          mapZoom: 13,
          nearbyMode: false,
          stopSearch: false,
        }),
      { wrapper: createQueryWrapper(queryClient) },
    );

    const expected = referencePipeline([], places, "cafe alpha", [13.4, 52.5]);
    const savedRows = result.current.rankedSuggestions.filter((r) => r.type === "labeled_place");
    expect(savedRows.map((r) => r.id)).toEqual(expected.rows.map((r) => r.id));
    expect(result.current.rankedSuggestions.some((r) => r.id === "osm:node/2024")).toBe(false);

    unmount();
    queryClient.clear();
  });

  it("ranks 5,000+ saved places on a 1-char query well under budget with exact equivalence", () => {
    const places = Array.from({ length: 5_000 }, (_, i) =>
      makePlace({
        id: `huge-${i}`,
        listId: `list-${i % 10}`,
        name: `${i % 3 === 0 ? "Café" : "Bäckerei"} Alexanderplatz #${i}`,
        address: `Friedrichstraße ${(i % 200) + 1}, München`,
        lat: 48.1 + (i % 500) * 0.002,
        lng: 11.5 + Math.floor(i / 500) * 0.002,
        placeId: `osm:node/${100000 + i}`,
        ids: { osm: `node/${100000 + i}` },
        fieldContributors: {
          name: [{ sourceId: "osm", name: "OpenStreetMap" }],
          lat: [{ sourceId: "osm", name: "OpenStreetMap" }],
          lng: [{ sourceId: "osm", name: "OpenStreetMap" }],
        },
      }),
    );

    const center: LngLat = [11.576, 48.137];
    const queryClient = createTestQueryClient();
    queryClient.setQueryDefaults(["savedListPlaces"], { gcTime: Infinity });
    queryClient.setQueryData(["savedListPlaces", "test-owner", "list-0"], places);

    const { result, rerender, unmount } = renderHook(
      ({ query }: { query: string }) =>
        useSuggestionRows({
          query,
          locale: "en",
          suggesting: true,
          mapCenter: center,
          mapZoom: 13,
          nearbyMode: false,
          stopSearch: false,
        }),
      { wrapper: createQueryWrapper(queryClient), initialProps: { query: "" } },
    );

    const t0 = performance.now();
    rerender({ query: "a" });
    const elapsedMs = performance.now() - t0;

    const actual = result.current.rankedSuggestions.filter((r) => r.type === "labeled_place");
    const expected = referencePipeline([], places, "a", center);
    expect(actual.map((r) => r.id)).toEqual(expected.rows.map((r) => r.id));
    expect(elapsedMs).toBeLessThan(150);

    unmount();
    queryClient.clear();
  });
});

it("keeps commas in the stored name and address when combining the suggestion text", () => {
  const place = makeLabeledPlace({
    id: "flat",
    label: "home",
    name: "Flat, East",
    address: "Hauptstraße 1, Hamburg",
  });
  const row = savedSuggestion(place, "Home", "home")[0];
  expect(row?.sublabel).toBe("Flat, East, Hauptstraße 1, Hamburg");
  expect(row?.[savedRecord]).toBe(place);
});
