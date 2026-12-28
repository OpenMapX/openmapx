import {
  brandSuggestionRows,
  configureStorage,
  PANEL,
  useCategorySearchStore,
  useDataSourceStore,
  useDirectionsStore,
  usePlaceStore,
  useSearchStore,
  useSettingsStore,
  useSidebarStore,
} from "@openmapx/core";
import { IntegrationRegistry } from "@openmapx/integration-framework";
import { IntegrationRegistryContext } from "@openmapx/integration-framework/react";
import type { TransitStop } from "@openmapx/mobility-core/transit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IntegrationDisclosuresProvider } from "@/lib/integrationDisclosuresContext";
import { localStorageAdapter } from "@/lib/storage";
import { useRecentSearchStore } from "@/stores/recentSearchStore";
import { act, createFakeMap, createQueryWrapper, fireEvent, render, screen, waitFor } from "@/test";
import { SearchBar } from "./SearchBar";

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());

const session = vi.hoisted(() => ({ signedIn: false }));
vi.mock("../../../../../packages/core/src/auth/useSession", () => ({
  useSession: () => ({
    data: session.signedIn ? { user: { id: "user-1" } } : null,
    isPending: false,
    error: null,
  }),
}));

vi.mock("@mui/material/useMediaQuery", () => ({ default: () => false }));
vi.mock("@/components/auth/AccountAvatarButton", () => ({ AccountAvatarButton: () => null }));

const fakeMap = createFakeMap();
const flyToMock = vi.fn();
const fitBoundsMock = vi.fn();
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fakeMap.map },
    mapReady: true,
    styleVersion: 0,
    flyTo: flyToMock,
    fitBounds: fitBoundsMock,
  }),
}));

