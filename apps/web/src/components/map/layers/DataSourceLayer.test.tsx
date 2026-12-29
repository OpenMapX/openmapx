import { createPlace, useDataSourceStore, useParkingStore, usePlaceStore } from "@openmapx/core";
import { act, render, waitFor } from "@testing-library/react";
import { assert, expect, it, vi } from "vitest";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { createFakeMap, nth } from "@/test";
import { MapClickHandler } from "../MapClickHandler";
import { DataSourceLayer } from "./DataSourceLayer";

const fake = createFakeMap({ styleLoaded: true });
const mapRef = { current: fake.map };
const t = (key: string) => key;
let resolveToken = (_token: unknown) => "English";
let reads = 0;
const logoLoad = vi.fn();
vi.mock("@/lib/dataSourceBrandMarker", () => ({
  dataSourceBrandImageId: (url: string) => `ds-brand-${encodeURIComponent(url)}`,
  loadDataSourceBrandMarker: (...args: unknown[]) => logoLoad(...args),
}));
const firstResult = {
  id: "one",
  name: "One",
  source: "sample",
  mapContext: { systemIds: ["sample"] },
  summary: { $t: "summary" },
  branding: undefined as { logoUrl: string } | undefined,
  availability: undefined as { available: number; total: number } | undefined,
  contributors: undefined as
    | { sourceId: string; name: string; attributionText?: string }[]
    | undefined,
  get coordinates() {
    reads++;
    return [8, 50];
  },
};
const results: [typeof firstResult, ...(typeof firstResult)[]] = [firstResult];
const sources = {
  sources: [
    {
      id: "sample",
      minZoom: 5,
      placeCategory: "Sample",
      placeCategoryRaw: "sample",
      filters: [],
      markerStyle: { type: "circle", defaultColor: "red", variantColors: {}, inactiveOpacity: 0.5 },
    },
  ],
};
let context: { geojson: GeoJSON.FeatureCollection } | undefined;
const registry = { get: () => undefined };
let searchIsFetching = false;
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0 }),
}));
vi.mock("next-intl", () => ({ useTranslations: () => t }));
vi.mock("@/components/panels/place/useDataSourceI18nResolver", () => ({
  useDataSourceI18nResolver: () => resolveToken,
}));
vi.mock("@/hooks/usePinMarker", () => ({ usePinMarker: vi.fn() }));
vi.mock("@openmapx/integration-framework/react", () => ({
  useIntegrationRegistry: () => registry,
}));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useDataSources: () => ({ data: sources }),
  useDataSourceSearch: () => ({ data: results, attributions: [], isFetching: searchIsFetching }),
  useDataSourceMapContext: () => ({ data: context }),
}));

it.each([true, false])(
  "suppresses delegated selections around picker capture (picker first: %s)",
  (pickerFirst) => {
    useDataSourceStore.setState({
      activeSource: "sample",
      filters: {},
      viewportZoom: 12,
      selectedItem: null,
    });
    const selected = createPlace({
      primaryScheme: "osm",
      ids: { osm: "node/1" },
      name: "Current",
      address: "",
      coordinates: [8, 50],
    });
    usePlaceStore.getState().setSelectedPlace(selected);
    const callsBefore = fake.state.listenerCalls.length;
    const view = render(
      <>
        <DataSourceLayer />
        <MapClickHandler />
      </>,
    );
    // The overlay pipeline registers its map click before the plain-map handler does.
    const mapClicks = fake.state.listenerCalls
      .slice(callsBefore)
      .filter((call) => call.method === "on" && call.event === "click" && !call.layerId);
    const delegated = mapClicks[0]?.handler;
    const picker = mapClicks.at(-1)?.handler;
    expect(delegated).toBeDefined();
    expect(picker).toBeDefined();
    expect(picker).not.toBe(delegated);
    fake.state.renderedFeatures.set("ds-sample-markers", [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [8, 50] },
        properties: { id: "one", name: "One" },
      } as never,
    ]);
    useParkingStore.getState().setPicking(true);
    const originalEvent = new MouseEvent("click");
    const event = () => ({ originalEvent, point: { x: 1, y: 2 }, lngLat: { lng: 8, lat: 50 } });
    act(() => {
      if (pickerFirst) {
        picker?.(event());
        delegated?.(event());
      } else {
        delegated?.(event());
        picker?.(event());
      }
    });
    expect(useParkingStore.getState().pickedCoords).toEqual([8, 50]);
    expect(useDataSourceStore.getState().selectedItem).toBeNull();
    expect(usePlaceStore.getState().selectedPlace).toBe(selected);
    act(() => delegated?.({ ...event(), originalEvent: new MouseEvent("click") }));
    expect(useDataSourceStore.getState().selectedItem).toEqual({
      sourceId: "sample",
      itemId: "one",
    });
    view.unmount();
    fake.state.renderedFeatures.clear();
    useParkingStore.getState().reset();
  },
);
it("does not rebuild or upload unchanged data-source results on style notifications", () => {
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  const uploads = fake.state.counts.setData.get("ds-sample") ?? 0;
  reads = 0;
  act(() => {
    for (let i = 0; i < 100; i++) fake.emit("styledata");
  });
  expect(fake.state.counts.setData.get("ds-sample") ?? 0).toBe(uploads);
  expect(reads).toBe(0);
  act(() => {
    fake.map.setStyle({} as never);
  });
  expect(
    (fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection).features[0]?.properties
      ?.name,
  ).toBe("One");
  view.unmount();
});

