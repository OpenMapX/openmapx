// @vitest-environment jsdom

import {
  type AlongRoutePoi,
  type CategoryPlace,
  filterRoutePois,
  type LngLat,
  MAX_DIRECTIONS_WAYPOINTS,
  prepareRouteMatcher,
  projectRoutePois,
  type Route,
  type RouteStopDetour,
  useDirectionsStore,
} from "@openmapx/core";
import en from "@openmapx/i18n/locales/en.json";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { MobileSheetContext } from "@/components/panels/sheet/sheetState";
import type { PlannedRouteSearch } from "@/lib/navigation/usePlannedRouteSearch";
import { nth } from "@/test";

const KM = 1 / 111.32;

const fixture = vi.hoisted(() => ({
  search: undefined as unknown as PlannedRouteSearch,
  queries: [] as unknown[],
  brand: vi.fn(),
  detour: undefined as RouteStopDetour | undefined,
  detourInputs: [] as { candidate: unknown; provider?: string; request: unknown }[],
  retry: vi.fn(),
  flyTo: vi.fn(),
  snapTo: vi.fn(),
}));

vi.mock("@/lib/navigation/usePlannedRouteSearch", () => ({
  usePlannedRouteSearch: (_geometry: unknown, query: unknown) => {
    fixture.queries.push(query);
    return query ? fixture.search : { ...fixture.search, results: [], totalChunks: 0 };
  },
  usePlannedStopDetour: (input: { candidate: unknown; provider?: string; request: unknown }) => {
    fixture.detourInputs.push(input);
    return { detour: input.candidate ? fixture.detour : undefined, isPending: false };
  },
}));
vi.mock("@/integration-api/map/MapContext", () => ({
  useMapOptional: () => ({ flyTo: fixture.flyTo }),
}));
vi.mock("@/components/panels/place/useDataSourceI18nResolver", () => ({
  useDataSourceI18nResolver: (integrationId: string | undefined) => (value: unknown) =>
    value && typeof value === "object" && "$t" in value
      ? `${integrationId}:${String(value.$t)}`
      : "",
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useBrandSuggest: fixture.brand,
}));
vi.mock("@/components/navigation/RouteSearchResultsLayer", () => ({
  RouteSearchResultsLayer: ({
    results,
    onSelect,
  }: {
    results: AlongRoutePoi<CategoryPlace>[];
    onSelect: (poi: AlongRoutePoi<CategoryPlace>) => void;
  }) => (
    <button type="button" onClick={() => onSelect(nth(results, -1))}>
      Tap last pin
    </button>
  ),
}));

import { RouteStopSearch } from "./RouteStopSearch";

const geometry: LngLat[] = Array.from({ length: 41 }, (_, i) => [i * KM, 0]);
const route = {
  geometry,
  distance: 40_000,
  duration: 1800,
  legs: [],
  steps: [],
} as unknown as Route;

const poi = (id: string, km: number): AlongRoutePoi<CategoryPlace> => ({
  place: { id, name: `Station ${id}`, coordinates: [km * KM, 0.001] },
  alongMeters: km * 1000,
  deviationMeters: 110,
  detourMeters: 220,
  detourSeconds: 16,
});

const baseSearch = (): PlannedRouteSearch => ({
  results: [poi("a", 12), poi("b", 30)],
  isSearching: false,
  settledChunks: 2,
  totalChunks: 2,
  failedChunks: 0,
  incomplete: false,
  truncated: false,
  capped: false,
  searchedMeters: 40_000,
  retry: fixture.retry,
  fuelPrices: null,
});

function setWaypoints(coords: LngLat[]) {
  const store = useDirectionsStore.getState();
  store.close();
  store.setWaypoint(0, nth(coords, 0), "Home");
  store.setWaypoint(1, nth(coords, -1), "Work");
  for (const [i, c] of coords.slice(1, -1).entries()) store.insertWaypoint(i + 1, c, `Stop ${i}`);
}

