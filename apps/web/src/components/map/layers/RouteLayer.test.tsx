import { useParkingStore } from "@openmapx/core";
import { act, fireEvent, render } from "@testing-library/react";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { describe, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { getMapClickOwner } from "@/integration-api/map/mapClickOwnership";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { nth } from "@/test";
import {
  alternativeClick,
  createChargeStop,
  createRouteLayerFixture,
} from "./RouteLayer.test-support";

const { fake, drawn } = createRouteLayerFixture();
const waypoints = [{ coords: [8, 50] }];
const activateRoute = vi.hoisted(() => vi.fn());
const openCharger = vi.hoisted(() => vi.fn());
const fitBounds = vi.hoisted(() => vi.fn());
vi.mock("@/lib/openChargerPlace", () => ({
  EV_CHARGING_SOURCE_ID: "ev-charging",
  openChargerPlace: openCharger,
}));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({
    mapRef: { current: fake.map },
    mapReady: true,
    styleVersion: 0,
    fitBounds,
  }),
}));
vi.mock("@/integration-api/map/useDrawnDirectionsRoutes", () => ({
  useDrawnDirectionsRoutes: () => drawn,
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values?.difference ?? values?.duration ?? key,
}));
vi.mock("maplibre-gl", async () => ({
  Marker: (await import("./RouteLayer.test-support")).routeMarker(),
}));
vi.mock("@/integration-api/overlay/useMapAttributions", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useMapAttributions: vi.fn(),
}));
vi.mock("@/lib/routeAttributions", () => ({
  routeAttributions: (
    _registry: unknown,
    _provider: unknown,
    route: { contributors?: unknown[] } | null,
  ) => route?.contributors ?? [],
}));
vi.mock("@openmapx/integration-framework/react", () => {
  const registry = {};
  return { useIntegrationRegistry: () => registry };
});
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useDataSources: () => ({ data: { sources: [] } }),
  useDirectionsStore: (selector?: (s: unknown) => unknown) => {
    const storeState = {
      waypoints,
      setActiveRouteIndex: activateRoute,
    };
    return selector ? selector(storeState) : storeState;
  },
}));

import { RouteLayer } from "./RouteLayer";

describe("RouteLayer across a style change", () => {
  it("suppresses route badge pointer selection while picking but preserves keyboard selection", async () => {
    activateRoute.mockClear();
    const view = render(<RouteLayer />);
    await act(async () => {});
    const button = fake.map.getCanvasContainer().querySelector<HTMLButtonElement>("button");
    expect(button).not.toBeNull();
    useParkingStore.getState().setPicking(true);
    fireEvent.click(button as HTMLButtonElement);
    expect(activateRoute).not.toHaveBeenCalled();
    fireEvent.keyDown(button as HTMLButtonElement, { key: "Enter" });
    expect(activateRoute).toHaveBeenCalledTimes(1);
    view.unmount();
    useParkingStore.getState().reset();
  });
  it("claims clicks on either route badge from the map", async () => {
    activateRoute.mockClear();
    const view = render(<RouteLayer />);
    await act(async () => {});
    const canvasContainer = fake.map.getCanvasContainer();
    const mapClickOwners: unknown[] = [];
    const mapClick = (event: Event) => mapClickOwners.push(getMapClickOwner(event));
    canvasContainer.addEventListener("click", mapClick);
    const pills = [...canvasContainer.querySelectorAll<HTMLElement>(".omx-route-map-pill")];
    expect(new Set(pills.map((pill) => pill.tagName))).toEqual(new Set(["SPAN", "BUTTON"]));
    for (const pill of pills) fireEvent.click(pill);
    expect(activateRoute).toHaveBeenCalledTimes(1);
    expect(mapClickOwners).toEqual(["marker", "marker"]);
    canvasContainer.removeEventListener("click", mapClick);
    view.unmount();
  });
});

it("publishes each alternate route's captured suppliers into its geometry", () => {
  const view = render(<RouteLayer />);
  const data = fake.state.sources.get("route-source")?.data as {
    features: { properties: { routeIndex: number; _mapAttributions: string } }[];
  };
  expect(
    data.features
      .map(({ properties }) => ({
        route: properties.routeIndex,
        credits: JSON.parse(properties._mapAttributions),
      }))
      .sort((a, b) => a.route - b.route),
  ).toEqual([
    { route: 0, credits: [{ sourceId: "a", name: "A", attributionText: "A notice" }] },
    { route: 1, credits: [{ sourceId: "b", name: "B", attributionText: "B notice" }] },
  ]);
  view.unmount();
});