it("refreshes locale and context data, clears context, and handles zoom and source changes", () => {
  fake.state.zoom = 12;
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  context = {
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          properties: { contextId: "zone" },
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [8, 50],
                [9, 50],
                [9, 51],
                [8, 50],
              ],
            ],
          },
        },
      ],
    },
  };
  const view = render(<DataSourceLayer />);
  expect(fake.state.sources.get("ds-sample-map-context")?.data).toMatchObject(context.geojson);
  resolveToken = () => "Deutsch";
  view.rerender(<DataSourceLayer />);
  const markers = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
  expect(markers.features[0]?.properties?.summary).toBe("Deutsch");
  context = { geojson: { ...context.geojson, features: [] } };
  view.rerender(<DataSourceLayer />);
  expect(fake.state.sources.has("ds-sample-map-context")).toBe(false);
  act(() => {
    useDataSourceStore.setState({ viewportZoom: 1 });
  });
  expect(fake.state.sources.has("ds-sample")).toBe(false);
  act(() => {
    useDataSourceStore.setState({ viewportZoom: 12 });
  });
  expect(fake.state.sources.has("ds-sample")).toBe(true);
  act(() => {
    useDataSourceStore.setState({ activeSource: null });
  });
  expect(fake.state.sources.has("ds-sample")).toBe(false);
  view.unmount();
  context = undefined;
});

it("builds tracks only for results with two or more positions", async () => {
  const { buildTrackGeoJson } = await import("@/integration-api/map/dataSourceFeatures");
  const base = { id: "v", name: "", source: "s", variant: "plowing", coordinates: [8, 50] };
  expect(
    buildTrackGeoJson([
      { ...base, track: [[8, 50]] },
      { ...base, id: "w" },
      {
        ...base,
        id: "x",
        status: "non-operational",
        track: [
          [7, 49],
          [8, 50],
        ],
      },
    ] as never).features.map((f) => f.properties),
  ).toEqual([expect.objectContaining({ id: "x", variant: "plowing", status: "non-operational" })]);
});

it("adds a supplied logo pin while retaining live availability styling and fallback", async () => {
  results[0].branding = { logoUrl: "https://provider.example/logo.png" };
  results[0].availability = { available: 0, total: 4 };
  logoLoad.mockImplementation(async (...args: unknown[]) => {
    const [map, url, isCurrent] = args as [import("maplibre-gl").Map, string, () => boolean];
    if (isCurrent()) map.addImage(`ds-brand-${encodeURIComponent(url)}`, {} as never);
    return isCurrent();
  });
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  await waitFor(() =>
    expect(
      (fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection | undefined)
        ?.features[0]?.properties?.brandImageId,
    ).toBeDefined(),
  );
  expect(fake.map.getLayer("ds-sample-brand-logos")).toBeDefined();
  expect(logoLoad).toHaveBeenCalledWith(
    fake.map,
    results[0].branding.logoUrl,
    expect.any(Function),
  );
  const data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
  expect(data.features[0]?.properties?.brandImageId).toBe(
    "ds-brand-https%3A%2F%2Fprovider.example%2Flogo.png",
  );
  expect(fake.map.getLayer("ds-sample-markers")?.type).toBe("circle");
  expect(fake.map.getLayer("ds-sample-brand-halos")?.type).toBe("circle");
  expect(data.features[0]?.properties?.availState).toBe("busy");
  expect(fake.map.getPaintProperty("ds-sample-brand-halos", "circle-color")).toEqual([
    "match",
    ["get", "availState"],
    "available",
    "#2E7D32",
    "busy",
    "#F9A825",
    ["literal", "red"],
  ]);
  view.unmount();
  results[0].branding = undefined;
  results[0].availability = undefined;
});