function view({
  units = "metric" as "metric" | "imperial",
  sheet = false,
  detent = "mid",
  mode = "motorcycle",
}: {
  mode?: Route["mode"];
  units?: "metric" | "imperial";
  sheet?: boolean;
  detent?: "peek" | "mid" | "full";
} = {}) {
  const content: ReactNode = (
    <RouteStopSearch
      route={{ ...route, mode }}
      provider="valhalla"
      request={{ mode, lang: "en" }}
      units={units}
    />
  );
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      {sheet ? (
        <MobileSheetContext.Provider
          value={{
            detent,
            isExpanded: detent === "full",
            inSheet: true,
            snapTo: fixture.snapTo,
          }}
        >
          {content}
        </MobileSheetContext.Provider>
      ) : (
        content
      )}
    </NextIntlClientProvider>
  );
}

beforeEach(() => {
  fixture.search = baseSearch();
  fixture.queries = [];
  fixture.brand.mockReset().mockReturnValue({ data: { matches: [] } });
  fixture.detour = undefined;
  fixture.detourInputs = [];
  fixture.retry.mockReset();
  fixture.flyTo.mockReset();
  fixture.snapTo.mockReset();
  setWaypoints([
    [0, 0],
    [40 * KM, 0],
  ]);
});

const chip = (name: string) => screen.getByRole("button", { name });

