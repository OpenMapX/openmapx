// @vitest-environment jsdom

import {
  type AlongRoutePoi,
  type CategoryPlace,
  MAX_DIRECTIONS_WAYPOINTS,
  useNavigationStore,
  useSettingsStore,
} from "@openmapx/core";
import en from "@openmapx/i18n/locales/en.json";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RouteFuelPrices } from "@/lib/navigation/useRouteFuelPrices";
import { createFakeMap, nth } from "@/test";

const fixture = vi.hoisted(() => ({
  results: [] as AlongRoutePoi<CategoryPlace>[],
  isLoading: false,
  fitBounds: vi.fn(),
  addStop: vi.fn(),
  cancel: vi.fn(),
  photo: undefined as unknown,
  matches: [] as unknown[],
  fuelPrices: null as RouteFuelPrices | null,
}));
vi.mock("@/lib/navigation/useRouteSearch", () => ({
  routeSearchQueryFor: (value: unknown) => value,
  useRouteSearch: () => ({
    results: fixture.results,
    isLoading: fixture.isLoading,
    fuelPrices: fixture.fuelPrices,
    addStop: fixture.addStop,
    cancelAddStop: fixture.cancel,
  }),
}));
vi.mock("@/components/panels/place/useDataSourceI18nResolver", () => ({
  useDataSourceI18nResolver: (integrationId: string | undefined) => (value: unknown) =>
    value && typeof value === "object" && "$t" in value
      ? `${integrationId}:${String(value.$t)}`
      : "",
}));
const fake = createFakeMap();
vi.mock("@/integration-api/map/MapContext", () => ({
  useMapOptional: () => ({
    mapRef: { current: fake.map },
    fitBounds: fixture.fitBounds,
    resetBearing: vi.fn(),
    flyTo: vi.fn(),
  }),
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useBrandSuggest: () => ({ data: { matches: fixture.matches } }),
  useBrandLogoAttribution: () => ({ data: fixture.photo }),
}));
vi.mock("./RouteSearchResultsLayer", () => ({
  RouteSearchResultsLayer: ({
    results,
    onSelect,
  }: {
    results: AlongRoutePoi<CategoryPlace>[];
    onSelect: (poi: AlongRoutePoi<CategoryPlace>) => void;
  }) => (
    <button type="button" onClick={() => onSelect(nth(results, 0))}>
      Select stop
    </button>
  ),
}));

import { NAV_CHROME_TOP } from "@/lib/layout";
import { useRouteSearchStore } from "@/lib/navigation/routeSearchStore";
import { resolvedStyle } from "@/test/resolvedStyle";
import { RouteSearchControl } from "./RouteSearchControl";

function view() {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      <RouteSearchControl />
    </NextIntlClientProvider>
  );
}
const poi = () =>
  ({
    place: { id: "stop", name: "River services", coordinates: [0.001, 0.001] },
    alongMeters: 100,
    deviationMeters: 20,
    detourSeconds: 3,
    detourMeters: 40,
  }) as AlongRoutePoi<CategoryPlace>;
beforeEach(() => {
  fixture.results = [poi()];
  fixture.isLoading = false;
  fixture.photo = undefined;
  fixture.matches = [];
  fixture.fuelPrices = null;
  fixture.cancel.mockReset();
  fixture.addStop.mockReset();
  fixture.fitBounds.mockClear();
  useRouteSearchStore.getState().reset();
  useRouteSearchStore.getState().setCategoryKey("preset:amenity/fuel");
});
describe("route stop fuel price", () => {
  it("shows the selected station's price and age and credits its source", () => {
    fixture.fuelPrices = new Map([
      [
        "stop",
        {
          status: "priced",
          result: {
            id: "tk",
            name: "River services",
            coordinates: [0.001, 0.001],
            source: "tankerkoenig",
            variant: "open",
            labelSummary: { $t: "summary.priceAge" },
            contributors: [{ sourceId: "tankerkoenig", name: "Tankerkönig prices" }],
          },
        },
      ],
    ]);
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    expect(screen.getByText("fuel:summary.priceAge")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.footer.attributions }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Tankerkönig prices");
  });

  it("says the price is unknown when no station matched", () => {
    fixture.fuelPrices = new Map([["stop", { status: "unknown" }]]);
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    expect(screen.getByText("Price unknown")).toBeInTheDocument();
  });

  it("shows no price line while the price is looked up or for other stops", () => {
    fixture.fuelPrices = new Map([["stop", { status: "loading" }]]);
    const { unmount } = render(view());
    fireEvent.click(screen.getByText("Select stop"));
    expect(screen.queryByText("Price unknown")).toBeNull();
    unmount();
    fixture.fuelPrices = null;
    useRouteSearchStore.getState().setCategoryKey("parking");
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    expect(screen.queryByText("Price unknown")).toBeNull();
  });
});

