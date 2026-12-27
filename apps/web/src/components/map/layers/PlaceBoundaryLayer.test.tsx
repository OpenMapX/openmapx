import type { AreaGeometry } from "@openmapx/core";
import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createFakeMap, nth } from "@/test";

let fake = createFakeMap({
  styleLoaded: true,
  baseLayers: [{ id: "place-labels", type: "symbol" }],
});

const receipt = { sourceId: "acquired-boundary", name: "Acquired boundary supplier" };
let hasBoundary = true;
const fitBounds = vi.fn();
const flyTo = vi.fn();
/** The state of a details request without an answer, or undefined once it has one. */
let unanswered: { isPaused?: boolean; isError?: boolean; failureReason?: Error } | undefined;
let boundingBox: number[] | undefined = [6.6, 51.1, 6.8, 51.3];
const selectedPlace = {
  id: "area:1",
  name: "Neuss",
  category: "region",
  rawCategory: undefined as string | undefined,
  coordinates: [6.6879, 51.198] as [number, number],
  primaryScheme: "osm",
  address: "Neuss",
  boundingBox: undefined as number[] | undefined,
};

let boundary: AreaGeometry;
const squareBoundary = {
  type: "Polygon" as const,
  coordinates: [
    [
      [6.6, 51.1],
      [6.8, 51.1],
      [6.8, 51.3],
      [6.6, 51.3],
      [6.6, 51.1],
    ],
  ],
};

vi.mock("next-intl", async () => (await import("@/test/intl")).mockNextIntl());
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fake.map },
    mapReady: true,
    styleVersion: 0,
    fitBounds,
    flyTo,
  }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  usePlaceStore: (selector: (s: { selectedPlace: typeof selectedPlace }) => unknown) =>
    selector({ selectedPlace }),
  usePlaceDetails: () =>
    unanswered ?? {
      data: {
        boundary: hasBoundary ? boundary : undefined,
        boundingBox,
        fieldContributors: {
          boundary: [receipt],
          name: [{ sourceId: "other", name: "Name supplier" }],
        },
      },
    },
}));

import type { MapGeoJSONFeature } from "maplibre-gl";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { PlaceBoundaryLayer } from "./PlaceBoundaryLayer";

beforeEach(() => {
  fake = createFakeMap({ styleLoaded: true, baseLayers: [{ id: "place-labels", type: "symbol" }] });
  hasBoundary = true;
  boundary = squareBoundary;
  boundingBox = [6.6, 51.1, 6.8, 51.3];
  selectedPlace.boundingBox = undefined;
  selectedPlace.rawCategory = undefined;
  unanswered = undefined;
  fitBounds.mockReset();
  flyTo.mockReset();
  useMapAttributionStore.setState({ byLayer: {} });
});
afterEach(() => vi.useRealTimers());

it("fits the boundary's own extent when the place carries no bounding box", () => {
  boundingBox = undefined;
  render(<PlaceBoundaryLayer />).unmount();
  expect(fitBounds).toHaveBeenCalledExactlyOnceWith(
    [
      [6.6, 51.1],
      [6.8, 51.3],
    ],
    60,
  );
});

it("draws every island but fits only the main group after a country search", () => {
  selectedPlace.rawCategory = "place/country";
  boundingBox = [-68, 12, 6.8, 51.3];
  selectedPlace.boundingBox = boundingBox;
  boundary = {
    type: "MultiPolygon",
    coordinates: [
      squareBoundary.coordinates,
      [
        [
          [-68, 12],
          [-67.9, 12],
          [-68, 12.1],
          [-68, 12],
        ],
      ],
    ],
  };
  const view = render(<PlaceBoundaryLayer />);
  const data = fake.state.sources.get("place-boundary-source")?.data as GeoJSON.FeatureCollection;
  expect(nth(data.features, 0).geometry).toEqual(boundary);
  expect(fitBounds).toHaveBeenCalledExactlyOnceWith(
    [
      [6.6, 51.1],
      [6.8, 51.3],
    ],
    60,
  );
  view.unmount();
});

it("leaves the camera alone when the search has shown the place", () => {
  selectedPlace.boundingBox = [6.6, 51.1, 6.8, 51.3];
  render(<PlaceBoundaryLayer />).unmount();
  hasBoundary = false;
  render(<PlaceBoundaryLayer />).unmount();
  expect(fitBounds).not.toHaveBeenCalled();
  expect(flyTo).not.toHaveBeenCalled();
});

it("fits an area again after another place was shown", () => {
  const view = render(<PlaceBoundaryLayer />);
  selectedPlace.id = "area:2";
  selectedPlace.boundingBox = [6.6, 51.1, 6.8, 51.3];
  view.rerender(<PlaceBoundaryLayer />);
  selectedPlace.id = "area:1";
  selectedPlace.boundingBox = undefined;
  view.rerender(<PlaceBoundaryLayer />);
  expect(fitBounds).toHaveBeenCalledTimes(2);
});

it.each([
  ["the device is offline", { isPaused: true }],
  ["the server cannot be reached", { failureReason: new TypeError("Failed to fetch") }],
  ["the request failed", { isError: true }],
])("moves to the area without its boundary when %s, once", (_, state) => {
  unanswered = state;
  const view = render(<PlaceBoundaryLayer />);
  expect(flyTo).toHaveBeenCalledExactlyOnceWith([6.6879, 51.198], 11);
  unanswered = undefined;
  view.rerender(<PlaceBoundaryLayer />);
  expect(fitBounds).not.toHaveBeenCalled();
  view.unmount();
});

it("waits for the boundary while the server can still answer", () => {
  unanswered = { failureReason: new Error("Too many requests") };
  render(<PlaceBoundaryLayer />).unmount();
  expect(flyTo).not.toHaveBeenCalled();
});

it("leaves the camera alone for a boundary without a single position", () => {
  boundingBox = undefined;
  boundary = { type: "Polygon", coordinates: [[]] };
  render(<PlaceBoundaryLayer />).unmount();
  expect(fitBounds).not.toHaveBeenCalled();
});
it("owns captured boundary receipts only while fill or outline is actually rendered", () => {
  vi.useFakeTimers();
  const view = render(<PlaceBoundaryLayer />);
  const data = fake.state.sources.get("place-boundary-source")?.data as GeoJSON.FeatureCollection;
  expect(JSON.parse(nth(data.features, 0).properties?._mapAttributions)).toEqual([receipt]);
  const html = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((e) => e.fullHtml)
      .join(" ");
  const flush = () =>
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
  fake.setRenderedFeatures("place-boundary-line", data.features as MapGeoJSONFeature[]);
  flush();
  expect(html()).toContain("Acquired boundary supplier");
  expect(html()).not.toContain("Name supplier");
  fake.setRenderedFeatures("place-boundary-line", []);
  fake.setRenderedFeatures("place-boundary-fill", data.features as MapGeoJSONFeature[]);
  flush();
  expect(html()).toContain("Acquired boundary supplier");
  fake.setRenderedFeatures("place-boundary-fill", []);
  flush();
  expect(html()).toBe("");
  hasBoundary = false;
  view.rerender(<PlaceBoundaryLayer />);
  expect(
    (fake.state.sources.get("place-boundary-source")?.data as GeoJSON.FeatureCollection).features,
  ).toEqual([]);
  view.unmount();
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
  expect(fake.state.handlers.get("render")?.size ?? 0).toBe(0);
});