it("drops late logos after leaving the source and reloads logos after style replacement", async () => {
  results[0].branding = { logoUrl: "https://provider.example/race.png" };
  const pending: { current: () => boolean; resolve: (loaded: boolean) => void }[] = [];
  logoLoad.mockImplementation(
    (...args: unknown[]) =>
      new Promise<boolean>((resolve) =>
        pending.push({ current: args[2] as () => boolean, resolve }),
      ),
  );
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  expect(pending).toHaveLength(1);
  fake.state.styleLoaded = false;
  // Tile loading does not invalidate the still-current stylesheet/source.
  expect(pending[0]?.current()).toBe(true);
  fake.state.styleLoaded = true;
  act(() => fake.map.setStyle({} as never));
  expect(pending).toHaveLength(2);
  // A load that outlives the switch lands in the style now shown, which wants it.
  expect(pending[0]?.current()).toBe(true);
  expect(pending[1]?.current()).toBe(true);
  await act(async () => pending[0]?.resolve(false));
  // Leaving the source drops every logo still loading for it, whenever it started.
  act(() => useDataSourceStore.setState({ activeSource: null }));
  expect(pending[0]?.current()).toBe(false);
  expect(pending[1]?.current()).toBe(false);
  await act(async () => pending[1]?.resolve(false));
  expect(fake.map.getSource("ds-sample")).toBeUndefined();
  expect(fake.map.getLayer("ds-sample-brand-logos")).toBeUndefined();
  view.unmount();
  results[0].branding = undefined;
  results[0].availability = undefined;
});

it("keeps generic pins after a logo failure without retrying each style notification", async () => {
  results[0].branding = { logoUrl: "https://provider.example/missing.png" };
  logoLoad.mockReset().mockResolvedValue(false);
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  await act(async () => {});
  act(() => {
    for (let i = 0; i < 20; i++) fake.emit("styledata");
  });
  expect(logoLoad).toHaveBeenCalledTimes(1);
  const data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
  expect(data.features).toHaveLength(1);
  expect(nth(data.features, 0).properties?.brandImageId).toBeUndefined();
  expect(fake.map.getLayer("ds-sample-markers")).toBeDefined();
  view.unmount();
  results[0].branding = undefined;
  results[0].availability = undefined;
});

it("selects a branded result once when overlapping layers receive the same click", () => {
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const select = vi.spyOn(useDataSourceStore.getState(), "selectItem");
  const view = render(<DataSourceLayer />);
  fake.state.renderedFeatures.set("ds-sample-markers", [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [8, 50] },
      properties: { id: "one", name: "One" },
    } as never,
  ]);
  for (const layerId of ["ds-sample-brand-halos", "ds-sample-brand-logos"]) {
    fake.state.renderedFeatures.set(layerId, [
      {
        type: "Feature",
        geometry: { type: "Point", coordinates: [8, 50] },
        properties: { id: "one", name: "One" },
      } as never,
    ]);
  }
  act(() => {
    fake.emit("click", {
      originalEvent: new MouseEvent("click"),
      point: { x: 1, y: 2 },
      lngLat: { lng: 8, lat: 50 },
    });
  });
  expect(select).toHaveBeenCalledTimes(1);
  view.unmount();
  select.mockRestore();
  fake.state.renderedFeatures.clear();
});