// The searches a selection starts are map commands; what they would show is not under test.
const launchExploreFromPlace = vi.fn();
const launchExploreTextSearch = vi.fn();
const launchTextSearch = vi.fn();
const frameSearchArea = vi.fn();
vi.mock("@/lib/launchExplore", () => ({
  frameSearchArea: (...a: unknown[]) => frameSearchArea(...a),
  launchExploreFromPlace: (...a: unknown[]) => launchExploreFromPlace(...a),
  launchExploreTextSearch: (...a: unknown[]) => launchExploreTextSearch(...a),
  launchTextSearch: (...a: unknown[]) => launchTextSearch(...a),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub as unknown as typeof ResizeObserver;

const HAMBURG_HBF: TransitStop = {
  id: "db:8000002",
  name: "Hamburg Hbf",
  lat: 53.5526,
  lng: 10.0067,
  modes: ["rail"],
  provider: "transit-db-vendo",
};

/**
 * The API's answers by path, or by path and the text asked for ("/search?q=köln");
 * a path left out answers empty, an unknown one fails the test.
 */
type Answers = Partial<Record<string, unknown>>;

const EMPTY_ANSWERS: Record<string, unknown> = {
  "/api/capabilities": { services: {}, features: { osmContributions: false } },
  "/api/integrations/geocoding/geocode": [],
  "/api/integrations/search-suggestions/search": {
    suggestions: [],
    attributions: [],
    partial: false,
  },
  "/api/integrations/poi-search/chip-translations": {},
  "/api/integrations/data-source": { sources: [] },
  "/api/integrations/transit/stops": [],
  "/api/saved/labels": { labels: [] },
};

function answerWith(answers: Answers) {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const { pathname, searchParams } = new URL(String(input), "http://localhost");
    const asked = `${pathname}?q=${searchParams.get("q")}`;
    if (asked in answers) return Response.json(answers[asked]);
    if (pathname in answers) return Response.json(answers[pathname]);
    if (pathname in EMPTY_ANSWERS) return Response.json(EMPTY_ANSWERS[pathname]);
    throw new TypeError(`Unexpected request in the search selection test: ${pathname}`);
  });
}

beforeEach(() => {
  session.signedIn = false;
  flyToMock.mockReset();
  fitBoundsMock.mockReset();
  launchExploreFromPlace.mockReset();
  launchExploreTextSearch.mockReset();
  launchTextSearch.mockReset();
  frameSearchArea.mockReset();
  fakeMap.state.center = { lng: 10, lat: 53.55 };
  fakeMap.state.zoom = 12;
  useSearchStore.getState().reset();
  useDirectionsStore.getState().close();
  useCategorySearchStore.getState().clearCategory();
  useDataSourceStore.getState().setActiveSource(null);
  useCategorySearchStore.setState({ anchor: null, exploreBoxOpen: false, activeCategory: null });
  usePlaceStore.setState({ selectedPlace: null });
  useSidebarStore.setState({ activeSidebarId: null });
  // Without the AI parse, Enter on a word with no confident match searches the visible area.
  localStorage.clear();
  configureStorage(localStorageAdapter);
  useSettingsStore.setState({ aiSearchEnabled: false });
  useSettingsStore.getState().setSearchHistoryEnabled(true);
  useRecentSearchStore.getState().clear();
});

afterEach(() => vi.unstubAllGlobals());

/** What a selection did, in the terms a user sees: the open place and panel, the map, the searches. */
function outcome() {
  const place = usePlaceStore.getState().selectedPlace;
  const category = useCategorySearchStore.getState();
  return {
    query: useSearchStore.getState().query,
    place: place
      ? {
          name: place.name,
          address: place.address,
          coordinates: place.coordinates,
          category: place.category,
          transitStop: place.transitStop?.name,
        }
      : null,
    panel: useSidebarStore.getState().activeSidebarId,
    flyTo: flyToMock.mock.calls,
    fitBounds: fitBoundsMock.mock.calls,
    activeCategory: category.activeCategory,
    activeBrand: category.activeBrand?.qid ?? null,
    activeSource: useDataSourceStore.getState().activeSource,
    textSearch: launchTextSearch.mock.calls.map((call) => call[1]),
    exploreTextSearch: launchExploreTextSearch.mock.calls.map((call) => call[2]),
    framed: frameSearchArea.mock.calls.map((call) => call[1]),
  };
}

const nothingDone = {
  place: null,
  panel: null,
  flyTo: [],
  fitBounds: [],
  activeCategory: null,
  activeBrand: null,
  activeSource: null,
  textSearch: [],
  exploreTextSearch: [],
  framed: [],
};

const SUGGEST = "/api/integrations/search-suggestions/search";
const suggestions = (...rows: object[]) => ({
  suggestions: rows,
  attributions: [],
  partial: false,
});
const KOELN = {
  id: "osm:relation/62578",
  label: "Köln",
  sublabel: "Köln, Nordrhein-Westfalen, Deutschland",
  coordinates: [6.96, 50.94],
  type: "region",
  rawCategory: "place/city",
};
const BERLINER_TOR = {
  id: "osm:node/2",
  label: "Berliner Tor",
  sublabel: "Hamburg, Germany",
  coordinates: [10.024, 53.553],
  type: "poi",
  rawCategory: "railway/station",
};

const PARKING_REGISTRY = new IntegrationRegistry([
  {
    id: "parking",
    name: "Parking",
    enabled: true,
    isBuiltIn: true,
    domains: ["data-source"],
    frontend: { searchCategory: { id: "parking", label: "Parking" } },
  },
]);

interface SelectionCase {
  branch: string;
  registry?: IntegrationRegistry;
  answers?: Answers;
  setup?: () => void;
  typed: string;
  row: RegExp;
  expected: ReturnType<typeof outcome>;
}

const CASES: SelectionCase[] = [
  {
    branch: "recent_search",
    setup: () => useRecentSearchStore.getState().add("pizza margherita"),
    typed: "pizza",
    row: /^pizza margherita/,
    expected: {
      ...nothingDone,
      query: "pizza margherita",
      textSearch: ["pizza margherita"],
    },
  },
  {
    branch: "text_search",
    typed: "bakery",
    row: /search\.searchQueryInArea/,
    expected: { ...nothingDone, query: "bakery", textSearch: ["bakery"] },
  },
  {
    branch: "labeled_place",
    setup: () => {
      session.signedIn = true;
    },
    answers: {
      "/api/saved/labels": {
        labels: [
          {
            id: "0193e4a0-0000-7000-8000-000000000201",
            label: "home",
            icon: null,
            name: "Wohnung",
            address: "Lange Reihe 1, Hamburg",
            lat: 53.556,
            lng: 10.011,
            placeId: null,
          },
        ],
      },
    },
    typed: "Lange",
    row: /saved\.home/,
    expected: {
      ...nothingDone,
      query: "saved.home",
      place: {
        name: "Wohnung",
        address: "Lange Reihe 1, Hamburg",
        coordinates: [10.011, 53.556],
        category: undefined,
        transitStop: undefined,
      },
      panel: PANEL.PLACE,
      flyTo: [[[10.011, 53.556], 15]],
    },
  },
  {
    branch: "transit_stop",
    answers: {
      "/api/integrations/search-suggestions/search": {
        suggestions: [
          {
            id: HAMBURG_HBF.id,
            label: HAMBURG_HBF.name,
            coordinates: [HAMBURG_HBF.lng, HAMBURG_HBF.lat],
            type: "transit_stop",
            transitStop: HAMBURG_HBF,
          },
        ],
      },
    },
    typed: "Hamburg Hbf",
    row: /^Hamburg Hbf/,
    expected: {
      ...nothingDone,
      query: "Hamburg Hbf",
      place: {
        name: "Hamburg Hbf",
        address: "Hamburg Hbf",
        coordinates: [HAMBURG_HBF.lng, HAMBURG_HBF.lat],
        category: "station",
        transitStop: "Hamburg Hbf",
      },
      panel: PANEL.PLACE,
      flyTo: [[[HAMBURG_HBF.lng, HAMBURG_HBF.lat], 15]],
    },
  },
  {
    branch: "brand",
    answers: {
      "/api/integrations/search-suggestions/search": {
        suggestions: brandSuggestionRows(
          [
            {
              qid: "Q37158",
              name: "Starbucks",
              kind: ["brand"],
              matchedOn: "name",
              matchedValue: "Starbucks",
              presence: "here",
            },
          ],
          "",
        ),
      },
    },
    typed: "Starbu",
    row: /^Starbucks/,
    expected: {
      ...nothingDone,
      query: "Starbucks",
      panel: PANEL.CATEGORY,
      // A chain is searched as a filter over places, not as one of the fixed categories.
      activeCategory: "nlp:filter",
      activeBrand: "Q37158",
    },
  },
  {
    branch: "category",
    typed: "restaurant",
    row: /^category\.names\.restaurants/,
    expected: {
      ...nothingDone,
      query: "category.names.restaurants",
      panel: PANEL.CATEGORY,
      activeCategory: "restaurants",
    },
  },
  {
    branch: "category in a town",
    answers: { [`${SUGGEST}?q=Köln`]: suggestions(KOELN) },
    typed: "pharmacy in Köln",
    row: /^search\.categoryInPlace Nordrhein-Westfalen, Deutschland$/,
    expected: {
      ...nothingDone,
      query: "search.categoryInPlace",
      panel: PANEL.CATEGORY,
      activeCategory: "pharmacies",
      framed: [{ coordinates: [6.96, 50.94], radiusMetres: 4_000 }],
    },
  },
  {
    branch: "data-source category near a station",
    registry: PARKING_REGISTRY,
    answers: {
      "/api/integrations/data-source": { sources: [{ id: "parking", minZoom: 8 }] },
      [`${SUGGEST}?q=Berliner Tor`]: suggestions(BERLINER_TOR),
    },
    typed: "Berliner Tor parking",
    row: /^search\.categoryNearPlace/,
    expected: {
      ...nothingDone,
      query: "search.categoryNearPlace",
      panel: PANEL.DATASOURCE,
      activeSource: "parking",
      framed: [{ coordinates: [10.024, 53.553], radiusMetres: 1_000 }],
    },
  },
  {
    branch: "category around the area on the map",
    typed: "pharmacies near me",
    row: /^category\.names\.pharmacies/,
    expected: {
      ...nothingDone,
      query: "category.names.pharmacies",
      panel: PANEL.CATEGORY,
      activeCategory: "pharmacies",
    },
  },
  {
    branch: "data-source category",
    registry: PARKING_REGISTRY,
    answers: { "/api/integrations/data-source": { sources: [{ id: "parking" }] } },
    typed: "parking",
    row: /^Parking search\.searchCategory$/,
    expected: {
      ...nothingDone,
      query: "Parking",
      panel: PANEL.DATASOURCE,
      activeSource: "parking",
    },
  },
  {
    branch: "coordinates",
    typed: "52.52, 13.405",
    row: /52\.52/,
    expected: {
      ...nothingDone,
      query: "52.52, 13.405",
      place: {
        name: "52.52, 13.405",
        address: "52.52, 13.405",
        coordinates: [13.405, 52.52],
        category: "address",
        transitStop: undefined,
      },
      panel: PANEL.PLACE,
      flyTo: [[[13.405, 52.52], 15]],
    },
  },
  {
    branch: "region",
    answers: {
      "/api/integrations/search-suggestions/search": {
        suggestions: [
          {
            id: "osm:relation/62782",
            label: "Hamburg",
            sublabel: "Germany",
            coordinates: [10.0, 53.55],
            type: "region",
            rawCategory: "place/city",
          },
        ],
      },
    },
    typed: "Hambur",
    row: /^Hamburg/,
    expected: {
      ...nothingDone,
      query: "Hamburg",
      place: {
        name: "Hamburg",
        address: "Germany",
        coordinates: [10.0, 53.55],
        category: "region",
        transitStop: undefined,
      },
      panel: PANEL.PLACE,
    },
  },
  {
    branch: "a square",
    answers: {
      "/api/integrations/search-suggestions/search": {
        suggestions: [
          {
            id: "osm:way/22736490",
            label: "Alexanderplatz",
            sublabel: "Alexanderplatz, Berlin, Germany",
            coordinates: [13.4132, 52.5219],
            boundingBox: [13.4094, 52.5204, 13.4159, 52.5236],
            type: "region",
            rawCategory: "place/square",
          },
        ],
      },
    },
    typed: "Alexanderpl",
    row: /^Alexanderplatz/,
    expected: {
      ...nothingDone,
      query: "Alexanderplatz",
      place: {
        name: "Alexanderplatz",
        address: "Alexanderplatz, Berlin, Germany",
        coordinates: [13.4132, 52.5219],
        category: "region",
        transitStop: undefined,
      },
      panel: PANEL.PLACE,
      fitBounds: [
        [
          [
            [13.4094, 52.5204],
            [13.4159, 52.5236],
          ],
          60,
          { maxZoom: 15 },
        ],
      ],
    },
  },
  {
    branch: "a geocoded station",
    answers: {
      "/api/integrations/search-suggestions/search": {
        suggestions: [
          {
            id: "osm:node/1",
            label: "Hamburg Hbf",
            sublabel: "Hamburg, Germany",
            coordinates: [10.0069, 53.5528],
            type: "poi",
            rawCategory: "railway/station",
          },
        ],
      },
      "/api/integrations/transit/stops": [HAMBURG_HBF],
    },
    typed: "Hamburg Hbf",
    row: /^Hamburg Hbf/,
    expected: {
      ...nothingDone,
      query: "Hamburg Hbf",
      place: {
        name: "Hamburg Hbf",
        address: "Hamburg Hbf",
        coordinates: [HAMBURG_HBF.lng, HAMBURG_HBF.lat],
        category: "station",
        transitStop: "Hamburg Hbf",
      },
      panel: PANEL.PLACE,
      flyTo: [[[10.0069, 53.5528], 15]],
    },
  },
  {
    branch: "nearby-freetext",
    setup: () =>
      useCategorySearchStore.setState({
        anchor: {
          id: "osm:node/9",
          primaryScheme: "osm",
          ids: { osm: "node/9" },
          name: "Rathaus",
          address: "Rathausmarkt 1",
          coordinates: [9.993, 53.55],
        },
      }),
    typed: "pizza",
    row: /search\.searchFreeText/,
    expected: { ...nothingDone, query: "pizza", exploreTextSearch: ["pizza"] },
  },
];

describe("choosing a search suggestion", () => {
  it("only requests the forward geocode on submit and opens its answer with AI off", async () => {
    const geocode = "/api/integrations/geocoding/geocode";
    answerWith({
      [geocode]: [
        {
          id: "osm:node/9",
          label: "Hamburg",
          type: "region",
          coordinates: [10, 53.55],
          confidence: 1,
        },
      ],
    });
    const requests = vi.spyOn(globalThis, "fetch");
    render(
      <IntegrationRegistryContext.Provider value={new IntegrationRegistry([])}>
        <IntegrationDisclosuresProvider value={[]}>
          <SearchBar />
        </IntegrationDisclosuresProvider>
      </IntegrationRegistryContext.Provider>,
      { wrapper: createQueryWrapper() },
    );
    const input = screen.getByLabelText("search.ariaLabel");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "Hamburg" } });
    const lookups = () => requests.mock.calls.filter(([url]) => String(url).includes(geocode));
    await waitFor(() =>
      expect(
        requests.mock.calls.some(([url]) => String(url).includes("/search-suggestions/search")),
      ).toBe(true),
    );
    expect(lookups()).toHaveLength(0);
    fireEvent.submit(input.closest("form") as HTMLFormElement);
    await waitFor(() => expect(usePlaceStore.getState().selectedPlace?.id).toBe("osm:node/9"));
    expect(lookups()).toHaveLength(1);
  });

  const renderSearch = (registry = new IntegrationRegistry([])) => {
    render(
      <IntegrationRegistryContext.Provider value={registry}>
        <IntegrationDisclosuresProvider value={[]}>
          <SearchBar />
        </IntegrationDisclosuresProvider>
      </IntegrationRegistryContext.Provider>,
      { wrapper: createQueryWrapper() },
    );
    const input = screen.getByLabelText("search.ariaLabel");
    fireEvent.focus(input);
    return {
      type: (value: string) => fireEvent.change(input, { target: { value } }),
      submit: () => fireEvent.submit(input.closest("form") as HTMLFormElement),
    };
  };

  it("lets a new dictation supersede Enter before the first transcript", async () => {
    answerWith({});
    const answer = globalThis.fetch;
    const pending = Promise.withResolvers<void>();
    const lookup = vi.fn(async () => {
      await pending.promise;
      return Response.json(suggestions(KOELN));
    });
    vi.stubGlobal("fetch", (input: RequestInfo | URL) =>
      String(input).includes(SUGGEST) ? lookup() : answer(input),
    );
    const abort = vi.fn();
    vi.stubGlobal(
      "SpeechRecognition",
      class {
        start = vi.fn();
        abort = abort;
      },
    );

    const search = renderSearch();
    const mic = await screen.findByLabelText("search.voiceSearchAriaLabel");
    search.type("Köln");
    search.submit();
    await waitFor(() => expect(lookup).toHaveBeenCalled());
    fireEvent.click(mic);
    expect(mic).toHaveAttribute("aria-pressed", "true");
    pending.resolve();
    await screen.findByRole("option", { name: /Nordrhein-Westfalen/ });
    expect(outcome().place).toBeNull();
    expect(abort).not.toHaveBeenCalled();
    expect(mic).toHaveAttribute("aria-pressed", "true");
  });

  it.each(["type", "stop then type", "escape", "submit"])(
    "keeps a late voice result from taking over after %s",
    async (action) => {
      answerWith({});
      const abort = vi.fn();
      let recognition: Recognition;
      class Recognition {
        onresult: ((event: unknown) => void) | null = null;
        stop = vi.fn();
        abort = abort;
        start() {
          recognition = this;
        }
      }
      vi.stubGlobal("SpeechRecognition", Recognition);
      const dictate = (transcript: string, isFinal: boolean) =>
        act(() =>
          recognition.onresult?.({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] }),
        );
      const search = renderSearch();
      const mic = await screen.findByLabelText("search.voiceSearchAriaLabel");
      fireEvent.click(mic);
      dictate("Ber", false);
      expect(outcome().query).toBe("Ber");
      if (action === "stop then type") fireEvent.click(mic);
      if (action === "escape") fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
      else if (action === "submit") search.submit();
      else search.type("Bonn");
      dictate("Berlin", true);
      expect(outcome().query).toBe(action === "escape" || action === "submit" ? "Ber" : "Bonn");
      expect(mic).toHaveAttribute("aria-pressed", "false");
      expect(abort).toHaveBeenCalledOnce();
    },
  );

  it("searches the category at the place on Enter, even before the place is found", async () => {
    answerWith({ [`${SUGGEST}?q=Köln`]: suggestions(KOELN) });
    const search = renderSearch();
    search.type("Köln pharmacy");
    search.submit();
    await waitFor(() =>
      expect(useCategorySearchStore.getState().activeCategory).toBe("pharmacies"),
    );
    expect(frameSearchArea.mock.calls.map((call) => call[1])).toEqual([
      { coordinates: [6.96, 50.94], radiusMetres: 4_000 },
    ]);
    expect(launchTextSearch).not.toHaveBeenCalled();
  });

  it("opens a place called exactly what was typed before the category there", async () => {
    const named = {
      id: "osm:node/3",
      label: "Hotel Hamburg",
      sublabel: "Hotel Hamburg, Hamburg, Germany",
      coordinates: [10.001, 53.551],
      type: "poi",
      rawCategory: "tourism/hotel",
    };
    const hamburg = {
      ...KOELN,
      id: "osm:relation/62782",
      label: "Hamburg",
      coordinates: [10, 53.55],
    };
    answerWith({
      [`${SUGGEST}?q=Hotel Hamburg`]: suggestions(named),
      [`${SUGGEST}?q=Hamburg`]: suggestions(hamburg),
    });
    const search = renderSearch();
    search.type("Hotel Hamburg");
    await screen.findByRole("option", { name: /categoryInPlace/ });
    expect(
      screen
        .getAllByRole("option")
        .map((option) => option.textContent?.split(/(?=search\.|Hamburg, )/)[0]),
    ).toEqual([expect.stringContaining("Hotel Hamburg"), expect.anything(), expect.anything()]);
    search.submit();
    await waitFor(() => expect(usePlaceStore.getState().selectedPlace?.id).toBe("osm:node/3"));
  });

  it("frames a town no wider than a data source answers", async () => {
    // Parking spaces are only listed from zoom 12, which a whole town on a phone is below.
    answerWith({
      "/api/integrations/data-source": { sources: [{ id: "parking", minZoom: 12 }] },
      [`${SUGGEST}?q=Köln`]: suggestions(KOELN),
    });
    const search = renderSearch(PARKING_REGISTRY);
    search.type("parking in Köln");
    fireEvent.click(await screen.findByRole("option", { name: /categoryInPlace/ }));
    const { radiusMetres } = frameSearchArea.mock.calls[0]?.[1] ?? {};
    const metresPerPixel = (78_271.5 * Math.cos((50.94 * Math.PI) / 180)) / 2 ** 12;
    expect((2 * radiusMetres) / metresPerPixel).toBeLessThanOrEqual(200);
    expect(radiusMetres).toBeGreaterThan(500);
  });

  it("does not offer the town of a longer name while the new one is looked up", async () => {
    const mills = {
      ...KOELN,
      id: "osm:node/5",
      label: "New York Mills",
      coordinates: [-95.4, 46.5],
    };
    answerWith({ [`${SUGGEST}?q=New York Mills`]: suggestions(mills) });
    const answered = globalThis.fetch;
    let asked = false;
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      if (new URL(String(input), "http://localhost").searchParams.get("q") !== "New York")
        return answered(input);
      asked = true;
      return new Promise(() => {});
    });
    const search = renderSearch();
    search.type("pharmacy in New York Mills");
    await screen.findByRole("option", { name: /categoryInPlace/ });
    search.type("pharmacy in New York");
    await waitFor(() => expect(asked).toBe(true));
    expect(screen.queryByRole("option", { name: /categoryInPlace/ })).toBeNull();
  });

  it("asks for no second place while the text names none", async () => {
    answerWith({});
    const requests = vi.spyOn(globalThis, "fetch");
    const search = renderSearch();
    search.type("pharmacy");
    await screen.findByRole("option", { name: /searchQueryInArea/ });
    const asked = () => requests.mock.calls.filter(([url]) => String(url).includes(SUGGEST));
    await waitFor(() => expect(asked()).toHaveLength(1));
    // A second lookup would start with the first or right after its answer.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(asked()).toHaveLength(1);
  });

  it.each(CASES)(
    "acts on a $branch row",
    async ({
      answers = {},
      registry = new IntegrationRegistry([]),
      setup,
      typed,
      row,
      expected,
    }) => {
      answerWith(answers);
      setup?.();
      render(
        <IntegrationRegistryContext.Provider value={registry}>
          <IntegrationDisclosuresProvider value={[]}>
            <SearchBar />
          </IntegrationDisclosuresProvider>
        </IntegrationRegistryContext.Provider>,
        { wrapper: createQueryWrapper() },
      );
      const input = screen.getByLabelText("search.ariaLabel");
      fireEvent.focus(input);
      fireEvent.change(input, { target: { value: typed } });

      fireEvent.click(await screen.findByRole("option", { name: row }));

      await waitFor(() => expect(outcome()).toEqual(expected));
      // A late map move or search would otherwise slip past the first matching poll.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(outcome()).toEqual(expected);
    },
  );
});