it("connects a place to a route that ends away from it, credits that and frames both", () => {
  // The only waypoint is where the active route starts, 2.2 km from its end.
  const gaps = () =>
    (fake.state.sources.get("route-gaps-source")?.data as GeoJSON.FeatureCollection).features;
  fitBounds.mockClear();
  const view = render(<RouteLayer />);
  expect(gaps()).toEqual([
    expect.objectContaining({
      geometry: {
        type: "LineString",
        coordinates: [
          [8, 50.02],
          [8, 50],
        ],
      },
    }),
  ]);
  expect(JSON.parse(nth(gaps(), 0).properties?._mapAttributions)).toEqual([
    { sourceId: "a", name: "A", attributionText: "A notice" },
  ]);
  view.unmount();

  const route = nth(drawn.routes, 0);
  const { geometry } = route;
  const { mode } = drawn;
  try {
    route.geometry = [
      [8, 49.9],
      [8, 49.98],
    ];
    const short = render(<RouteLayer />);
    expect(gaps()).toHaveLength(2);
    expect(fitBounds).toHaveBeenLastCalledWith(
      [
        [8, 49.9],
        [8, 50],
      ],
      80,
      { markerClearance: { top: 38, bottom: 18 } },
    );
    short.unmount();
    drawn.mode = "ride";
    const ride = render(<RouteLayer />);
    expect(gaps()).toEqual([]);
    ride.unmount();
  } finally {
    route.geometry = geometry;
    drawn.mode = mode;
  }
});

it("keeps the road, charge stop and last gap together across the date line", () => {
  const route = nth(drawn.routes, 0);
  const original = route.geometry;
  const stop = createChargeStop();
  stop.station.coordinates = [-179.25, 50];
  const oldStops = drawn.evStops;
  const oldEv = drawn.isEvMode;
  const first = nth(waypoints, 0);
  const line: typeof route.geometry = [
    [179, 50],
    [-179, 50],
  ];
  try {
    waypoints.splice(0, 1, { coords: [179, 50] }, { coords: [-178.5, 50] });
    route.geometry = line;
    drawn.isEvMode = true;
    drawn.evStops = [stop];
    render(<RouteLayer />);
    const features = (id: string) =>
      (fake.state.sources.get(id)?.data as GeoJSON.FeatureCollection<GeoJSON.LineString>).features;
    const active = features("route-source").find((f) => f.properties?.type === "active");
    expect(active?.geometry.coordinates).toEqual([
      [179, 50],
      [181, 50],
    ]);
    expect(nth(features("route-gaps-source"), 0).geometry.coordinates).toEqual([
      [181, 50],
      [181.5, 50],
    ]);
    expect(fitBounds).toHaveBeenLastCalledWith(
      [
        [179, 50],
        [181.5, 50],
      ],
      80,
      { markerClearance: { top: 38, bottom: 18 } },
    );
    expect(line).toEqual([
      [179, 50],
      [-179, 50],
    ]);
  } finally {
    waypoints.splice(0, 2, first);
    route.geometry = original;
    drawn.isEvMode = oldEv;
    drawn.evStops = oldStops;
  }
});

it("credits a rendered alternate independently of the active route and retains owner isolation", () => {
  vi.useFakeTimers();
  useMapAttributionStore.setState({
    byLayer: { base: [{ fullHtml: "Base map credit", visibleHtml: "Base map credit", logos: [] }] },
  });
  const first = render(<RouteLayer />);
  const second = render(<RouteLayer />);
  const data = fake.state.sources.get("route-source")?.data as {
    features: { properties: { routeIndex: number } }[];
  };
  fake.setRenderedFeatures(
    "route-alt-line",
    data.features.filter(
      (feature) => feature.properties.routeIndex === 1,
    ) as unknown as MapGeoJSONFeature[],
  );
  const flush = () =>
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
  const html = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" ");
  flush();
  expect(html()).toContain("B notice");
  expect(html()).not.toContain("A notice");
  first.unmount();
  second.rerender(<RouteLayer />);
  flush();
  expect(html()).toContain("B notice");
  fake.setRenderedFeatures("route-alt-line", []);
  flush();
  expect(html()).toBe("Base map credit");
  second.unmount();
  vi.useRealTimers();
});