it("gives a click on a result drawn over a context zone to the result", () => {
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  results.push({ ...firstResult, id: "zone-station" });
  const zone = {
    type: "Feature" as const,
    properties: { contextKind: "station_area", stationId: "zone-station" },
    geometry: {
      type: "Polygon" as const,
      coordinates: [
        [
          [8, 50],
          [9, 50],
          [9, 51],
          [8, 50],
        ],
      ],
    },
  };
  context = { geojson: { type: "FeatureCollection", features: [zone] } };
  const select = vi.spyOn(useDataSourceStore.getState(), "selectItem");
  const view = render(<DataSourceLayer />);
  expect(fake.map.getLayer("ds-sample-map-context-fill")).toBeDefined();
  fake.state.renderedFeatures.set("ds-sample-map-context-fill", [zone as never]);
  fake.state.renderedFeatures.set("ds-sample-markers", [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [8, 50] },
      properties: { id: "one", name: "One" },
    } as never,
  ]);
  act(() => {
    fake.emit("click", {
      originalEvent: new MouseEvent("click"),
      point: { x: 1, y: 2 },
      lngLat: { lng: 8, lat: 50 },
    });
  });
  expect(select).toHaveBeenCalledTimes(1);
  expect(select).toHaveBeenCalledWith("sample", "one");
  view.unmount();
  results.pop();
  select.mockRestore();
  fake.state.renderedFeatures.clear();
  context = undefined;
});

it("credits only rendered markers and context polygons and retains captured visible credits during refresh", () => {
  vi.useFakeTimers();
  fake.state.zoom = 12;
  useMapAttributionStore.setState({ byLayer: {} });
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const receipt = { sourceId: "record-a", name: "Record A", attributionText: "Original notice" };
  results[0].contributors = [receipt];
  results.push({
    ...results[0],
    id: "two",
    name: "Two",
    contributors: [{ sourceId: "record-b", name: "Record B" }],
  });
  context = {
    geojson: {
      type: "FeatureCollection",
      features: [
        {
          type: "Feature",
          geometry: {
            type: "Polygon",
            coordinates: [
              [
                [8, 50],
                [9, 50],
                [9, 51],
                [8, 50],
              ],
            ],
          },
          properties: {
            _mapAttributions: JSON.stringify([{ sourceId: "context", name: "Context only" }]),
          },
        },
      ],
    },
  };
  const view = render(<DataSourceLayer />);
  const uploaded = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
  const uploadedContext = fake.state.sources.get("ds-sample-map-context")
    ?.data as GeoJSON.FeatureCollection;
  fake.setRenderedFeatures("ds-sample-markers", uploaded.features as never);
  fake.setRenderedFeatures("ds-sample-map-context-fill", uploadedContext.features as never);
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
  expect(html()).toContain("Original notice");
  expect(html()).toContain("Record B");
  expect(html()).toContain("Context only");
  fake.setRenderedFeatures("ds-sample-markers", uploaded.features.slice(0, 1) as never);
  act(() => fake.emit("move"));
  flush();
  expect(html()).not.toContain("Record B");
  searchIsFetching = true;
  receipt.attributionText = "Mutated later metadata";
  view.rerender(<DataSourceLayer />);
  flush();
  expect(html()).toContain("Original notice");
  expect(html()).not.toContain("Mutated later metadata");
  fake.setRenderedFeatures("ds-sample-markers", []);
  fake.setRenderedFeatures("ds-sample-map-context-fill", []);
  act(() => fake.emit("move"));
  flush();
  expect(html()).toBe("");
  view.unmount();
  context = undefined;
  results.pop();
  results[0].contributors = undefined;
  searchIsFetching = false;
  vi.useRealTimers();
});

