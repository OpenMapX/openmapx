import { useSettingsStore } from "@openmapx/core";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import { act, render, screen, waitFor } from "@testing-library/react";
import type { MapGeoJSONFeature, MapOptions } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { createFakeMap, nth } from "@/test";
import { SharedMapView } from "./SharedMapView";

let fake = createFakeMap();
const env = { styleProvider: "openmapx" };
const remove = vi.fn();
const constructed = vi.fn<(options: MapOptions) => void>();
/** Every pin on the map, as its colour and where it was put. */
let pins: { color?: string; at: [number, number][] }[] = [];
vi.mock("next-intl", () => ({ useLocale: () => "en" }));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({ useEnv: () => env }));
vi.mock("@mui/material/styles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mui/material/styles")>()),
  useColorScheme: () => ({ mode: "light" }),
}));
vi.mock("@/lib/map", () => ({
  baseMapVectorCredits: () => [],
  loadOpenMapXStyle: async () => ({}),
  loadMaptilerStyle: async () => ({}),
}));
vi.mock("@/lib/maplibreRuntime", () => ({
  loadMapLibreRuntime: async () => ({
    Map: function SharedMapConstructor(options: MapOptions) {
      constructed(options);
      return Object.assign(fake.map, { remove });
    },
    Marker: class {
      private readonly pin: (typeof pins)[number];
      constructor({ color }: { color?: string }) {
        this.pin = { color, at: [] };
      }
      setLngLat(at: [number, number]) {
        this.pin.at.push(at);
        return this;
      }
      addTo() {
        pins.push(this.pin);
        return this;
      }
    },
  }),
}));
vi.mock("@/components/map/MapCredits", () => ({
  MapCredits: ({ attributions }: { attributions: Attribution[] }) => (
    <div data-testid="credits">{attributions.map((a) => a.name).join("|")}</div>
  ),
}));
beforeEach(() => {
  fake = createFakeMap();
  pins = [];
  remove.mockClear();
  constructed.mockClear();
});
afterEach(() => vi.useRealTimers());

