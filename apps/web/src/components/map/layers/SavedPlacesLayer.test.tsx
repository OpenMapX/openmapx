import {
  PANEL,
  type ReceivedPlace,
  type SavedPlace,
  useMapClickStore,
  useParkingStore,
  usePlaceStore,
  useSavedPlacesStore,
  useSidebarStore,
} from "@openmapx/core";
import { act, render } from "@testing-library/react";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { INTERACTIVE_LAYER_IDS } from "@/integration-api/map/interactiveLayers";
import { useMapAttributionStore } from "@/integration-api/overlay/mapAttributionStore";
import { createFakeMap, nth } from "@/test";
import { MapClickHandler } from "../MapClickHandler";
import { findStylePoiAtPoint } from "../mapStylePoiTarget";
import { loadListMarkerImage, SavedPlacesLayer } from "./SavedPlacesLayer";

const { pin } = vi.hoisted(() => ({
  pin: vi.fn(),
}));
vi.mock("@/hooks/usePinMarker", () => ({ usePinMarker: pin }));
const flyTo = vi.fn();
const fitBounds = vi.fn();
const fields = {
  name: [{ sourceId: "name", name: "Hidden name receipt" }],
  lat: [{ sourceId: "coordinate", name: "Acquired coordinate receipt" }],
  lng: [],
};
const originalPlaces: [SavedPlace] = [
  {
    id: "saved",
    listId: "list",
    name: "Saved point",
    address: null,
    lat: 50,
    lng: 8,
    placeId: null,
    note: null,
    sortOrder: 0,
    createdAt: "2026-10-15T00:00:00Z",
    fieldContributors: fields,
  },
];
let places: SavedPlace[] | undefined = originalPlaces;
let outdated = false;
let listIcon: string | null = "heart";
let receivedPlaces: ReceivedPlace[] | null = null;
let fake = createFakeMap({ zoom: 16 });
const mapRef = { current: fake.map };
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0, flyTo, fitBounds }),
}));
vi.mock("@openmapx/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@openmapx/core")>()),
  useSavedListPlaces: () => ({ data: places }),
  useSavedListOutdated: () => outdated,
  useSavedLists: () => ({ data: [{ id: "list", icon: listIcon }] }),
  useReceivedLists: () => ({ data: [{ id: "received", icon: "flag" }] }),
  useReceivedListPlaces: (listId: string | null) => ({ data: listId ? receivedPlaces : undefined }),
}));
beforeEach(() => {
  listIcon = "heart";
  places = originalPlaces;
  outdated = false;
  useSavedPlacesStore.getState().selectList("list");
  useSidebarStore.setState({ activeSidebarId: PANEL.SAVED, activeDetailId: null });
  usePlaceStore.getState().setSelectedPlace(null);
  useParkingStore.getState().reset();
  useMapClickStore.getState().setClickedLngLat(null);
  pin.mockClear();
  flyTo.mockClear();
  fitBounds.mockClear();
  fake = createFakeMap({ zoom: 16 });
  mapRef.current = fake.map;
  fake.state.images.add("saved-list-marker-heart");
  useMapAttributionStore.setState({ byLayer: {} });
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("shows all places of an opened list once they are known, and only then", () => {
  places = undefined;
  const view = render(<SavedPlacesLayer />);
  expect(fitBounds).not.toHaveBeenCalled();
  places = [...originalPlaces, { ...originalPlaces[0], id: "north", lat: 53, lng: 10 }];
  view.rerender(<SavedPlacesLayer />);
  expect(fitBounds).toHaveBeenCalledExactlyOnceWith(
    [
      [8, 50],
      [10, 53],
    ],
    undefined,
    { maxZoom: 16 },
  );
  places = originalPlaces;
  view.rerender(<SavedPlacesLayer />);
  expect(fitBounds).toHaveBeenCalledOnce();
  act(() => useSavedPlacesStore.getState().selectList("list"));
  expect(fitBounds).toHaveBeenCalledTimes(2);
});
it("frames nearby saved places across the date line without changing their positions", () => {
  places = [
    { ...originalPlaces[0], id: "east", lng: 179.75 },
    { ...originalPlaces[0], id: "west", lng: -179.75 },
  ];
  render(<SavedPlacesLayer />);
  expect(fitBounds).toHaveBeenCalledExactlyOnceWith(
    [
      [179.75, 50],
      [180.25, 50],
    ],
    undefined,
    { maxZoom: 16 },
  );
  expect(fake.state.sources.get("saved-places-source")?.data).toMatchObject({
    features: [
      { geometry: { coordinates: [179.75, 50] } },
      { geometry: { coordinates: [-179.75, 50] } },
    ],
  });
});

it.each([[], originalPlaces])("waits for places that are being read after an import", (...old) => {
  places = old;
  outdated = true;
  const view = render(<SavedPlacesLayer />);
  expect(fitBounds).not.toHaveBeenCalled();
  places = [...old, { ...originalPlaces[0], id: "north", lat: 53, lng: 10 }];
  outdated = false;
  view.rerender(<SavedPlacesLayer />);
  expect(fitBounds).toHaveBeenCalledOnce();
  expect(fitBounds.mock.calls[0]?.[0][1]).toEqual([10, 53]);
});
it("leaves the map where it is for a list from a link and for an empty one", () => {
  act(() => useSavedPlacesStore.getState().selectList("list", { keepView: true }));
  const view = render(<SavedPlacesLayer />);
  places = [];
  act(() => useSavedPlacesStore.getState().selectList("list"));
  // The first place saved into the open list does not move the map either.
  places = originalPlaces;
  view.rerender(<SavedPlacesLayer />);
  expect(fitBounds).not.toHaveBeenCalled();
});
it("marks the places of a list another account shares until it no longer does", () => {
  const { note: _note, sortOrder: _order, createdAt: _at, ...place } = originalPlaces[0];
  receivedPlaces = [{ ...place, id: "theirs", listId: "received", name: "Their point" }];
  useSavedPlacesStore.getState().selectList("received");
  const view = render(<SavedPlacesLayer />);
  const source = () => fake.state.sources.get("saved-places-source");
  expect((source()?.data as GeoJSON.FeatureCollection).features).toMatchObject([
    { properties: { id: "theirs", imageId: "saved-list-marker-flag" } },
  ]);
  receivedPlaces = null;
  view.rerender(<SavedPlacesLayer />);
  expect(source()).toBeUndefined();
});
it("credits only painted saved coordinates and releases ownership on unmount", () => {
  vi.useFakeTimers();
  useMapAttributionStore.setState({ byLayer: {} });
  const view = render(<SavedPlacesLayer />);
  const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
  expect(JSON.parse(nth(data.features, 0).properties?._mapAttributions)).toEqual(fields.lat);
  const html = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" ");
  expect(html()).toBe("");
  fake.setRenderedFeatures("saved-places-layer", renderedFeatures(data, "saved-places-layer"));
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(html()).toContain("Acquired coordinate receipt");
  expect(html()).not.toContain("Hidden name receipt");
  fake.setRenderedFeatures("saved-places-layer", []);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(html()).toBe("");
  view.unmount();
  expect(fake.state.sources.has("saved-places-source")).toBe(false);
  expect(html()).toBe("");
});

it.each([
  { label: "absent", capture: undefined },
  { label: "empty", capture: { lat: [], lng: [] } },
  { label: "invalid", capture: { lat: "invalid" } },
])(
  "renders receipt-free saved markers without attribution queries for $label captures",
  ({ capture }) => {
    vi.useFakeTimers();
    places = Array.from({ length: 10_000 }, (_, i) => ({
      ...originalPlaces[0],
      id: `saved-${i}`,
      fieldContributors: capture as SavedPlace["fieldContributors"],
    }));
    const query = vi.spyOn(fake.map, "queryRenderedFeatures");
    const view = render(<SavedPlacesLayer />);
    const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
    expect(data.features).toHaveLength(10_000);
    act(() => {
      fake.emit("render");
      vi.advanceTimersByTime(250);
    });
    expect(query).not.toHaveBeenCalled();
    expect(useMapAttributionStore.getState().byLayer).toEqual({});
    view.unmount();
  },
);

it("enables and releases exact coordinate-credit tracking as saved captures change", () => {
  vi.useFakeTimers();
  places = [{ ...originalPlaces[0], fieldContributors: {} }];
  const query = vi.spyOn(fake.map, "queryRenderedFeatures");
  const view = render(<SavedPlacesLayer />);
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(query).not.toHaveBeenCalled();
  places = originalPlaces;
  view.rerender(<SavedPlacesLayer />);
  const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
  fake.setRenderedFeatures("saved-places-layer", renderedFeatures(data, "saved-places-layer"));
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((e) => e.fullHtml)
      .join(" "),
  ).toContain("Acquired coordinate receipt");
  places = [{ ...originalPlaces[0], fieldContributors: { lat: [], lng: [] } }];
  view.rerender(<SavedPlacesLayer />);
  query.mockClear();
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(query).not.toHaveBeenCalled();
  expect(useMapAttributionStore.getState().byLayer).toEqual({});
  expect(fake.state.sources.has("saved-places-source")).toBe(true);
  view.unmount();
});