it("serializes independent label, paint and logo channels with authoritative empty fields", async () => {
  const { buildGeoJson } = await import("@/integration-api/map/dataSourceFeatures");
  const credit = (sourceId: string) => [{ sourceId, name: sourceId }];
  const place = {
    id: "channels",
    name: "Name",
    source: "feed",
    variant: "named",
    status: "non-operational",
    summary: { $t: "summary" },
    coordinates: [8, 50] as [number, number],
    branding: { logoUrl: "https://provider.example/channel.png" },
    availability: { available: 0, total: 4 },
    contributors: credit("hidden"),
    fieldContributors: {
      coordinates: credit("coords"),
      name: credit("name"),
      summary: credit("summary"),
      variant: credit("unused-variant"),
      status: credit("status"),
      "availability.total": credit("availability"),
      "availability.available": [],
      "branding.logoUrl": credit("actual-file"),
      "branding.name": credit("unused-brand-name"),
    },
  };
  const f = nth(
    buildGeoJson([place], () => "Summary", "icon", {
      ...nth(sources.sources, 0).markerStyle,
      type: "icon",
      iconPath: "",
    }).features,
    0,
  );
  const ids = (key: string) => {
    const receipts = f.properties[key as keyof typeof f.properties];
    assert(typeof receipts === "string", `${key} is not a serialized receipt list`);
    return JSON.parse(receipts).map((receipt: { sourceId: string }) => receipt.sourceId);
  };
  expect(ids("_mapMarkerAttributions")).toEqual(["coords"]);
  expect(ids("_mapHaloAttributions")).toEqual(["coords", "availability", "status"]);
  expect(ids("_mapLabelAttributions")).toEqual(["coords", "name"]);
  expect(ids("_mapSummaryLabelAttributions")).toEqual(["coords", "name", "summary"]);
  expect(ids("_mapLogoSelectionAttributions")).toEqual(["coords", "actual-file", "status"]);
  expect(ids("_mapLogoFileAttributions")).toEqual(["actual-file"]);
});

it("labels the map with a result's label summary, crediting that field, and its summary otherwise", async () => {
  const { buildGeoJson } = await import("@/integration-api/map/dataSourceFeatures");
  const credit = (sourceId: string) => [{ sourceId, name: sourceId }];
  const place = {
    id: "station",
    name: "Name",
    source: "fuel",
    variant: "open",
    summary: { $t: "summary.priceList" },
    labelSummary: { $t: "summary.priceAge" },
    coordinates: [8, 50] as [number, number],
    contributors: credit("hidden"),
    fieldContributors: {
      coordinates: credit("coords"),
      name: credit("name"),
      summary: credit("every-grade"),
      labelSummary: credit("one-grade"),
    },
  };
  const translate = (value: unknown) => (value as { $t: string } | undefined)?.$t;
  const { features } = buildGeoJson(
    [place, { ...place, id: "plain", labelSummary: undefined }],
    translate,
  );
  const [labelled, plain] = [nth(features, 0), nth(features, 1)];
  const ids = (f: typeof labelled) =>
    JSON.parse(f.properties._mapSummaryLabelAttributions).map(
      (receipt: { sourceId: string }) => receipt.sourceId,
    );
  expect(labelled.properties.summary).toBe("summary.priceAge");
  expect(ids(labelled)).toEqual(["coords", "name", "one-grade"]);
  expect(plain.properties.summary).toBe("summary.priceList");
  expect(ids(plain)).toEqual(["coords", "name", "every-grade"]);
});

