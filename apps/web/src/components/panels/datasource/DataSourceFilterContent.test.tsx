// @vitest-environment jsdom

import {
  type DataSourceMapContext,
  type DataSourcePartialReason,
  type DataSourceResult,
  type I18nToken,
  useDataSourceStore,
} from "@openmapx/core";
import en from "@openmapx/i18n/locales/en.json";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
  results: [] as DataSourceResult[],
  context: null as DataSourceMapContext | null,
  partial: null as DataSourcePartialReason | null,
  isFetching: false,
  refetch: vi.fn(),
  zoomIn: vi.fn(),
  rowRenders: 0,
}));

vi.mock("@/components/ui/ResultListItem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/ResultListItem")>();
  return {
    ...actual,
    ResultListItem: (props: Parameters<typeof actual.ResultListItem>[0]) => {
      fixture.rowRenders++;
      return actual.ResultListItem(props);
    },
  };
});

vi.mock("@openmapx/core", async (original) => ({
  ...(await original<typeof import("@openmapx/core")>()),
  useDataSources: () => ({
    data: {
      sources: [
        {
          id: "fuel",
          name: "Fuel",
          categoryChipLabel: "Fuel",
          minZoom: 10,
          markerStyle: { color: "#000", iconPath: "" },
          showResultsList: true,
          placeCategory: "Fuel station",
          placeCategoryRaw: "fuel",
          filters: [],
        },
      ],
    },
  }),
  useDataSourceMapContext: () => ({ data: fixture.context }),
  useDataSourceSearch: () => ({
    data: fixture.results,
    isLoading: false,
    isFetching: fixture.isFetching,
    isError: false,
    partial: fixture.partial,
    refetch: fixture.refetch,
    attributions: [],
    freshness: undefined,
  }),
}));
vi.mock("@/integration-api/map/MapContext", () => ({ useMap: () => ({ zoomIn: fixture.zoomIn }) }));
vi.mock("@/components/panels/place/useDataSourceI18nResolver", () => ({
  useDataSourceI18nResolver: () => (token?: I18nToken) => token?.$t ?? "",
}));

import { DataSourceFilterContent } from "./DataSourceFilterContent";

function view() {
  return (
    <NextIntlClientProvider locale="en" messages={en}>
      <DataSourceFilterContent />
    </NextIntlClientProvider>
  );
}

function station(id: string, name: string): DataSourceResult {
  return { id, name, coordinates: [13.4, 52.5], source: "fuel" } as DataSourceResult;
}

beforeEach(() => {
  fixture.results = [];
  fixture.partial = null;
  fixture.isFetching = false;
  fixture.rowRenders = 0;
  fixture.refetch.mockReset();
  fixture.zoomIn.mockReset();
  const store = useDataSourceStore.getState();
  store.setActiveSource("fuel");
  store.setSearchBbox({ south: 52.4, west: 13.3, north: 52.6, east: 13.5 });
  store.setViewport({ south: 52.4, west: 13.3, north: 52.6, east: 13.5 }, 14);
  store.setHoveredItemId(null);
});