function renderedFeatures(data: GeoJSON.FeatureCollection, layerId: string) {
  return data.features.map((feature) => ({
    ...feature,
    layer: {
      id: layerId,
      type: "symbol",
      layout:
        layerId === "saved-places-labels"
          ? { "text-field": feature.properties?.name }
          : { "icon-image": feature.properties?.imageId },
    },
  })) as MapGeoJSONFeature[];
}

function paintMarker() {
  const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
  fake.setRenderedFeatures("saved-places-layer", renderedFeatures(data, "saved-places-layer"));
  return data;
}

it("opens the saved place from a marker and filters its selected symbol", () => {
  render(<SavedPlacesLayer />);
  expect(fake.state.layers.get("saved-places-layer")?.type).toBe("symbol");
  expect(fake.state.layout.get("saved-places-layer")?.["icon-allow-overlap"]).toBe(false);
  paintMarker();
  act(() =>
    fake.emit("click", { point: { x: 20, y: 20 }, originalEvent: new MouseEvent("click") }),
  );
  expect(usePlaceStore.getState().selectedPlace).toMatchObject({
    name: "Saved point",
    coordinates: [8, 50],
    ids: { saved: "saved" },
  });
  expect(useSidebarStore.getState().activeSidebarId).toBe(PANEL.SAVED);
  expect(useSidebarStore.getState().activeDetailId).toBe(PANEL.PLACE_CARD);
  expect(flyTo).toHaveBeenCalledWith([8, 50], 15);
  expect(fake.state.filters.get("saved-places-layer")).toEqual(["!=", ["get", "id"], "saved"]);
});