it("retains coordinate receipts in the point generation and publishes locally only for rendered points", async () => {
  vi.useFakeTimers();
  useMapAttributionStore.setState({ byLayer: {} });
  const coordinate = { sourceId: "coordinate", name: "Original coordinate supplier" };
  const name = { sourceId: "name", name: "Name-only supplier" };
  const view = render(
    <SharedMapView
      points={[
        { lat: 50, lng: 8, fieldContributors: { name: [name], lat: [coordinate], lng: [] } },
      ]}
    />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  const data = fake.state.sources.get("shared-points-source")?.data as GeoJSON.FeatureCollection;
  expect(JSON.parse(nth(data.features, 0).properties?._mapAttributions)).toEqual([coordinate]);
  expect(screen.getByTestId("credits")).toHaveTextContent("");
  fake.setRenderedFeatures("shared-points-layer", data.features as MapGeoJSONFeature[]);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(screen.getByTestId("credits")).toHaveTextContent("Original coordinate supplier");
  expect(screen.getByTestId("credits")).not.toHaveTextContent("Name-only supplier");
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
  fake.setRenderedFeatures("shared-points-layer", []);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(screen.getByTestId("credits")).toHaveTextContent("");
  view.unmount();
  expect(remove).toHaveBeenCalledTimes(1);
  expect(fake.state.handlers.get("render")?.size ?? 0).toBe(0);
});

it("projects captured geometry spans and credits line-only viewport content locally", async () => {
  vi.useFakeTimers();
  const a = { sourceId: "a", name: "First segment supplier" };
  const b = { sourceId: "b", name: "Second segment supplier" };
  const text = { sourceId: "text", name: "Duration-only supplier" };
  const route = {
    geometry: [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
    ] as [number, number][],
    contributors: [text],
    fieldContributors: { duration: [text], geometry: [text] },
    geometryContributors: [
      { startIndex: 0, endIndex: 1, contributors: [a] },
      { startIndex: 2, endIndex: 3, contributors: [b] },
    ],
  };
  const view = render(<SharedMapView points={[]} route={route} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  const data = fake.state.sources.get("shared-route-source")?.data as GeoJSON.FeatureCollection;
  expect(data.features).toHaveLength(3);
  expect(data.features.map((f) => JSON.parse(f.properties?._mapAttributions))).toEqual([
    [a],
    [],
    [b],
  ]);
  expect(data.features.map((f) => (f.geometry as GeoJSON.LineString).coordinates)).toEqual([
    [
      [0, 0],
      [1, 1],
    ],
    [
      [1, 1],
      [2, 2],
    ],
    [
      [2, 2],
      [3, 3],
    ],
  ]);
  const flush = () =>
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
  fake.setRenderedFeatures("shared-route-line", [data.features[0]] as MapGeoJSONFeature[]);
  flush();
  expect(screen.getByTestId("credits")).toHaveTextContent("First segment supplier");
  expect(screen.getByTestId("credits")).not.toHaveTextContent("Second segment supplier");
  expect(screen.getByTestId("credits")).not.toHaveTextContent("Duration-only supplier");
  fake.setRenderedFeatures("shared-route-line", []);
  fake.setRenderedFeatures("shared-route-casing", [data.features[2]] as MapGeoJSONFeature[]);
  flush();
  expect(screen.getByTestId("credits")).toHaveTextContent("Second segment supplier");
  expect(screen.getByTestId("credits")).not.toHaveTextContent("First segment supplier");
  fake.setRenderedFeatures("shared-route-casing", []);
  flush();
  expect(screen.getByTestId("credits")).toHaveTextContent("");
  // Receipt refreshes do not reset the viewer's camera for unchanged geometry.
  const points: [] = [];
  view.rerender(<SharedMapView points={points} route={route} />);
  const fit = vi.spyOn(fake.map, "fitBounds");
  view.rerender(<SharedMapView points={points} route={{ ...route, contributors: [] }} />);
  expect(fit).not.toHaveBeenCalled();
  view.rerender(<SharedMapView points={[]} route={null} />);
  expect(
    (fake.state.sources.get("shared-route-source")?.data as GeoJSON.FeatureCollection).features,
  ).toEqual([]);
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
  view.unmount();
  expect(fake.state.handlers.get("render")?.size ?? 0).toBe(0);
});

it("draws and frames a shared route with its waypoints across the date line", async () => {
  const points = [
    { lng: 179.5, lat: 10 },
    { lng: -179.5, lat: 10 },
  ];
  const geometry: [number, number][] = [
    [179.75, 10],
    [-179.875, 11],
    [-179.75, 10],
  ];
  const route = { geometry, contributors: [] };
  const view = render(<SharedMapView points={points} route={route} />);
  await waitFor(() => expect(fake.map.getSource("shared-route-source")).toBeDefined());
  const data = fake.state.sources.get("shared-route-source")?.data as GeoJSON.FeatureCollection;
  expect.soft(data.features[0]?.geometry).toEqual({
    type: "LineString",
    coordinates: [
      [179.75, 10],
      [180.125, 11],
      [180.25, 10],
    ],
  });
  expect(fake.state.cameraTransitions.at(-1)?.options.bounds).toEqual([
    [179.5, 10],
    [180.5, 11],
  ]);
  expect(geometry[1]).toEqual([-179.875, 11]);
  const fit = vi.spyOn(fake.map, "fitBounds");
  view.rerender(<SharedMapView points={points} route={{ ...route, contributors: [] }} />);
  expect(fit).not.toHaveBeenCalled();
});

it("frames an unordered shared list across the date line and accepts taps beside a wrapped pin", async () => {
  fake = createFakeMap({ project: ([lng, lat]) => ({ x: (lng - 179) * 100, y: lat }) });
  const points = [
    { lng: -179.75, lat: 51 },
    { lng: 179.75, lat: 50 },
  ];
  const onSelectPoint = vi.fn();
  render(<SharedMapView points={points} onSelectPoint={onSelectPoint} />);
  await waitFor(() => expect(fake.map.getSource("shared-points-source")).toBeDefined());
  expect.soft(fake.state.cameraTransitions.at(-1)?.options.bounds).toEqual([
    [179.75, 50],
    [180.25, 51],
  ]);
  fake.state.center = { lng: 180, lat: 50.5 };
  act(() => fake.emit("click", { point: { x: 138, y: 51 }, lngLat: { lng: 180.38, lat: 51 } }));
  expect(onSelectPoint).toHaveBeenCalledExactlyOnceWith(0);
});

it("frames changed share content while source tiles are pending", async () => {
  const view = render(<SharedMapView points={[{ lat: 50, lng: 8 }]} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  fake.state.styleLoaded = false;
  const fit = vi.spyOn(fake.map, "fitBounds");
  view.rerender(
    <SharedMapView
      points={[
        { lat: 51, lng: 9 },
        { lat: 52, lng: 10 },
      ]}
    />,
  );
  expect(fit).toHaveBeenCalledWith(
    [
      [9, 51],
      [10, 52],
    ],
    { padding: 60, duration: 0, maxZoom: 15 },
  );
  view.unmount();
});

it("installs initial shared content and restores it without waiting for tiles", async () => {
  fake.state.styleLoaded = false;
  const view = render(<SharedMapView points={[{ lat: 50, lng: 8 }]} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  const data = () =>
    fake.state.sources.get("shared-points-source")?.data as GeoJSON.FeatureCollection | undefined;
  expect(data()?.features[0]?.geometry).toEqual({ type: "Point", coordinates: [8, 50] });
  act(() => fake.map.setStyle({} as never));
  expect(data()?.features[0]?.geometry).toEqual({ type: "Point", coordinates: [8, 50] });
  expect(fake.map.getLayer("shared-points-layer")).toBeDefined();
  view.unmount();
  expect(fake.state.handlers.get("styledata")?.size ?? 0).toBe(0);
});

it("localizes standalone map labels and updates live when showLocalScript toggles", async () => {
  useSettingsStore.setState({ showLocalScript: true });
  fake = createFakeMap({
    baseLayers: [
      {
        id: "place-city-capital",
        type: "symbol",
        source: "openmaptiles",
        layout: { "text-field": "{name:latin}\n{name:nonlatin}" },
      },
    ],
  });
  const view = render(<SharedMapView points={[{ lat: 35.68, lng: 139.76 }]} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });

  const initialField = fake.map.getLayoutProperty("place-city-capital", "text-field") as unknown[];
  expect(initialField[0]).toBe("let");

  act(() => {
    useSettingsStore.setState({ showLocalScript: false });
  });
  expect(fake.map.getLayoutProperty("place-city-capital", "text-field")).toEqual([
    "coalesce",
    ["get", "name:en"],
    ["get", "name:latin"],
    ["get", "name_en"],
    ["get", "name"],
  ]);
  expect(remove).not.toHaveBeenCalled();

  view.unmount();
  useSettingsStore.setState({ showLocalScript: true });
});

it.each([
  {
    shared: "list",
    props: {
      points: [{ lat: 50, lng: 8, name: "Museum" }],
      selection: { index: 0, from: "map" as const },
    },
    dot: { color: "#C62828", name: "Museum", selected: true },
    canChoose: true,
    pinned: 0,
  },
  {
    shared: "route",
    props: {
      points: [{ lat: 50, lng: 8 }],
      route: {
        geometry: [
          [8, 50],
          [9, 51],
        ] as [number, number][],
      },
    },
    dot: { color: "#C62828", name: "", selected: false },
    canChoose: false,
    pinned: 0,
  },
  {
    shared: "trip",
    props: {
      points: [{ lat: 50, lng: 8, color: "#4285F4" }],
      destination: { lat: 51, lng: 9 },
    },
    dot: { color: "#4285F4", name: "", selected: false },
    canChoose: false,
    pinned: 1,
  },
])("draws a shared $shared as its page needs it", async ({ props, dot, canChoose, pinned }) => {
  vi.useFakeTimers();
  const onSelectPoint = vi.fn();
  render(<SharedMapView {...props} onSelectPoint={canChoose ? onSelectPoint : undefined} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  const drawn = (source: string) =>
    (fake.state.sources.get(source)?.data as GeoJSON.FeatureCollection).features;
  expect(drawn("shared-points-source").map(({ properties }) => properties)).toMatchObject([dot]);
  expect(drawn("shared-route-source")).toHaveLength("route" in props ? 1 : 0);
  expect(pins).toHaveLength(pinned);

  fake.setRenderedFeatures("shared-points-layer", [
    { layer: { id: "shared-points-layer" }, properties: { index: 0 } },
  ] as unknown as MapGeoJSONFeature[]);
  const tap = { point: { x: 10, y: 10 } };
  act(() => fake.emit("mousemove", tap));
  act(() => fake.emit("click", tap));
  expect(fake.state.canvas.style.cursor).toBe(canChoose ? "pointer" : "");
  expect(onSelectPoint).toHaveBeenCalledTimes(canChoose ? 1 : 0);
});

it("never names the address of the page, which is the permission to read it, in a request", async () => {
  render(<SharedMapView points={[{ lat: 50, lng: 8 }]} />);
  await waitFor(() => expect(constructed).toHaveBeenCalled());
  const url = "https://map.example/tiles/1/0/0.pbf";
  expect(constructed.mock.lastCall?.[0].transformRequest?.(url, "Tile")).toEqual({
    url,
    referrerPolicy: "strict-origin",
  });
});

describe("following a traveller", () => {
  const at = (lat: number, lng: number, destination = { lat: 51, lng: 9 }) => (
    <SharedMapView points={[{ lat, lng, color: "#4285F4" }]} destination={destination} />
  );
  const framed = () =>
    fake.state.cameraTransitions.flatMap(({ method, options }) =>
      method === "fitBounds" ? [options.bounds] : [],
    );

  async function open(initial = at(50, 8)) {
    vi.useFakeTimers();
    const page = render(initial);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    act(() => fake.emit("load"));
    fake.state.bounds = { west: 7, south: 49, east: 10, north: 52 };
    return page;
  }

  it("shows the traveller as a dot and the destination as a pin", async () => {
    const { rerender } = await open();
    const { features } = fake.state.sources.get("shared-points-source")
      ?.data as GeoJSON.FeatureCollection;
    expect(features.map(({ properties, geometry }) => [properties?.color, geometry])).toEqual([
      ["#4285F4", { type: "Point", coordinates: [8, 50] }],
    ]);
    expect(pins).toMatchObject([{ color: "#C62828", at: [[9, 51]] }]);
    rerender(at(50, 8, { lat: 51.5, lng: 9.5 }));
    expect(pins).toHaveLength(1);
    expect(pins[0]?.at.at(-1)).toEqual([9.5, 51.5]);
  });

  it("frames both at first, and again when the traveller leaves the map", async () => {
    const { rerender } = await open();
    const both = [
      [8, 50],
      [9, 51],
    ];
    expect(framed()).toEqual([both]);
    rerender(at(50.5, 8.5));
    expect(framed()).toHaveLength(1);
    rerender(at(53, 8.5));
    expect(framed()).toHaveLength(2);
  });

  it("keeps a replacement destination visible even if the traveller has not moved", async () => {
    const { rerender } = await open();
    rerender(at(50, 8, { lat: 51.5, lng: 9.5 }));
    expect(framed()).toHaveLength(1);
    rerender(at(50, 8, { lat: 53, lng: 12 }));
    expect(framed().at(-1)).toEqual([
      [8, 50],
      [12, 53],
    ]);
    act(() => fake.emit("movestart", { originalEvent: new MouseEvent("mousedown") }));
    rerender(at(50, 8, { lat: 54, lng: 13 }));
    expect(framed()).toHaveLength(2);
    expect(pins[0]?.at.at(-1)).toEqual([13, 54]);
  });

  it.each([1, -1])("keeps both sides of the date line in one view from side %i", async (side) => {
    const destination = { lat: 51, lng: -179 * side };
    const { rerender } = await open(at(50, 179 * side, destination));
    const center = 180 * side;
    expect(framed()).toEqual([
      [
        [center - 1, 50],
        [center + 1, 51],
      ],
    ]);
    expect(pins[0]?.at).toEqual([[destination.lng, 51]]);
    fake.state.center = { lng: center, lat: 50.5 };
    fake.state.bounds = { west: center - 2, east: center + 2, south: 49, north: 52 };
    rerender(at(50.5, -179.5 * side, destination));
    expect(framed()).toHaveLength(1);
  });

  it("leaves the map as it is once the viewer has moved it", async () => {
    const { rerender } = await open();
    // The map's own movements carry no event of the viewer.
    act(() => fake.emit("movestart", {}));
    rerender(at(53, 8.5));
    expect(framed()).toHaveLength(2);
    act(() => fake.emit("movestart", { originalEvent: new MouseEvent("mousedown") }));
    rerender(at(54, 8.5));
    expect(framed()).toHaveLength(2);
  });
});

it("names the points, credits a drawn name and follows a choice made in the list", async () => {
  vi.useFakeTimers();
  const nameSource = { sourceId: "name", name: "Name supplier" };
  const points = [
    { lat: 38.69, lng: -9.21, name: "Torre de Belém", fieldContributors: { name: [nameSource] } },
    { lat: 38.71, lng: -9.13 },
  ];
  const onSelectPoint = vi.fn();
  const view = render(<SharedMapView points={points} onSelectPoint={onSelectPoint} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  const properties = () =>
    (
      fake.state.sources.get("shared-points-source")?.data as GeoJSON.FeatureCollection
    ).features.map((feature) => feature.properties);
  expect(properties()).toMatchObject([
    { index: 0, name: "Torre de Belém", selected: false },
    { index: 1, name: "", selected: false },
  ]);

  fake.setRenderedFeatures("shared-point-names-layer", [
    {
      layer: {
        id: "shared-point-names-layer",
        type: "symbol",
        layout: { "text-field": "Torre de Belém" },
      },
      properties: properties()[0],
    },
  ] as unknown as MapGeoJSONFeature[]);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(screen.getByTestId("credits")).toHaveTextContent("Name supplier");

  const at = { point: { x: 10, y: 10 } };
  act(() => fake.emit("mousemove", at));
  expect(fake.state.canvas.style.cursor).toBe("pointer");
  act(() => fake.emit("click", at));
  expect(onSelectPoint).toHaveBeenCalledExactlyOnceWith(0);

  const cameraMoves = () => fake.state.cameraTransitions.length;
  const before = cameraMoves();
  view.rerender(<SharedMapView points={points} selection={{ index: 0, from: "map" }} />);
  expect(properties()).toMatchObject([{ selected: true }, { selected: false }]);
  expect(cameraMoves()).toBe(before);

  const chosen = { index: 1, from: "list" } as const;
  view.rerender(<SharedMapView points={points} selection={chosen} />);
  expect(properties()).toMatchObject([{ selected: false }, { selected: true }]);
  expect(fake.state.cameraTransitions.slice(before)).toEqual([
    { method: "flyTo", options: { center: [-9.13, 38.71], zoom: 15 }, eventData: undefined },
  ]);

  // Without a list to point to, as for a shared route, a point is not a target.
  act(() => fake.emit("mousemove", at));
  expect(fake.state.canvas.style.cursor).toBe("");
  act(() => fake.emit("click", at));
  expect(onSelectPoint).toHaveBeenCalledOnce();
  view.unmount();
  expect(fake.state.handlers.get("click")?.size ?? 0).toBe(0);
});

it("takes the nearest of close points for a tap beside them", async () => {
  fake = createFakeMap({ project: ([lng, lat]) => ({ x: lng, y: lat }) });
  const onSelectPoint = vi.fn();
  const view = render(
    <SharedMapView
      points={[
        { lng: 100, lat: 50 },
        { lng: 116, lat: 50 },
      ]}
      onSelectPoint={onSelectPoint}
    />,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  act(() => fake.emit("load"));
  for (const x of [106, 111, 126, 135]) {
    act(() => fake.emit("click", { point: { x, y: 55 } }));
  }
  expect(onSelectPoint.mock.calls).toEqual([[0], [1], [1]]);
  view.unmount();
});

it("shows a place chosen while the map was loading, and fits a list into a low map", async () => {
  fake = createFakeMap({ containerWidth: 568, containerHeight: 120 });
  const points = [
    { lat: 50, lng: 8 },
    { lat: 51, lng: 9 },
  ];
  const view = render(<SharedMapView points={points} selection={{ index: 1, from: "list" }} />);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(fake.state.cameraTransitions).toMatchObject([
    { method: "fitBounds", options: { padding: 30 } },
    { method: "flyTo", options: { center: [9, 51] } },
  ]);
  view.unmount();
});