it("credits only charge-pin geometry and status, retaining separate preview fields", async () => {
  const position = { sourceId: "position", name: "Pin position" };
  const status = { sourceId: "status", name: "Pin status" };
  const hidden = { sourceId: "model", name: "Hidden model" };
  const oldStops = drawn.evStops;
  const oldEv = drawn.isEvMode;
  const stop = createChargeStop();
  let view: ReturnType<typeof render> | undefined;
  try {
    drawn.isEvMode = true;
    drawn.evStops = [stop];
    view = render(<RouteLayer />);
    await act(async () => {});
    const data = fake.state.sources.get("ev-stops-source")?.data as GeoJSON.FeatureCollection;
    const receipt = JSON.parse(nth(data.features, 0).properties?._mapAttributions ?? "[]");
    expect(receipt).toEqual([position, status]);
    fake.setRenderedFeatures("ev-stops-layer", data.features as MapGeoJSONFeature[]);
    openCharger.mockClear();
    // The hit feature carries the old receipt even if current planner props changed.
    drawn.evStops = [
      { ...stop, station: { ...stop.station, name: "New name", contributors: [hidden] } },
    ];
    fake.emit("click", { point: { x: 100, y: 100 } });
    expect(openCharger).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "charger",
        name: "Charger",
        contributors: [position],
        fieldContributors: { id: [position], name: [position], coordinates: [position] },
      }),
      expect.objectContaining({}),
    );
  } finally {
    view?.unmount();
    drawn.evStops = oldStops;
    drawn.isEvMode = oldEv;
  }
});

it("credits only queried chunks of a composed route, independently of total-duration pills", () => {
  vi.useFakeTimers();
  const original = drawn.routes;
  const a = { sourceId: "same", name: "Supplier", attributionText: "A section" };
  const b = { sourceId: "same", name: "Supplier", attributionText: "B section" };
  // No finite duration: no pill is painted, leaving geometry as the only owner.
  drawn.routes = [
    {
      ...nth(original, 0),
      duration: Number.NaN,
      geometry: [
        [8, 50],
        [9, 50],
        [10, 50],
      ],
      contributors: [a, b],
    },
  ];
  Object.assign(nth(drawn.routes, 0), {
    geometryContributors: [
      { startIndex: 0, endIndex: 1, contributors: [a] },
      { startIndex: 1, endIndex: 2, contributors: [b] },
    ],
  });
  const view = render(<RouteLayer />);
  const data = fake.state.sources.get("route-source")?.data as { features: MapGeoJSONFeature[] };
  expect(data.features).toHaveLength(2);
  for (const [indices, expected, absent] of [
    [[0], ["A section"], ["B section"]],
    [[1], ["B section"], ["A section"]],
    [[0, 1], ["A section", "B section"], []],
    [[], [], ["A section", "B section"]],
  ] as const) {
    fake.setRenderedFeatures(
      "route-active-line",
      indices.map((i) => nth(data.features, i)),
    );
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    const html = Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" ");
    for (const notice of expected) expect(html).toContain(notice);
    for (const notice of absent) expect(html).not.toContain(notice);
  }
  view.unmount();
  drawn.routes = original;
  vi.useRealTimers();
});