it("keeps the other Shell station visible despite shared brand and account references", () => {
  const refs = { wikidata: "Q110716465", instagram: "shell" };
  places = [{ ...originalPlaces[0], name: "Shell", placeId: "osm:node/1", ids: refs }];
  usePlaceStore.getState().setSelectedPlace({
    id: "osm:node/2",
    primaryScheme: "osm",
    ids: { osm: "node/2", ...refs },
    name: "Shell",
    address: "",
    coordinates: [8, 50],
  });
  render(<SavedPlacesLayer />);
  expect(fake.state.filters.get("saved-places-layer")).not.toEqual(["!=", ["get", "id"], "saved"]);
});

it("filters the same marker for an Overture selection sharing the saved restaurant's OSM ID", () => {
  places = [{ ...originalPlaces[0], placeId: "osm:node/123" }];
  usePlaceStore.getState().setSelectedPlace({
    id: "overture:00000000-0000-4000-8000-000000000001",
    primaryScheme: "overture",
    ids: { overture: "00000000-0000-4000-8000-000000000001", osm: "node/123" },
    name: "Restaurant",
    address: "",
    coordinates: [8, 50],
  });
  render(<SavedPlacesLayer />);
  expect(fake.state.filters.get("saved-places-layer")).toEqual(["!=", ["get", "id"], "saved"]);
});

it("offers the shared accessible hover pin and pointer cursor", () => {
  const view = render(<SavedPlacesLayer />);
  paintMarker();
  act(() =>
    fake.emit("mousemove", { point: { x: 20, y: 20 }, originalEvent: new MouseEvent("mousemove") }),
  );
  expect(fake.map.getCanvasContainer().style.cursor).toBe("pointer");
  const args = pin.mock.calls.at(-1);
  expect(args?.[0]).toEqual([8, 50]);
  expect(args?.[1]).toBe("Saved point");
  const activate = args?.[4];
  if (typeof activate !== "function") throw new Error("Missing hover activation");
  act(() => activate());
  expect(usePlaceStore.getState().selectedPlace?.ids.saved).toBe("saved");
  view.unmount();
  expect(fake.map.getCanvasContainer().style.cursor).toBe("");
});