it("adds captured file receipts only after the actual logo image loads and only to its rendered logo channel", async () => {
  vi.useFakeTimers();
  fake.state.zoom = 12;
  useMapAttributionStore.setState({ byLayer: {} });
  const old = results[0];
  const file = {
    sourceId: "file",
    name: "Original logo file",
    attributionText: "Required logo notice",
  };
  const row = {
    id: "loaded-logo",
    name: "Station",
    source: "feed",
    variant: "",
    coordinates: [8, 50],
    branding: { name: "Hidden catalog brand", logoUrl: "https://provider.example/receipt.png" },
    contributors: [{ sourceId: "all", name: "Blended hidden" }],
    fieldContributors: {
      coordinates: [{ sourceId: "feed", name: "Feed geometry" }],
      name: [{ sourceId: "name", name: "Hidden name" }],
      "branding.name": [{ sourceId: "nsi", name: "Hidden NSI brand" }],
      "branding.logoUrl": [file],
    },
  };
  results[0] = row as unknown as typeof old;
  const pending = Promise.withResolvers<boolean>();
  logoLoad.mockImplementation((...args: unknown[]) => {
    const [map, url, isCurrent] = args as [import("maplibre-gl").Map, string, () => boolean];
    return pending.promise.then((loaded) => {
      if (loaded && isCurrent()) map.addImage(`ds-brand-${encodeURIComponent(url)}`, {} as never);
      return loaded && isCurrent();
    });
  });
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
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
  try {
    let data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
    fake.setRenderedFeatures("ds-sample-markers", data.features as never);
    fake.setRenderedFeatures(
      "ds-sample-brand-logos",
      data.features.map((feature) => ({
        ...feature,
        layer: {
          id: "ds-sample-brand-logos",
          type: "symbol",
          layout: { "icon-image": feature.properties?.brandImageId ?? "" },
          paint: { "icon-opacity": 1 },
        },
      })) as never,
    );
    flush();
    expect(html()).toContain("Feed geometry");
    expect(html()).not.toContain("Required logo notice");
    file.name = "Metadata mutated while pending";
    await act(async () => {
      pending.resolve(true);
      await pending.promise;
    });
    data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
    fake.setRenderedFeatures(
      "ds-sample-brand-logos",
      data.features.map((feature) => ({
        ...feature,
        layer: {
          id: "ds-sample-brand-logos",
          type: "symbol",
          layout: { "icon-image": feature.properties?.brandImageId ?? "" },
          paint: { "icon-opacity": 1 },
        },
      })) as never,
    );
    flush();
    expect(html()).toContain("Required logo notice");
    expect(
      JSON.parse(data.features[0]?.properties?._mapBrandAttributions ?? "[]").find(
        (receipt: { sourceId: string }) => receipt.sourceId === "file",
      ).name,
    ).toBe("Original logo file");
    expect(html()).not.toContain("Metadata mutated");
    expect(html()).not.toContain("Hidden NSI");
    expect(html()).not.toContain("Hidden name");
    fake.setRenderedFeatures("ds-sample-brand-logos", []);
    fake.setRenderedFeatures("ds-sample-brand-halos", data.features as never);
    flush();
    expect(html()).not.toContain("Required logo notice");
    expect(html()).toContain("Feed geometry");
  } finally {
    view.unmount();
    results[0] = old;
    logoLoad.mockReset();
    fake.setRenderedFeatures("ds-sample-markers", []);
    fake.setRenderedFeatures("ds-sample-brand-logos", []);
    fake.setRenderedFeatures("ds-sample-brand-halos", []);
    vi.useRealTimers();
  }
});

it("credits the actual name label and adds summary ownership only after its zoom branch paints", () => {
  vi.useFakeTimers();
  fake.state.zoom = 12;
  useMapAttributionStore.setState({ byLayer: {} });
  const old = results[0];
  const style = nth(sources.sources, 0).markerStyle;
  const oldType = style.type;
  Object.assign(style, { type: "icon", iconPath: "" });
  fake.map.addImage("ds-marker-sample", {} as never);
  results[0] = {
    id: "label-channels",
    name: "Name",
    source: "feed",
    variant: "",
    coordinates: [8, 50],
    summary: { $t: "summary" },
    contributors: [{ sourceId: "all", name: "Hidden blended" }],
    fieldContributors: {
      coordinates: [{ sourceId: "coords", name: "Coordinates" }],
      name: [{ sourceId: "name", name: "Painted name" }],
      summary: [{ sourceId: "summary", name: "High zoom summary" }],
    },
  } as unknown as typeof old;
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  try {
    const data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
    const setLabel = (text: string) =>
      fake.setRenderedFeatures(
        "ds-sample-labels",
        data.features.map((feature) => ({
          ...feature,
          layer: {
            id: "ds-sample-labels",
            type: "symbol",
            layout: { "text-field": text },
            paint: { "text-opacity": 1 },
          },
        })) as never,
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
    setLabel("Name");
    flush();
    expect(html()).toContain("Painted name");
    expect(html()).not.toContain("High zoom summary");
    expect(html()).not.toContain("Hidden blended");
    fake.state.zoom = 13;
    setLabel("Name\nEnglish");
    flush();
    expect(html()).toContain("High zoom summary");
    fake.state.zoom = 12;
    setLabel("Name");
    flush();
    expect(html()).not.toContain("High zoom summary");
  } finally {
    view.unmount();
    results[0] = old;
    style.type = oldType;
    fake.setRenderedFeatures("ds-sample-labels", []);
    vi.useRealTimers();
  }
});

it("credits the status supplier on a visible track when its endpoint is offscreen", () => {
  vi.useFakeTimers();
  fake.state.zoom = 12;
  useMapAttributionStore.setState({ byLayer: {} });
  const previous = results[0];
  const credit = (sourceId: string) => [{ sourceId, name: sourceId }];
  const row = {
    id: "track",
    name: "Vehicle",
    source: "sample",
    variant: "plowing",
    coordinates: [8, 50],
    status: "non-operational",
    track: [
      [7, 49],
      [8, 50],
    ],
    contributors: credit("unused-record"),
    fieldContributors: {
      track: credit("track supplier"),
      variant: credit("variant supplier"),
      status: credit("status supplier"),
      coordinates: credit("offscreen endpoint supplier"),
    },
  };
  results[0] = row as unknown as typeof previous;
  useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
  const view = render(<DataSourceLayer />);
  try {
    const tracks = fake.state.sources.get("ds-sample-tracks")?.data as GeoJSON.FeatureCollection;
    expect(tracks.features).toHaveLength(1);
    expect(tracks.features[0]?.geometry).toEqual({
      type: "LineString",
      coordinates: [
        [7, 49],
        [8, 50],
      ],
    });
    expect(fake.state.layers.get("ds-sample-tracks")).toMatchObject({ type: "line" });
    fake.setRenderedFeatures("ds-sample-markers", []);
    fake.setRenderedFeatures("ds-sample-tracks", tracks.features as never);
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    const html = Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" ");
    expect(html).toContain("track supplier");
    expect(html).toContain("variant supplier");
    expect(html).toContain("status supplier");
    expect(html).not.toContain("offscreen endpoint supplier");
    expect(html).not.toContain("unused-record");
    act(() => useDataSourceStore.setState({ activeSource: null }));
    expect(fake.state.sources.has("ds-sample-tracks")).toBe(false);
    expect(fake.state.layers.has("ds-sample-tracks")).toBe(false);
  } finally {
    view.unmount();
    results[0] = previous;
    vi.useRealTimers();
  }
});