describe("data-source answers that lack results", () => {
  it("says a source did not answer instead of reporting none in view, and asks again", () => {
    fixture.partial = "unavailable";
    const { rerender } = render(view());

    expect(screen.getByRole("status").textContent).toContain("Not every source answered");
    expect(screen.queryByText("0 in view")).toBeNull();
    expect(screen.queryByRole("button", { name: "Zoom in" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(fixture.refetch).toHaveBeenCalledTimes(1);
    expect(fixture.zoomIn).not.toHaveBeenCalled();
    fixture.partial = null;
    rerender(view());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("0 in view")).toBeTruthy();
  });

  it("keeps the results that did arrive beside the notice", () => {
    fixture.partial = "unavailable";
    fixture.results = [station("a", "Aral Alexanderplatz")];
    const { rerender } = render(view());

    expect(screen.getByText("Aral Alexanderplatz")).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("Not every source answered");
    fixture.isFetching = true;
    rerender(view());
    expect(screen.getByText("Aral Alexanderplatz")).toBeTruthy();
    expect(screen.getByRole("status").querySelector('[role="progressbar"]')).not.toBeNull();
  });

  it("shows loading, not the notice, while an empty view is asked again", () => {
    fixture.partial = "unavailable";
    fixture.isFetching = true;
    render(view());

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByText("Loading...")).toBeTruthy();
  });

  it("still offers to zoom in when a source fetched only part of the view", () => {
    fixture.partial = "area";
    render(view());

    expect(screen.getByRole("status").textContent).toContain("Zoom in to load more");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Zoom in" }));
    expect(fixture.zoomIn).toHaveBeenCalledTimes(1);
  });

  it("reports a complete empty answer as none in view, with no notice", () => {
    render(view());

    expect(screen.getByText("0 in view")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

it("names the sorting and the operator filter and the lists they open", () => {
  fixture.results = ["Aral", "Shell"].map((operator) => ({
    ...station(operator, `${operator} Mitte`),
    operator,
  }));
  render(view());
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Operator" }));
  expect(screen.getByRole("listbox", { name: "Operator" })).toBeInTheDocument();
  fireEvent.mouseDown(screen.getByRole("combobox", { name: "Sort shown results" }));
  expect(screen.getByRole("listbox", { name: "Sort shown results" })).toBeInTheDocument();
});

it("names the operator below a title that does not", () => {
  fixture.results = [
    { ...station("car", "VW up!"), operator: "Getaround" },
    { ...station("scooter", ""), fallbackName: { $t: "E-Scooter von Lime" }, operator: "Lime" },
  ];
  render(view());

  expect(screen.getByText("VW up!")).toBeTruthy();
  expect(screen.getByText("Getaround")).toBeTruthy();
  expect(screen.getByText("E-Scooter von Lime")).toBeTruthy();
  expect(screen.queryByText("Lime")).toBeNull();
});

it("explains broad parking rules beside the results and never assumes a missing permission", () => {
  fixture.results = [
    { ...station("one", "Central Station"), mapContext: { systemIds: ["sample"] } },
  ];
  fixture.context = {
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "MultiPolygon",
            coordinates: [
              [
                [
                  [13.3, 52.4],
                  [13.5, 52.4],
                  [13.5, 52.6],
                  [13.3, 52.6],
                  [13.3, 52.4],
                ],
              ],
            ],
          },
          properties: {
            zoneClass: "parking_hub",
            contextKind: "restriction_zone",
            contextId: "one",
            zoneName: "20251127AA_BusinessArea_GADM4",
            providerName: "euregiobike",
            formFactors: ["bicycle"],
            stationParking: true,
            rideEndAllowed: true,
            rideStartAllowed: null,
            rideThroughAllowed: false,
          },
        },
      ],
    },
  };
  const { rerender } = render(view());
  expect(screen.getByText("Central Station")).toBeVisible();
  expect(screen.getByText("Rental areas")).toBeVisible();
  expect(screen.queryByText(/BusinessArea/)).toBeNull();
  const button = screen.getByRole("button", {
    name: /Station-only parking.*euregiobike.*Entire map view/,
  });
  fireEvent.click(button);
  expect(button).toHaveAttribute("aria-expanded", "true");
  expect(screen.getByText("At stations only")).toBeVisible();
  expect(screen.getByText("Not specified")).toBeVisible();
  expect(screen.getByText("No")).toBeVisible();
  expect(screen.queryByText("Yes")).toBeNull();
  expect(screen.getByText(/Bicycles/)).toBeVisible();
  fixture.context = null;
  rerender(view());
  expect(screen.queryByText("At stations only")).toBeNull();
});

it("limits station areas to results that can open and keeps the selected restriction visible", () => {
  fixture.results = [{ ...station("s:one", "Central"), mapContext: { systemIds: ["fleet"] } }];
  const zone = (id: string, properties: Record<string, unknown>) => ({
    type: "Feature" as const,
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [13.35, 52.45],
          [13.45, 52.45],
          [13.4, 52.5],
          [13.35, 52.45],
        ],
      ],
    },
    properties: { contextId: id, ...properties },
  });
  fixture.context = {
    geojson: {
      type: "FeatureCollection",
      features: [
        zone("one", {
          contextKind: "station_area",
          zoneClass: "station_area",
          stationId: "s:one",
          stationName: "Central",
        }),
        zone("absent", {
          contextKind: "station_area",
          zoneClass: "station_area",
          stationId: "s:absent",
          stationName: "Filtered out",
        }),
        zone("a", { zoneClass: "slow_zone", zoneName: "Market", maximumSpeedKph: 15 }),
        zone("b", { zoneClass: "slow_zone", zoneName: "Riverside", maximumSpeedKph: 10 }),
      ],
    },
  };
  render(view());
  expect(screen.getByText("Market")).toBeVisible();
  expect(screen.queryByText("Riverside")).toBeNull();
  act(() => useDataSourceStore.getState().inspectArea("b", true));
  expect(screen.getByText("Maximum 10 km/h")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Show all 3 areas" }));
  expect(screen.queryByText("Filtered out")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /Station area.*Central/ }));
  expect(useDataSourceStore.getState().selectedItem?.itemId).toBe("s:one");
  fixture.context = null;
});

it("re-renders only the previously and newly hovered rows when hovering across results", () => {
  fixture.results = Array.from({ length: 12 }, (_, i) => station(`ds-${i}`, `Station ${i}`));
  render(view());
  expect(fixture.rowRenders).toBe(12);

  fixture.rowRenders = 0;
  act(() => useDataSourceStore.getState().setHoveredItemId("ds-0"));
  expect(fixture.rowRenders).toBe(1);

  fixture.rowRenders = 0;
  act(() => useDataSourceStore.getState().setHoveredItemId("ds-1"));
  expect(fixture.rowRenders).toBe(2);

  fixture.rowRenders = 0;
  act(() => useDataSourceStore.getState().setHoveredItemId(null));
  expect(fixture.rowRenders).toBe(1);
});