it("keeps the pin while the pointer moves above a saved point across the date line", () => {
  vi.useFakeTimers();
  places = [{ ...originalPlaces[0], lng: -179.75 }];
  fake = createFakeMap({ zoom: 16, project: ([lng]) => ({ x: lng, y: 30 }) });
  mapRef.current = fake.map;
  render(<SavedPlacesLayer />);
  paintMarker();
  const lngLat = { lng: 180.25, lat: 50 };
  act(() => fake.emit("mousemove", { point: { x: 180.25, y: 30 }, lngLat }));
  expect(pin.mock.calls.at(-1)?.[1]).toBe("Saved point");
  fake.setRenderedFeatures("saved-places-layer", []);
  act(() => {
    fake.emit("mousemove", { point: { x: 180.25, y: 10 }, lngLat });
    vi.advanceTimersToNextFrame();
  });
  expect(pin.mock.calls.at(-1)?.[1]).toBe("Saved point");
  act(() => {
    fake.emit("mousemove", { point: { x: 225, y: 10 }, lngLat: { lng: 225, lat: 50 } });
    vi.advanceTimersToNextFrame();
  });
  expect(pin.mock.calls.at(-1)?.[0]).toBeNull();
});

it("keeps the hover pin on its place while the pointer is on the pin over a neighbour", () => {
  places = [
    ...originalPlaces,
    { ...originalPlaces[0], id: "neighbour", name: "Neighbour", lat: 50.0001 },
  ];
  render(<SavedPlacesLayer />);
  const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
  const features = renderedFeatures(data, "saved-places-layer");
  const [first, neighbour] = [nth(features, 0), nth(features, 1)];
  fake.setRenderedFeatures("saved-places-layer", [first]);
  act(() => fake.emit("mousemove", { point: { x: 20, y: 20 } }));
  expect(pin.mock.calls.at(-1)?.[1]).toBe("Saved point");

  const pinElement = document.createElement("div");
  pinElement.dataset.openmapxPinMarker = "";
  const head = document.createElement("span");
  pinElement.appendChild(head);
  fake.setRenderedFeatures("saved-places-layer", [neighbour]);
  act(() => fake.emit("mousemove", { point: { x: 20, y: 0 }, originalEvent: { target: head } }));
  expect(pin.mock.calls.at(-1)?.[1]).toBe("Saved point");
});

it("registers both hit layers against background clicks and respects owned tool clicks", async () => {
  const { INTERACTIVE_LAYER_IDS } = await import("@/integration-api/map/interactiveLayers");
  const view = render(<SavedPlacesLayer />);
  expect(INTERACTIVE_LAYER_IDS.has("saved-places-layer")).toBe(true);
  expect(INTERACTIVE_LAYER_IDS.has("saved-places-labels")).toBe(true);
  paintMarker();
  useParkingStore.getState().setPicking(true);
  act(() =>
    fake.emit("click", { point: { x: 20, y: 20 }, originalEvent: new MouseEvent("click") }),
  );
  expect(usePlaceStore.getState().selectedPlace).toBeNull();
  view.unmount();
  expect(INTERACTIVE_LAYER_IDS.has("saved-places-layer")).toBe(false);
  expect(INTERACTIVE_LAYER_IDS.has("saved-places-labels")).toBe(false);
});

it("credits saved names only through visible labels", () => {
  vi.useFakeTimers();
  places = [{ ...originalPlaces[0], fieldContributors: { name: fields.name } }];
  const view = render(<SavedPlacesLayer />);
  const data = paintMarker();
  const html = () =>
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((e) => e.fullHtml)
      .join(" ");
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(html()).toBe("");
  fake.setRenderedFeatures("saved-places-labels", renderedFeatures(data, "saved-places-labels"));
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(html()).toContain("Hidden name receipt");
  view.unmount();
});

it("removes list markers and hover pins when the saved panel closes", () => {
  render(<SavedPlacesLayer />);
  paintMarker();
  act(() => fake.emit("mousemove", { point: { x: 20, y: 20 } }));
  act(() => useSidebarStore.getState().closeAll());
  expect(fake.state.sources.has("saved-places-source")).toBe(false);
  expect(pin.mock.calls.at(-1)?.[0]).toBeNull();
});

it("ignores a sprite load that finishes after its list or style is replaced", () => {
  let image: HTMLImageElement | undefined;
  vi.stubGlobal(
    "Image",
    class {
      onload?: () => void;
      constructor() {
        image = this as unknown as HTMLImageElement;
      }
    },
  );
  loadListMarkerImage(fake.map, "stale", "star", () => false);
  image?.onload?.(new Event("load"));
  expect(fake.map.hasImage("stale")).toBe(false);
  vi.unstubAllGlobals();
});