it("does not credit an unused status field on a track without status", async () => {
  const { buildTrackGeoJson } = await import("@/integration-api/map/dataSourceFeatures");
  const track = [{ sourceId: "track", name: "Track" }];
  const result = {
    id: "track",
    name: "",
    source: "sample",
    coordinates: [8, 50],
    track: [
      [7, 49],
      [8, 50],
    ],
    fieldContributors: {
      track,
      variant: [],
      status: [{ sourceId: "unused", name: "Unused status supplier" }],
    },
  };
  const feature = nth(buildTrackGeoJson([result] as never).features, 0);
  expect(JSON.parse(feature.properties._mapTrackAttributions ?? "null")).toEqual(track);
});

it("leaves a view-wide return rule off the map and only draws real edges of clipped zones", () => {
  fake.state.bounds = { west: 6, south: 50, east: 7, north: 51 };
  fake.state.zoom = 14;
  useDataSourceStore.getState().setActiveSource("sample");
  const box = [
    [6, 50],
    [7, 50],
    [7, 51],
    [6, 51],
    [6, 50],
  ];
  const area = (id: string, coordinates: number[][][]) => ({
    type: "Feature" as const,
    geometry: { type: "MultiPolygon" as const, coordinates: [coordinates] },
    properties: {
      contextKind: "restriction_zone",
      contextId: id,
      zoneClass: "parking_hub",
      _mapAttributions: JSON.stringify([{ sourceId: "rule", name: "Operator" }]),
    },
  });
  const wide = area("wide", [box]);
  context = { geojson: { type: "FeatureCollection", features: [wide] } };
  const view = render(<DataSourceLayer />);
  expect(fake.map.getSource("ds-sample-map-context")).toBeUndefined();
  expect(view.container.querySelector("aside")).toBeNull();

  const local = area("local", [
    [
      [6, 50.2],
      [6.4, 50.3],
      [6, 50.6],
      [6, 50.2],
    ],
  ]);
  const hole = [
    [6.2, 50.1],
    [6.3, 50.2],
    [6.2, 50.3],
    [6.2, 50.1],
  ];
  context = {
    geojson: { type: "FeatureCollection", features: [wide, local, area("hole", [box, hole])] },
  };
  view.rerender(<DataSourceLayer />);
  const data = fake.state.sources.get("ds-sample-map-context")?.data as GeoJSON.FeatureCollection;
  expect(data.features.map((f) => f.geometry)).toEqual([
    {
      type: "MultiLineString",
      coordinates: [
        [
          [6, 50.2],
          [6.4, 50.3],
          [6, 50.6],
        ],
      ],
    },
    { type: "MultiLineString", coordinates: [hole] },
  ]);
  expect(data.features[0]?.properties?._mapAttributions).toContain("Operator");
  fake.setRenderedFeatures("ds-sample-map-context-outline", [nth(data.features, 0) as never]);
  act(() =>
    fake.emit("click", {
      originalEvent: new MouseEvent("click"),
      point: { x: 1, y: 2 },
      lngLat: { lng: 6.4, lat: 50.3 },
    }),
  );
  expect(useDataSourceStore.getState().inspectedArea?.id).toBe("local");
  act(() => useDataSourceStore.getState().setAreasVisible(false));
  expect(fake.map.getSource("ds-sample-map-context")).toBeUndefined();
  expect(fake.map.getSource("ds-sample")).toBeDefined();
  act(() => useDataSourceStore.getState().setActiveSource(null));
  expect(useDataSourceStore.getState().inspectedArea).toBeNull();
  expect(useDataSourceStore.getState().areasVisible).toBe(true);
  view.unmount();
  fake.state.bounds = { west: -180, south: -90, east: 180, north: 90 };
  fake.state.renderedFeatures.clear();
  context = undefined;
});