describe("route stop confidence", () => {
  it("explains the stop limit before offering to add another stop", () => {
    const previous = useNavigationStore.getState().journey;
    const waypoints = Array.from({ length: MAX_DIRECTIONS_WAYPOINTS }, (_, i) => ({
      lng: i / 1000,
      lat: 0,
    }));
    const journey = { version: 2, mode: "driving", waypoints } as const;
    useNavigationStore.setState({ journey });
    try {
      render(view());
      fireEvent.click(screen.getByText("Select stop"));
      expect(screen.getByText(en.navigation.rsPlanStopLimit)).toBeInTheDocument();
      const add = screen.getByRole("button", { name: "Add" });
      expect(add).toBeDisabled();
      fireEvent.click(add);
      expect(fixture.addStop).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();

      act(() =>
        useNavigationStore.setState({
          journey: { ...journey, waypoints: waypoints.slice(1) },
        }),
      );
      expect(screen.queryByText(en.navigation.rsPlanStopLimit)).toBeNull();
      expect(screen.getByRole("button", { name: "Add" })).toBeEnabled();
    } finally {
      act(() => useNavigationStore.setState({ journey: previous }));
    }
  });

  it("credits only selected-card name, access and displayed detour metrics", () => {
    const name = { sourceId: "poi", name: "Stop name" };
    const coordinate = { sourceId: "coords", name: "Coordinate access" };
    const seconds = { sourceId: "engine", name: "Duration receipt" };
    const meters = { sourceId: "engine", name: "Distance receipt" };
    const hidden = { sourceId: "hidden", name: "Hidden rating" };
    fixture.results = [
      {
        ...poi(),
        place: {
          ...poi().place,
          contributors: [hidden],
          fieldContributors: { name: [name], coordinates: [coordinate], rating: [hidden] },
        },
        detour: {
          id: "stop",
          kind: "network",
          seconds: 600,
          meters: 4000,
          provider: "routing-fixture",
          access: { kind: "coordinate", coordinates: [0.001, 0.001] },
          waypoints: [],
          fieldContributors: { seconds: [seconds], meters: [meters] },
        },
      },
    ];
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fireEvent.click(screen.getByRole("button", { name: en.footer.attributions }));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Stop name");
    expect(dialog).toHaveTextContent("Coordinate access");
    expect(dialog).toHaveTextContent("Duration receipt");
    expect(dialog).toHaveTextContent("Distance receipt");
    expect(dialog).not.toHaveTextContent("Hidden rating");
  });
  it("exits search after its successful add changes the active route", async () => {
    let finish!: (value: boolean) => void;
    fixture.addStop.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    act(() =>
      useNavigationStore.setState({
        route: {
          geometry: [
            [0, 0],
            [0.002, 0],
          ],
        } as never,
      }),
    );
    await act(async () => finish(true));
    expect(useRouteSearchStore.getState().categoryKey).toBeNull();
  });
  it("cancels a pending request when the selected entrance changes", () => {
    fixture.addStop.mockReturnValue(new Promise(() => {}));
    const { rerender } = render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fixture.cancel.mockClear();
    fixture.results = [{ ...poi(), place: { ...poi().place, routingEntrance: [0.003, 0] } }];
    rerender(view());
    expect(fixture.cancel).toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(false);
  });
  it("frames stops across the date line in the same copy of the map", () => {
    const stop = (lng: number): AlongRoutePoi<CategoryPlace> => ({
      ...poi(),
      place: { ...poi().place, id: String(lng), coordinates: [lng, 10] },
    });
    fixture.results = [stop(179.995), stop(-179.995)];
    render(view());
    const [[west], [east]] = fixture.fitBounds.mock.calls[0]?.[0];
    expect(east - west).toBeCloseTo(0.01);
  });

  it("waits for the second date line search area before framing once", () => {
    fixture.isLoading = true;
    const { rerender } = render(view());
    expect(fixture.fitBounds).not.toHaveBeenCalled();
    fake.emit("movestart", { programmatic: true });
    fixture.isLoading = false;
    rerender(view());
    expect(fixture.fitBounds).toHaveBeenCalledTimes(1);
    fixture.results = [poi()];
    rerender(view());
    expect(fixture.fitBounds).toHaveBeenCalledTimes(1);
  });

  it("still frames the complete search after Center on partial results", () => {
    fixture.isLoading = true;
    const { rerender } = render(view());
    fireEvent.click(screen.getByRole("button", { name: "Center" }));
    expect(fixture.fitBounds).toHaveBeenCalledTimes(1);
    fake.emit("zoomstart", { programmatic: true, cameraRequest: true });

    fixture.results = [
      poi(),
      { ...poi(), place: { ...poi().place, id: "late", coordinates: [0.01, 0.01] } },
    ];
    fixture.isLoading = false;
    rerender(view());
    expect(fixture.fitBounds).toHaveBeenCalledTimes(2);
    expect(fixture.fitBounds.mock.calls[1]?.[0]?.[1]).toEqual([0.01, 0.01]);
  });

  it.each(["pan", "zoom button"])(
    "respects a %s while loading and still allows Center",
    (action) => {
      fixture.isLoading = true;
      const { rerender } = render(view());
      if (action === "pan") fake.emit("movestart", { originalEvent: new MouseEvent("mousemove") });
      else fake.emit("zoomstart", { programmatic: true });
      fixture.isLoading = false;
      rerender(view());
      expect(fixture.fitBounds).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Center" }));
      expect(fixture.fitBounds).toHaveBeenCalledTimes(1);
    },
  );

  it("does not leave a selected stop when the second date line area arrives", () => {
    fixture.isLoading = true;
    const { rerender } = render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fixture.isLoading = false;
    rerender(view());
    expect(fixture.fitBounds).not.toHaveBeenCalled();
  });

  it("labels approximation and coordinate fallback", () => {
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    expect(screen.getByText(/straight-line estimate/)).toBeTruthy();
    expect(screen.getByText(/entrance unknown/)).toBeTruthy();
  });
  it("updates the selected card and disables unreachable stops", () => {
    const { rerender } = render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fixture.results = [
      {
        ...poi(),
        detour: {
          id: "stop",
          kind: "network",
          seconds: 600,
          meters: 4000,
          provider: "routing-fixture",
          access: { kind: "entrance", coordinates: [0.002, 0] },
          waypoints: [],
        },
      },
    ];
    rerender(view());
    expect(screen.getByText("+10 min by road")).toBeTruthy();
    expect(screen.getByText("+4.0 km")).toBeTruthy();
    const previous = useSettingsStore.getState().units;
    try {
      act(() => useSettingsStore.setState({ units: "imperial" }));
      expect(screen.getByText("+2.49 mi")).toBeInTheDocument();
    } finally {
      act(() => useSettingsStore.setState({ units: previous }));
    }

    expect(screen.getByText("Routing to known entrance")).toBeTruthy();
    fixture.results = [
      {
        ...poi(),
        detour: {
          id: "stop",
          kind: "unreachable",
          access: { kind: "coordinate", coordinates: [0.001, 0.001] },
          waypoints: [],
        },
      },
    ];
    rerender(view());
    expect(screen.getByText("No route to this stop")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add" }).hasAttribute("disabled")).toBe(true);
  });
  it("cancels a pending selection when the card is dismissed", () => {
    fixture.addStop.mockReturnValue(new Promise(() => {}));
    render(view());
    fireEvent.click(screen.getByText("Select stop"));
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    fixture.cancel.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(fixture.cancel).toHaveBeenCalled();
  });
});

it("places selected navigation logo credits outside the 40px icon circle", () => {
  fixture.photo = {
    logoFile: "Brand.svg",
    url: "https://image.test/brand.svg",
    source: "wikimedia-commons",
    author: "Navigation artist",
    pageUrl: "https://commons.wikimedia.org/wiki/File:Brand.svg",
    licensing: licensingFromDeclaration(
      "CC BY 4.0",
      "https://creativecommons.org/licenses/by/4.0/",
    ),
  };
  useRouteSearchStore.getState().setBrand({
    qid: "Q1",
    name: "Brand",
    kind: ["brand"],
    logoFile: "Brand.svg",
    contributors: [{ sourceId: "catalogue", name: "Captured catalogue" }],
  });
  render(view());
  fireEvent.click(screen.getByRole("button", { name: "Select stop" }));
  const image = screen.getByRole("img", { name: "Brand" });
  expect(image.parentElement?.textContent).toBe("");
  expect(screen.getByText("Navigation artist", { exact: false })).toBeVisible();
  expect(screen.getByText("Captured catalogue")).toBeVisible();
});

it("keeps navigation brand-picker credits outside the row icon and selection action", () => {
  fixture.photo = {
    logoFile: "Brand.svg",
    url: "https://image.test/brand.svg",
    source: "wikimedia-commons",
    author: "Picker artist",
    pageUrl: "https://commons.wikimedia.org/wiki/File:Brand.svg",
    licensing: licensingFromDeclaration(
      "CC BY 4.0",
      "https://creativecommons.org/licenses/by/4.0/",
    ),
  };
  fixture.matches = [{ qid: "Q1", name: "Brand", kind: ["brand"], logoFile: "Brand.svg" }];
  useRouteSearchStore.getState().openPicker();
  const { container } = render(view());
  const image = screen.getByRole("img", { name: "Brand" });
  expect(image.closest(".MuiListItemIcon-root")?.textContent).toBe("");
  expect(image.closest('[role="button"]')?.querySelector("button, a")).toBeNull();
  expect(container.querySelector("button button")).toBeNull();
  expect(screen.getByText("Picker artist", { exact: false })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Photo credits" }));
  expect(useRouteSearchStore.getState().brand).toBeNull();
});

it("offers charging stations in the navigation picker", () => {
  useRouteSearchStore.getState().reset();
  useRouteSearchStore.getState().openPicker();
  render(view());
  fireEvent.click(screen.getByRole("button", { name: "Charging" }));
  expect(useRouteSearchStore.getState().categoryKey).toBe("ev_charging");
});

it("offers a cyclist water and bike shops instead of fuel in the navigation picker", () => {
  useNavigationStore.setState({ mode: "cycling" });
  try {
    useRouteSearchStore.getState().reset();
    useRouteSearchStore.getState().openPicker();
    render(view());
    expect(screen.queryByRole("button", { name: "Fuel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Bike shops" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Drinking water" }));
    expect(useRouteSearchStore.getState().categoryKey).toBe("drinking_water");
  } finally {
    useNavigationStore.setState({ mode: "driving" });
  }
});

it("ends the search with the navigation", () => {
  const { unmount } = render(view());
  expect(useRouteSearchStore.getState().categoryKey).toBe("preset:amenity/fuel");
  unmount();
  expect(useRouteSearchStore.getState().categoryKey).toBeNull();
});

it("lines the picker and stop card up with the maneuver banner and bottom bar insets", () => {
  useRouteSearchStore.getState().reset();
  useRouteSearchStore.getState().openPicker();
  const { unmount } = render(view());
  const picker = screen.getByText("Search along route").closest(".MuiPaper-root") as HTMLElement;
  expect(getComputedStyle(picker).top).toBe(resolvedStyle("top", NAV_CHROME_TOP));
  unmount();
  useRouteSearchStore.getState().setCategoryKey("preset:amenity/fuel");
  render(view());
  fireEvent.click(screen.getByRole("button", { name: "Select stop" }));
  const card = screen.getByText("River services").closest(".MuiPaper-root") as HTMLElement;
  expect(getComputedStyle(card).bottom).toBe(
    resolvedStyle("bottom", "calc(var(--omx-safe-bottom) + 16px)"),
  );
});