it.each(["saved-places-layer", "saved-places-labels"])(
  "keeps %s clicks out of POI and background handlers",
  (layerId) => {
    render(
      <>
        <MapClickHandler />
        <SavedPlacesLayer />
      </>,
    );
    const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
    fake.setRenderedFeatures(layerId, renderedFeatures(data, layerId));
    fake.state.layers.set("poi-label", { id: "poi-label", type: "symbol" });
    fake.setRenderedFeatures("poi-label", [
      { ...data.features[0], properties: { name: "Underlying POI" } },
    ] as unknown as MapGeoJSONFeature[]);
    expect(
      findStylePoiAtPoint(fake.map, [20, 20], ["poi-label"], INTERACTIVE_LAYER_IDS),
    ).toBeNull();
    act(() =>
      fake.emit("click", {
        point: { x: 20, y: 20 },
        lngLat: { lng: 8, lat: 50 },
        originalEvent: new MouseEvent("click"),
      }),
    );
    expect(usePlaceStore.getState().selectedPlace?.ids.saved).toBe("saved");
    expect(useMapClickStore.getState().clickedLngLat).toBeNull();
    expect(useSidebarStore.getState().activeDetailId).toBe(PANEL.PLACE_CARD);
  },
);

it.each(["osm:node/123", "invalid-place-id", null])(
  "preserves panel identity and field receipts for %s",
  (placeId) => {
    places = [{ ...originalPlaces[0], placeId }];
    render(<SavedPlacesLayer />);
    paintMarker();
    act(() =>
      fake.emit("click", { point: { x: 20, y: 20 }, originalEvent: new MouseEvent("click") }),
    );
    const selected = usePlaceStore.getState().selectedPlace;
    expect(selected?.id).toBe(placeId === "osm:node/123" ? placeId : "saved:saved");
    expect(selected?.fieldContributors?.name).toEqual(fields.name);
    expect(selected?.fieldContributors?.coordinates).toEqual(fields.lat);
    expect(fake.state.filters.get("saved-places-layer")).toEqual(["!=", ["get", "id"], "saved"]);
  },
);

it("replaces the opened list marker image with its complete emoji", () => {
  const images: HTMLImageElement[] = [];
  vi.stubGlobal(
    "Image",
    class {
      onload?: () => void;
      constructor() {
        images.push(this as unknown as HTMLImageElement);
      }
    },
  );
  const pixels = { width: 64, height: 64, data: new Uint8ClampedArray(64 * 64 * 4) };
  const context = { drawImage: vi.fn(), fillText: vi.fn(), getImageData: vi.fn(() => pixels) };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    context as unknown as CanvasRenderingContext2D,
  );
  const addImage = vi.spyOn(fake.map, "addImage");
  places = [originalPlaces[0], { ...originalPlaces[0], id: "second", lng: 9 }];
  const view = render(<SavedPlacesLayer />);
  try {
    const original = fake.state.sources.get("saved-places-source")
      ?.data as GeoJSON.FeatureCollection;
    const originalImage = nth(original.features, 0).properties?.imageId;
    listIcon = "🏕️";
    view.rerender(<SavedPlacesLayer />);
    const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
    const imageId = nth(data.features, 0).properties?.imageId;
    expect(imageId).not.toBe(originalImage);
    expect(data.features).toHaveLength(2);
    expect(data.features.every((feature) => feature.properties?.imageId === imageId)).toBe(true);
    expect(images).toHaveLength(1);
    nth(images, 0).onload?.(new Event("load"));
    expect(context.drawImage).toHaveBeenCalledWith(images[0], 0, 0);
    expect(context.fillText).toHaveBeenCalledWith("🏕️", 32, 34, 40);
    expect(addImage).toHaveBeenCalledWith(imageId, pixels, { pixelRatio: 2 });
  } finally {
    view.unmount();
    vi.unstubAllGlobals();
  }
});

it("deduplicates repeated saved-place marker receipts via featureContributorKey", async () => {
  vi.useFakeTimers();
  const contributors = await import("@openmapx/mobility-core/contributors");
  const parseSpy = vi.spyOn(contributors, "readCapturedContributors");
  places = Array.from({ length: 200 }, (_, i) => ({
    ...originalPlaces[0],
    id: `saved-${i}`,
    lng: 8 + i * 0.001,
  }));
  const view = render(<SavedPlacesLayer />);
  const data = fake.state.sources.get("saved-places-source")?.data as GeoJSON.FeatureCollection;
  fake.setRenderedFeatures("saved-places-layer", renderedFeatures(data, "saved-places-layer"));
  parseSpy.mockClear();
  act(() => {
    fake.emit("render");
    vi.advanceTimersByTime(250);
  });
  expect(parseSpy).toHaveBeenCalledTimes(1);
  expect(
    Object.values(useMapAttributionStore.getState().byLayer)
      .flat()
      .map((entry) => entry.fullHtml)
      .join(" "),
  ).toContain("Acquired coordinate receipt");
  view.unmount();
});