describe("alternative route taps", () => {
  const tapAlternative = () => fake.emit("click", alternativeClick());

  it("selects an alternative through an area fill and yields to a pin above it", async () => {
    activateRoute.mockClear();
    const view = render(<RouteLayer />);
    try {
      await act(async () => {});
      tapAlternative();
      expect(activateRoute).toHaveBeenCalledTimes(1);
      expect(activateRoute).toHaveBeenCalledWith(1);
      activateRoute.mockClear();
      fake.map.addSource("areas", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
      fake.map.addLayer({ id: "parking-context-fill", type: "fill", source: "areas" });
      INTERACTIVE_LAYER_IDS.add("parking-context-fill");
      fake.setRenderedFeatures("parking-context-fill", [
        { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [8.01, 50] } },
      ] as unknown as MapGeoJSONFeature[]);
      tapAlternative();
      expect(activateRoute).toHaveBeenCalledTimes(1);
      expect(activateRoute).toHaveBeenCalledWith(1);
      activateRoute.mockClear();
      fake.map.addSource("pins", {
        type: "geojson",
        data: { type: "FeatureCollection", features: [] },
      });
      fake.map.addLayer({ id: "route-search-layer", type: "symbol", source: "pins" });
      INTERACTIVE_LAYER_IDS.add("route-search-layer");
      fake.setRenderedFeatures("route-search-layer", [
        {
          type: "Feature",
          properties: { id: "aral" },
          geometry: { type: "Point", coordinates: [8.01, 50] },
        },
      ] as unknown as MapGeoJSONFeature[]);
      tapAlternative();
      expect(activateRoute).not.toHaveBeenCalled();
    } finally {
      for (const [id, source] of [
        ["parking-context-fill", "areas"],
        ["route-search-layer", "pins"],
      ] as const) {
        INTERACTIVE_LAYER_IDS.delete(id);
        fake.setRenderedFeatures(id, []);
        if (fake.map.getLayer(id)) fake.map.removeLayer(id);
        if (fake.map.getSource(source)) fake.map.removeSource(source);
      }
      view.unmount();
    }
  });

  it("skips alternative-route hover queries during pointer drags and coalesces burst mousemoves per frame", async () => {
    const view = render(<RouteLayer />);
    const activeRafs = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    globalThis.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
      const id = nextId++;
      activeRafs.set(id, cb);
      return id;
    });
    globalThis.cancelAnimationFrame = vi.fn((id: number) => {
      activeRafs.delete(id);
    });
    const flushFrame = () => {
      const batch = [...activeRafs.values()];
      activeRafs.clear();
      act(() => {
        for (const cb of batch) cb(16);
      });
    };
    const qrfSpy = vi.spyOn(fake.map, "queryRenderedFeatures");
    try {
      await act(async () => {});
      fake.setRenderedFeatures("route-alt-line", [
        {
          type: "Feature",
          properties: { routeIndex: 1 },
          geometry: { type: "LineString", coordinates: [] },
        },
      ] as unknown as MapGeoJSONFeature[]);
      qrfSpy.mockClear();

      // Leading edge sets cursor immediately on a single mousemove.
      act(() => fake.emit("mousemove", { point: { x: 10, y: 10 }, originalEvent: { buttons: 0 } }));
      expect(fake.map.getCanvasContainer().style.cursor).toBe("pointer");
      expect(qrfSpy).toHaveBeenCalledTimes(1);

      // Burst of 5 moves within one frame coalesces to 1 trailing rAF query with the last point.
      qrfSpy.mockClear();
      for (let i = 1; i <= 5; i++) {
        act(() =>
          fake.emit("mousemove", { point: { x: i * 10, y: 20 }, originalEvent: { buttons: 0 } }),
        );
      }
      expect(qrfSpy).not.toHaveBeenCalled();
      flushFrame();
      expect(qrfSpy).toHaveBeenCalledTimes(1);
      expect(qrfSpy).toHaveBeenLastCalledWith({ x: 50, y: 20 }, { layers: ["route-alt-line"] });

      // Dragging (buttons !== 0) skips queryRenderedFeatures and resets owned cursor.
      qrfSpy.mockClear();
      for (let i = 0; i < 10; i++) {
        act(() => fake.emit("mousemove", { point: { x: i, y: i }, originalEvent: { buttons: 1 } }));
      }
      flushFrame();
      expect(qrfSpy).not.toHaveBeenCalled();
      expect(fake.map.getCanvasContainer().style.cursor).toBe("");

      // Leaving the map cancels the pending trailing query.
      act(() => fake.emit("mousemove", { point: { x: 3, y: 3 }, originalEvent: { buttons: 0 } }));
      qrfSpy.mockClear();
      act(() => fake.emit("mousemove", { point: { x: 4, y: 4 }, originalEvent: { buttons: 0 } }));
      act(() => fake.emit("mouseout"));
      flushFrame();
      expect(qrfSpy).not.toHaveBeenCalled();
      expect(fake.map.getCanvasContainer().style.cursor).toBe("");

      // Leaving the route just before the camera moves still ends the hover.
      act(() => fake.emit("mousemove", { point: { x: 5, y: 5 }, originalEvent: { buttons: 0 } }));
      expect(fake.map.getCanvasContainer().style.cursor).toBe("pointer");
      fake.setRenderedFeatures("route-alt-line", []);
      act(() => fake.emit("mousemove", { point: { x: 6, y: 6 }, originalEvent: { buttons: 0 } }));
      act(() => fake.emit("movestart"));
      flushFrame();
      expect(fake.map.getCanvasContainer().style.cursor).toBe("");
    } finally {
      globalThis.requestAnimationFrame = origRaf;
      globalThis.cancelAnimationFrame = origCaf;
      qrfSpy.mockRestore();
      fake.setRenderedFeatures("route-alt-line", []);
      view.unmount();
    }
  });
});