describe("RouteStopSearch", () => {
  it.each([
    ["coffee on my route", "cafes", "Cafés", "Café Park"],
    ["coffee shop on my route", "cafes", "Cafés", "Café Park"],
    ["Café an der Route", "cafes", "Cafés", "Café Park"],
    ["tankstelle an der route", "preset:amenity/fuel", "Fuel", "Aral"],
    ["supermarché sur l’itinéraire", "supermarkets", "Supermarkets", "Marché"],
    ["supermarché sur l'itinéraire", "supermarkets", "Supermarkets", "Marché"],
  ])("offers %s and waits for both explicit search and Add stop", (text, category, label, name) => {
    // Synthetic places either side of the one-kilometre corridor.
    const nearby: CategoryPlace = { id: "a", name, coordinates: [12 * KM, 0.001] };
    const distant: CategoryPlace = { id: "b", name: "Too far away", coordinates: [13 * KM, 0.02] };
    fixture.search.results = filterRoutePois(
      projectRoutePois([distant, nearby], prepareRouteMatcher(geometry)),
      0,
      { lookaheadMeters: route.distance },
    );
    fixture.detour = {
      id: "a",
      kind: "network",
      seconds: 300,
      meters: 2400,
      provider: "valhalla",
      access: { kind: "coordinate", coordinates: nearby.coordinates },
      waypoints: [],
    };
    const addStop = vi.spyOn(useDirectionsStore.getState(), "insertWaypoint");
    try {
      render(view());
      fireEvent.click(chip("Chain or category"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
      expect(fixture.queries.at(-1)).toBeNull();
      expect(fixture.brand).toHaveBeenLastCalledWith("", undefined, { enabled: false });
      fireEvent.click(chip(`Search along the route for ${label}`));
      expect(fixture.queries.at(-1)).toEqual({ category });
      expect(nth(fixture.search.results, 0).deviationMeters).toBeLessThan(1000);
      expect(screen.queryByText("Too far away")).toBeNull();
      fireEvent.click(screen.getByText(name));
      expect(screen.getByText("+5 min by road")).toBeVisible();
      expect(addStop).not.toHaveBeenCalled();
      fireEvent.click(chip("Add stop"));
      expect(addStop).toHaveBeenCalledOnce();
      expect(nth(useDirectionsStore.getState().waypoints, 1).coords).toEqual(nearby.coordinates);
    } finally {
      addStop.mockRestore();
    }
  });

  it.each([
    "coffee on my route under 5 minutes",
    "coffee open now on my route",
    "pharmacy open now along my route",
    "coffee",
  ])("never drops constraints or guesses a route search for %s", (text) => {
    render(view());
    fireEvent.click(chip("Chain or category"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: text } });
    expect(screen.queryByRole("button", { name: /Search along the route for/ })).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue(text);
    if (text !== "coffee") {
      expect(screen.getByText(/without opening hours or a detour limit/)).toBeVisible();
      expect(fixture.brand).toHaveBeenLastCalledWith("", undefined, { enabled: false });
    }
    expect(fixture.queries.at(-1)).toBeNull();
  });

  it("keeps ordinary chain search available", async () => {
    render(view());
    fireEvent.click(chip("Chain or category"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Aldi" } });
    await waitFor(() =>
      expect(fixture.brand).toHaveBeenLastCalledWith("Aldi", undefined, { enabled: true }),
    );
  });

  it("renders each chip icon in the chip's icon slot, so it gets the chip's icon spacing", () => {
    render(view());
    for (const name of ["Fuel", "Charging", "Hotels", "Chain or category"]) {
      const icon = chip(name).querySelector(".MuiChip-icon");
      expect(icon).not.toBeNull();
      expect(icon?.querySelector("svg")).not.toBeNull();
    }
  });

  it("searches the chosen kind and lists results by distance from the start", () => {
    render(view());
    expect(chip("Fuel")).toHaveAttribute("aria-pressed", "false");
    expect(fixture.queries.at(-1)).toBeNull();
    expect(screen.queryByText("Station a")).toBeNull();
    fireEvent.click(chip("Fuel"));
    expect(fixture.queries.at(-1)).toEqual({ category: "preset:amenity/fuel" });
    expect(chip("Fuel")).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText("2 places along the route")).toBeInTheDocument();
    expect(screen.getByText(/12 km from start/)).toBeInTheDocument();
    fireEvent.click(chip("Fuel"));
    expect(fixture.queries.at(-1)).toBeNull();
    fireEvent.click(chip("Charging"));
    expect(fixture.queries.at(-1)).toEqual({ category: "ev_charging" });
  });

  it.each([
    ["walking", ["Drinking water", "Toilets", "Cafés"], ["Fuel", "Parking", "Bike shops"]],
    ["cycling", ["Drinking water", "Toilets", "Bike shops"], ["Fuel", "Parking"]],
    ["driving", ["Fuel", "Charging", "Parking"], ["Drinking water", "Bike shops"]],
  ] as const)("offers the kinds of stop that suit %s", (mode, offered, missing) => {
    render(view({ mode }));
    for (const name of offered) expect(chip(name)).toBeVisible();
    for (const name of missing) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("keeps a search over a change of mode only while the mode offers that kind", () => {
    const { rerender } = render(view({ mode: "driving" }));
    fireEvent.click(chip("Cafés"));
    rerender(view({ mode: "cycling" }));
    expect(fixture.queries.at(-1)).toEqual({ category: "cafes" });
    fireEvent.click(chip("Bike shops"));
    expect(fixture.queries.at(-1)).toEqual({ category: "preset:shop/bicycle" });
    rerender(view({ mode: "driving" }));
    expect(fixture.queries.at(-1)).toBeNull();
    expect(screen.queryByText("Station a")).toBeNull();
  });

  it("shows each fuel station's price and age, or that it is unknown, and credits the price", () => {
    fixture.search.results.push(poi("c", 35));
    fixture.search.fuelPrices = new Map([
      [
        "a",
        {
          status: "priced",
          result: {
            id: "tk-a",
            name: "Aral",
            coordinates: [12 * KM, 0.001],
            source: "tankerkoenig",
            variant: "open",
            labelSummary: { $t: "summary.priceAge" },
            contributors: [{ sourceId: "tankerkoenig", name: "Tankerkönig prices" }],
          },
        },
      ],
      ["b", { status: "unknown" }],
      ["c", { status: "loading" }],
    ]);
    render(view());
    fireEvent.click(chip("Fuel"));
    const row = (name: string) => screen.getByText(name).closest("[role=button]") as HTMLElement;
    expect(row("Station a")).toHaveTextContent("12 km from start");
    expect(row("Station a")).toHaveTextContent("fuel:summary.priceAge");
    expect(row("Station b")).toHaveTextContent("Price unknown");
    expect(row("Station c")).not.toHaveTextContent("Price unknown");
    expect(row("Station c")).not.toHaveTextContent("summary");
    fireEvent.click(screen.getByRole("button", { name: en.footer.attributions }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Tankerkönig prices");
  });

  it("shows the plugs of a charging stop", () => {
    const charger = poi("c", 35);
    charger.place.osmTags = { "socket:type2_combo": "4", "socket:type2_combo:output": "300 kW" };
    fixture.search.results.push(charger);
    render(view());
    fireEvent.click(chip("Charging"));
    expect(screen.getByText(/CCS2 \(300\skW\)/)).toBeVisible();
  });

  it("shows no price line for other kinds of stop", () => {
    render(view());
    fireEvent.click(chip("Parking"));
    expect(screen.queryByText(/Price unknown/)).toBeNull();
    expect(screen.queryByText(/summary/)).toBeNull();
  });

  it("uses miles for imperial units", () => {
    render(view({ units: "imperial" }));
    fireEvent.click(chip("Fuel"));
    expect(screen.getByText(/7\.5 mi from start/)).toBeInTheDocument();
  });

  it("adds the selected stop to a two-point route and leaves the search", () => {
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    expect(fixture.flyTo).toHaveBeenCalledWith([12 * KM, 0.001], 14);
    expect(fixture.detourInputs.at(-1)).toMatchObject({
      provider: "valhalla",
      request: { mode: "motorcycle", lang: "en" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Add stop" }));
    const waypoints = useDirectionsStore.getState().waypoints;
    expect(waypoints.map((wp) => [wp.type, wp.label])).toEqual([
      ["origin", "Home"],
      ["waypoint", "Station a"],
      ["destination", "Work"],
    ]);
    expect(nth(waypoints, 1).coords).toEqual([12 * KM, 0.001]);
    expect(fixture.queries.at(-1)).toBeNull();
  });

  it("keeps the user's stop order: a result past their stop goes after it", () => {
    setWaypoints([
      [0, 0],
      [20 * KM, 0],
      [40 * KM, 0],
    ]);
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station b"));
    fireEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(useDirectionsStore.getState().waypoints.map((wp) => wp.label)).toEqual([
      "Home",
      "Stop 0",
      "Station b",
      "Work",
    ]);
  });

  it("uses an existing entrance for detour cost and insertion without moving either selection", () => {
    // The entrance is before Station a, but the selected point is just after it.
    const selected: LngLat = [12.02 * KM, 0];
    const entrance: LngLat = [11.98 * KM, 0];
    useDirectionsStore.getState().insertWaypoint(1, selected, "Market", {
      placeId: "osm:node/9",
      routingEntrance: entrance,
    });
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    expect(fixture.detourInputs.at(-1)).toMatchObject({
      waypoints: [[0, 0], entrance, [40 * KM, 0]],
    });
    fireEvent.click(chip("Add stop"));
    expect(useDirectionsStore.getState().waypoints).toMatchObject([
      { label: "Home" },
      { label: "Market", coords: selected, place: { routingEntrance: entrance } },
      { label: "Station a", coords: [12 * KM, 0.001] },
      { label: "Work" },
    ]);
  });

  it("keeps the selected stop separate from the routing entrance", () => {
    const entrance: LngLat = [12 * KM, 0.0005];
    nth(fixture.search.results, 0).place.id = "osm:node/9";
    nth(fixture.search.results, 0).place.routingEntrance = entrance;
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    expect(screen.getByText("Routing to known entrance")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Add stop" }));
    expect(nth(useDirectionsStore.getState().waypoints, 1)).toMatchObject({
      coords: [12 * KM, 0.001],
      place: { routingEntrance: entrance },
    });
  });

  it("shows the road detour of the selected stop and disables an unreachable one", () => {
    fixture.detour = {
      id: "a",
      kind: "network",
      seconds: 300,
      meters: 2400,
      provider: "valhalla",
      access: { kind: "coordinate", coordinates: [12 * KM, 0.001] },
      waypoints: [],
    };
    const { rerender } = render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    const card = screen.getByRole("region", { name: "Station a" });
    expect(within(card).getByText("+5 min by road")).toBeInTheDocument();
    expect(within(card).getByText("+2.4 km")).toBeInTheDocument();
    fixture.detour = { ...fixture.detour, kind: "unreachable" } as RouteStopDetour;
    rerender(view());
    expect(screen.getByText("No route to this stop")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add stop" })).toBeDisabled();
  });

  it("explains why no more stops can be added", () => {
    const coords = Array.from(
      { length: MAX_DIRECTIONS_WAYPOINTS },
      (_, i) => [i * 4 * KM, 0] as LngLat,
    );
    setWaypoints(coords);
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    expect(screen.getByRole("button", { name: "Add stop" })).toBeDisabled();
    expect(
      screen.getByText("This route already has the maximum number of stops."),
    ).toBeInTheDocument();
  });

  it("reports progress, limits and failed parts of the route", () => {
    fixture.search = {
      ...baseSearch(),
      isSearching: true,
      settledChunks: 1,
      totalChunks: 4,
    };
    const { rerender } = render(view());
    fireEvent.click(chip("Hotels"));
    expect(screen.getByText("Searching along the route…")).toBeInTheDocument();
    expect(screen.getByRole("progressbar", { name: "Searching along the route…" })).toHaveAttribute(
      "aria-valuenow",
      "25",
    );
    expect(screen.getByText("12 km from start, ~+1 min")).toBeInTheDocument();
    fixture.search = {
      ...baseSearch(),
      capped: true,
      searchedMeters: 1_000_000,
      truncated: true,
      failedChunks: 1,
    };
    rerender(view());
    expect(
      screen.getByText("Only the first 1,000 km of the route were searched."),
    ).toBeInTheDocument();
    expect(screen.getByText("Busy areas show only a selection of places.")).toBeInTheDocument();
    expect(screen.getByText("Part of the route could not be searched.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(fixture.retry).toHaveBeenCalledTimes(1);
  });

  it("does not call a route with no answer an empty one", () => {
    fixture.search = { ...baseSearch(), results: [], failedChunks: 2, settledChunks: 2 };
    render(view());
    fireEvent.click(chip("Parking"));
    expect(screen.getByText("The route could not be searched.")).toBeInTheDocument();
    expect(screen.queryByText("Nothing found along the route")).toBeNull();
    expect(screen.queryByText("Part of the route could not be searched.")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("pages long result lists", () => {
    fixture.search = {
      ...baseSearch(),
      results: Array.from({ length: 25 }, (_, i) => poi(`p${i}`, 1 + i)),
    };
    render(view());
    fireEvent.click(chip("Restaurants"));
    expect(screen.queryByText("Station p20")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(screen.getByText("Station p24")).toBeInTheDocument();
  });

  it("opens the sheet fully when a pin selects a result on a phone, then shows the card", async () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    const { rerender } = render(view({ sheet: true }));
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByRole("button", { name: "Tap last pin" }));
    expect(fixture.snapTo).toHaveBeenCalledWith("full");
    expect(screen.getByRole("region", { name: "Station b" })).toBeInTheDocument();
    expect(fixture.flyTo).not.toHaveBeenCalled();
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(scrolled).not.toHaveBeenCalled();
    rerender(view({ sheet: true, detent: "full" }));
    await act(async () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(scrolled).toHaveBeenCalledTimes(1);
  });

  it("clears a stale selection when the route changes", () => {
    render(view());
    fireEvent.click(chip("Fuel"));
    fireEvent.click(screen.getByText("Station a"));
    expect(screen.getByRole("region", { name: "Station a" })).toBeInTheDocument();
    act(() => useDirectionsStore.getState().setActiveRouteIndex(1));
    expect(screen.queryByRole("region", { name: "Station a" })).toBeNull();
    expect(chip("Fuel")).toHaveAttribute("aria-pressed", "true");
  });
});