it("coalesces concurrent brand logo loads into one upload and preserves first-owner file receipts", async () => {
  const old = [...results];
  const logoCount = 25;
  const resolvers: Array<() => void> = [];
  logoLoad.mockReset().mockImplementation((...args: unknown[]) => {
    const [map, url, isCurrent] = args as [import("maplibre-gl").Map, string, () => boolean];
    return new Promise<boolean>((resolve) => {
      resolvers.push(() => {
        if (isCurrent()) map.addImage(`ds-brand-${encodeURIComponent(url)}`, {} as never);
        resolve(isCurrent());
      });
    });
  });

  // Two features per logo URL with distinct logo file receipts to verify first-owner semantics.
  results.length = 0;
  for (let i = 0; i < logoCount * 2; i++) {
    const logoIdx = i % logoCount;
    const isFirstOwner = i < logoCount;
    results.push({
      id: `station-${i}`,
      name: `Station ${i}`,
      source: "sample",
      mapContext: { systemIds: ["sample"] },
      summary: { $t: "summary" },
      branding: { logoUrl: `https://provider.example/burst-${logoIdx}.png` },
      availability: undefined,
      contributors: undefined,
      fieldContributors: {
        coordinates: [{ sourceId: "coords", name: "Coords" }],
        "branding.logoUrl": [
          {
            sourceId: isFirstOwner ? `first-${logoIdx}` : `second-${logoIdx}`,
            name: isFirstOwner ? `First Owner ${logoIdx}` : `Second Owner ${logoIdx}`,
          },
        ],
      },
      coordinates: [8 + i * 0.001, 50],
    } as unknown as typeof firstResult);
  }

  let view: ReturnType<typeof render> | undefined;
  try {
    fake.map.setStyle({} as never);
    useDataSourceStore.setState({ activeSource: "sample", filters: {}, viewportZoom: 12 });
    view = render(<DataSourceLayer />);
    expect(resolvers).toHaveLength(logoCount);
    const uploadsBefore = fake.state.counts.setData.get("ds-sample") ?? 0;
    await act(async () => {
      for (const resolve of resolvers) resolve();
    });
    const uploadsAfter = fake.state.counts.setData.get("ds-sample") ?? 0;
    expect(uploadsAfter - uploadsBefore).toBe(1);

    const data = fake.state.sources.get("ds-sample")?.data as GeoJSON.FeatureCollection;
    expect(data.features).toHaveLength(logoCount * 2);
    for (let i = 0; i < logoCount * 2; i++) {
      const logoIdx = i % logoCount;
      const feature = nth(data.features, i);
      expect(feature.properties?.brandImageId).toBe(
        `ds-brand-${encodeURIComponent(`https://provider.example/burst-${logoIdx}.png`)}`,
      );
      const brandReceipts = JSON.parse(
        String(feature.properties?._mapBrandAttributions ?? "[]"),
      ) as Array<{
        sourceId: string;
      }>;
      expect(brandReceipts.some((r) => r.sourceId === `first-${logoIdx}`)).toBe(true);
    }
  } finally {
    view?.unmount();
    results.length = 0;
    results.push(...old);
    logoLoad.mockReset();
  }
});
