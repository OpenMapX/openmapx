import {
  categoryPlaceToPlace,
  type Place,
  useCategorySearchStore,
  useLayerStore,
  useNavigationStore,
  usePlaceStore,
  useSidebarStore,
} from "@openmapx/core";
import { licensingFromDeclaration } from "@openmapx/mobility-core/licensing";
import { act, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { usePinMarker } from "@/hooks/usePinMarker";
import { createFakeMap, nth } from "@/test";
import { CategoryResultMarkers } from "./CategoryResultMarkers";

const fake = createFakeMap({ styleLoaded: true });
const resolveStop = vi.hoisted(() => vi.fn());
afterEach(() => {
  fake.setRenderedFeatures("transit-stops-layer", []);
  resolveStop.mockReset();
});
const mapRef = { current: fake.map };
let reads = 0;
const result = {
  id: "one",
  name: "One",
  get coordinates() {
    reads++;
    return [8, 50];
  },
};
const reach = { filtered: [result], isTransitCategory: false };
let transitStops:
  | Array<{ id: string; name: string; lat: number; lng: number; modes: string[]; provider: string }>
  | undefined;
vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef, mapReady: true, styleVersion: 0, flyTo: vi.fn() }),
}));
vi.mock("@/lib/useExploreReachResults", () => ({ useExploreReachResults: () => reach }));
vi.mock("@/hooks/usePinMarker", () => ({ usePinMarker: vi.fn() }));
vi.mock("@openmapx/core", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useTransitStops: () => ({ data: transitStops }),
  resolveStopAsPlace: (...args: unknown[]) => resolveStop(...args),
}));

function transitClick(id: string) {
  fake.setRenderedFeatures("transit-stops-layer", [
    {
      type: "Feature",
      geometry: { type: "Point", coordinates: [8, 50] },
      properties: {
        id: `test:${id}`,
        name: id,
        lat: 50,
        lng: 8,
        modes: '["bus"]',
        provider: "test",
        platformCode: "",
        parentStationId: "",
      },
      layer: { id: "transit-stops-layer" },
    } as never,
  ]);
  act(() => fake.emit("click", { point: { x: 0, y: 0 } }));
}

it("keeps the newer map stop when transit resolutions finish out of order", async () => {
  let finishA!: (place: Place) => void;
  let finishB!: (place: Place) => void;
  const requests = [
    new Promise<Place>((resolve) => {
      finishA = resolve;
    }),
    new Promise<Place>((resolve) => {
      finishB = resolve;
    }),
  ];
  resolveStop.mockReset();
  resolveStop.mockImplementation(() => requests.shift());
  fake.map.setStyle({} as never);
  usePlaceStore.getState().setSelectedPlace(null);
  reach.isTransitCategory = true;
  transitStops = [{ id: "stop", name: "Stop", lat: 50, lng: 8, modes: ["bus"], provider: "test" }];
  useCategorySearchStore.setState({ activeCategory: "transit" });
  const view = render(<CategoryResultMarkers />);
  transitClick("A");
  transitClick("B");
  const placeB = categoryPlaceToPlace({ id: "osm:node/2", name: "B", coordinates: [9, 51] });
  await act(async () => {
    finishB(placeB);
  });
  expect(usePlaceStore.getState().selectedPlace?.id).toBe("osm:node/2");
  await act(async () => {
    finishA(categoryPlaceToPlace({ id: "osm:node/1", name: "A", coordinates: [8, 50] }));
  });
  expect(usePlaceStore.getState().selectedPlace).toBe(placeB);
  view.unmount();
  reach.isTransitCategory = false;
  transitStops = undefined;
});

it.each(["dismiss", "unmount"])("does not publish a pending map stop after %s", async (action) => {
  let finish!: (place: Place) => void;
  resolveStop.mockReset().mockReturnValue(
    new Promise<Place>((resolve) => {
      finish = resolve;
    }),
  );
  fake.map.setStyle({} as never);
  usePlaceStore.getState().setSelectedPlace(null);
  useSidebarStore.setState({ activeSidebarId: null, activeDetailId: null });
  const view = render(<CategoryResultMarkers />);
  transitClick("A");
  if (action === "dismiss")
    act(() => {
      usePlaceStore.getState().setSelectedPlace(null);
      useSidebarStore.getState().closeAll();
    });
  else view.unmount();
  const selected = usePlaceStore.getState().selectedPlace;
  const { activeSidebarId, activeDetailId } = useSidebarStore.getState();
  await act(async () => {
    finish(categoryPlaceToPlace({ id: "osm:node/1", name: "A", coordinates: [8, 50] }));
  });
  expect(usePlaceStore.getState().selectedPlace).toBe(selected);
  expect(useSidebarStore.getState()).toMatchObject({ activeSidebarId, activeDetailId });
  view.unmount();
});

it("keeps brand-enriched data on unrelated events, reloads logos after a style replacement and drops unwanted ones", async () => {
  const OriginalImage = globalThis.Image;
  const images: Array<{ onload: (() => void) | null; src: string }> = [];
  globalThis.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    src = "";
    constructor() {
      images.push(this);
    }
  } as unknown as typeof Image;
  const oldResults = reach.filtered;
  try {
    fake.map.setStyle({} as never);
    const { apiClient } = await import("@openmapx/core");
    const { loadBrandMarkerImage, loadedBrandMarkerContributors } = await import(
      "./CategoryResultMarkers"
    );
    const photo = {
      logoFile: "Logo.svg",
      url: "https://upload.wikimedia.org/wikipedia/commons/a/ab/Logo.svg",
      source: "wikimedia-commons",
      author: "Logo creator",
      licensing: licensingFromDeclaration(
        "CC BY 4.0",
        "https://creativecommons.org/licenses/by/4.0/",
      ),
      pageUrl: "https://commons.wikimedia.org/wiki/File:Logo.svg",
      contributors: [
        {
          sourceId: "wikimedia-commons",
          name: "Logo Commons credit",
          attributionText: "Required logo artist",
          url: "https://commons.wikimedia.org/wiki/File:Logo.svg",
        },
      ],
    };
    vi.spyOn(apiClient, "get").mockImplementation(async (url) =>
      String(url).endsWith("logo-attribution")
        ? photo
        : {
            logoFile: "Logo.svg",
            fieldContributors: {
              logoFile: [{ sourceId: "name-suggestion-index", name: "NSI logo selection" }],
            },
          },
    );
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Blob(["logo"])));
    const loaded = loadBrandMarkerImage(fake.map, "Q1");
    await waitFor(() => expect(images.length).toBeGreaterThan(0));
    images.at(-1)?.onload?.();
    expect(await loaded).toBe(true);
    const loadedReceipts = loadedBrandMarkerContributors(fake.map, "Q1");
    expect(loadedReceipts.map((receipt) => receipt.name)).toEqual([
      "NSI logo selection",
      "Logo Commons credit",
    ]);
    loadedReceipts.length = 0;
    expect(nth(loadedBrandMarkerContributors(fake.map, "Q1"), 0).name).toBe("NSI logo selection");

    reach.filtered = [
      {
        id: "brand",
        name: "Brand",
        get coordinates() {
          reads++;
          return [8, 50];
        },
        osmTags: { "brand:wikidata": "Q1" },
      } as typeof result,
    ];
    useCategorySearchStore.setState({ activeCategory: "restaurant" });
    const view = render(<CategoryResultMarkers />);
    await act(async () => {});
    const data = () =>
      fake.state.sources.get("category-results-source")?.data as GeoJSON.FeatureCollection;
    expect(nth(data().features, 0).properties?.imageId).toBe("brand-marker-Q1");
    expect(nth(data().features, 0).properties?._mapMarkerAttributions).toContain(
      "Required logo artist",
    );
    expect(nth(data().features, 0).properties?._mapMarkerAttributions).toContain(
      "NSI logo selection",
    );
    expect(nth(data().features, 0).properties?._mapLabelAttributions).not.toContain(
      "Required logo artist",
    );
    const uploads = fake.state.counts.setData.get("category-results-source");
    const coordinateReads = reads;
    await act(async () => {
      for (let i = 0; i < 100; i++) fake.emit("styledata");
    });
    expect(fake.state.counts.setData.get("category-results-source")).toBe(uploads);
    expect(reads).toBe(coordinateReads);
    expect(nth(data().features, 0).properties?.imageId).toBe("brand-marker-Q1");
    act(() => {
      fake.map.setStyle({} as never);
    });
    expect(loadedBrandMarkerContributors(fake.map, "Q1")).toEqual([]);
    fake.state.styleLoaded = false;
    // The layers come back inside the style change, and the logo loads again.
    expect(fake.state.layers.has("category-results-layer")).toBe(true);
    // Resolve this style's optional logo while an unrelated source stays pending.
    await waitFor(() =>
      expect(
        images.slice(1).some((image) => decodeURIComponent(image.src).includes("<image ")),
      ).toBe(true),
    );
    await act(async () => {
      for (const image of images.slice(1)) image.onload?.();
    });
    expect(fake.map.hasImage("brand-marker-Q1")).toBe(true);
    expect(nth(data().features, 0).properties?.imageId).toBe("brand-marker-Q1");
    expect(nth(data().features, 0).properties?._mapMarkerAttributions).toContain(
      "Required logo artist",
    );
    // A logo still loading when the results change to ones without that brand
    // never reaches the map.
    const pendingFrom = images.length;
    act(() => {
      fake.map.setStyle({} as never);
    });
    await waitFor(() =>
      expect(
        images
          .slice(pendingFrom)
          .some((image) => decodeURIComponent(image.src).includes("<image ")),
      ).toBe(true),
    );
    reach.filtered = [{ id: "new", name: "New", coordinates: [9, 51] }];
    view.rerender(<CategoryResultMarkers />);
    await act(async () => {
      for (const img of images.slice(pendingFrom)) img.onload?.();
    });
    expect(fake.map.hasImage("brand-marker-Q1")).toBe(false);
    expect(nth(data().features, 0).properties?.id).toBe("new");
    view.unmount();
  } finally {
    globalThis.Image = OriginalImage;
    reach.filtered = oldResults;
    fake.state.styleLoaded = true;
    vi.restoreAllMocks();
  }
});

it.each([false, true])(
  "draws its layers at once and retries a failed marker image with the next style (transit=%s)",
  async (transit) => {
    const OriginalImage = globalThis.Image;
    const images: Array<{ onload: (() => void) | null; onerror: (() => void) | null }> = [];
    globalThis.Image = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        images.push(this);
      }
    } as unknown as typeof Image;
    reach.isTransitCategory = transit;
    transitStops = transit
      ? [{ id: "stop", name: "Stop", lat: 50, lng: 8, modes: ["bus"], provider: "test" }]
      : undefined;
    const sourceId = transit ? "transit-stops-source" : "category-results-source";
    const layerId = transit ? "transit-stops-layer" : "category-results-layer";
    const imageId = transit ? "transit-marker-bus" : "category-marker-restaurant";
    let view: ReturnType<typeof render> | undefined;
    try {
      fake.map.setStyle({} as never);
      useCategorySearchStore.setState({ activeCategory: "restaurant" });
      view = render(<CategoryResultMarkers />);
      expect(fake.map.getSource(sourceId)).toBeDefined();
      expect(fake.map.getLayer(layerId)).toBeDefined();
      await act(async () => {
        nth(images, 0).onerror?.();
      });
      expect(fake.map.hasImage(imageId)).toBe(false);
      const attempts = images.length;
      act(() => fake.map.setStyle({} as never));
      expect(images.length).toBe(attempts + 1);
      await act(async () => {
        images.at(-1)?.onload?.();
      });
      expect(fake.map.hasImage(imageId)).toBe(true);
      expect(fake.map.getLayer(layerId)).toBeDefined();
    } finally {
      view?.unmount();
      globalThis.Image = OriginalImage;
      reach.isTransitCategory = false;
      transitStops = undefined;
    }
  },
);

it("keeps every result in the source while small icons and names yield to collisions", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  reach.filtered = [
    { id: "one", name: "One", coordinates: [8, 50] },
    { id: "two", name: "Two", coordinates: [8.001, 50] },
  ];
  useCategorySearchStore.setState({ activeCategory: "restaurant", hoveredCategoryPlaceId: null });
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});

  const data = fake.state.sources.get("category-results-source")?.data as GeoJSON.FeatureCollection;
  expect(data.features.map((feature) => feature.properties?.id)).toEqual(["one", "two"]);
  const icon = fake.state.layers.get("category-results-layer") as {
    layout: Record<string, unknown>;
  };
  const label = fake.state.layers.get("category-results-labels") as {
    minzoom: number;
    layout: Record<string, unknown>;
  };
  expect(icon.layout["icon-size"]).toEqual([
    "interpolate",
    ["linear"],
    ["zoom"],
    10,
    0.45,
    14,
    0.6,
    17,
    0.85,
  ]);
  expect(icon.layout["icon-allow-overlap"]).toBe(false);
  expect(icon.layout["icon-ignore-placement"]).toBe(false);
  expect(label.minzoom).toBe(15);
  expect(label.layout["text-allow-overlap"]).toBe(false);
  expect(label.layout["text-ignore-placement"]).toBe(false);
  view.unmount();
  reach.filtered = [result];
});

it("keeps the selected result out of the ordinary layers through hover and style replacement", async () => {
  const OriginalImage = globalThis.Image;
  const images: Array<{ onload: (() => void) | null }> = [];
  globalThis.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    src = "";
    constructor() {
      images.push(this);
    }
  } as unknown as typeof Image;
  let view: ReturnType<typeof render> | undefined;
  try {
    fake.map.setStyle({} as never);
    fake.map.addImage("category-marker-restaurant", {} as never);
    const places = [
      { id: "osm:node/1", name: "One", coordinates: [8, 50] as [number, number] },
      { id: "osm:node/2", name: "Two", coordinates: [8.001, 50] as [number, number] },
    ];
    reach.filtered = places;
    useCategorySearchStore.setState({ activeCategory: "restaurant", hoveredCategoryPlaceId: null });
    usePlaceStore.setState({ selectedPlace: categoryPlaceToPlace(nth(places, 0)) });
    view = render(<CategoryResultMarkers />);
    await act(async () => {});

    const filter = ["!=", ["get", "id"], "osm:node/1"];
    const labelOpacity = () => fake.map.getPaintProperty("category-results-labels", "text-opacity");
    const hiddenLabel = (id: string) => ["case", ["==", ["get", "id"], id], 0, 1];
    expect(fake.state.filters.get("category-results-layer")).toEqual(filter);
    expect(fake.state.filters.get("category-results-labels")).toEqual(filter);
    expect(labelOpacity()).toEqual(hiddenLabel(""));
    const uploads = fake.state.counts.setData.get("category-results-source") ?? 0;
    act(() => useCategorySearchStore.getState().setHoveredCategoryPlaceId("osm:node/2"));
    // The hovered marker stays rendered under the hover pin; only its label hides.
    expect(fake.state.filters.get("category-results-layer")).toEqual(filter);
    expect(fake.state.filters.get("category-results-labels")).toEqual(filter);
    expect(labelOpacity()).toEqual(hiddenLabel("osm:node/2"));
    expect(fake.state.counts.setData.get("category-results-source") ?? 0).toBe(uploads);
    act(() => fake.map.setStyle({} as never));
    await act(async () => images.at(-1)?.onload?.());
    expect(fake.state.filters.get("category-results-layer")).toEqual(filter);
    expect(labelOpacity()).toEqual(hiddenLabel("osm:node/2"));
    act(() => useCategorySearchStore.getState().setHoveredCategoryPlaceId(null));
    expect(labelOpacity()).toEqual(hiddenLabel(""));
  } finally {
    view?.unmount();
    usePlaceStore.setState({ selectedPlace: null });
    reach.filtered = [result];
    globalThis.Image = OriginalImage;
  }
});

it.each([
  { mode: "category", transit: false, cached: false, imageId: "category-marker-hotels" },
  { mode: "category", transit: false, cached: true, imageId: "category-marker-hotels" },
  { mode: "text", transit: false, cached: false, imageId: "category-marker-text" },
  { mode: "category", transit: true, cached: false, imageId: "transit-marker-bus" },
] as const)(
  "installs $mode markers while sources remain pending (transit=$transit cached=$cached)",
  async ({ mode, transit, cached, imageId }) => {
    const OriginalImage = globalThis.Image;
    const images: Array<{ onload: (() => void) | null }> = [];
    globalThis.Image = class {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      src = "";
      constructor() {
        images.push(this);
      }
    } as unknown as typeof Image;
    let view: ReturnType<typeof render> | undefined;
    const layerId = transit ? "transit-stops-layer" : "category-results-layer";
    const sourceId = transit ? "transit-stops-source" : "category-results-source";
    try {
      fake.map.setStyle({} as never);
      // A parsed stylesheet is writable even while this or another source loads.
      fake.state.styleLoaded = false;
      if (cached) fake.map.addImage(imageId, {} as never);
      reach.isTransitCategory = transit;
      transitStops = transit
        ? [{ id: "stop", name: "Stop", lat: 50, lng: 8, modes: ["bus"], provider: "test" }]
        : undefined;
      useCategorySearchStore.setState({ activeCategory: "hotels", mode, textQuery: "Hotels" });
      view = render(<CategoryResultMarkers />);
      expect(fake.map.getSource(sourceId)).toBeDefined();
      await act(async () => {
        for (const image of images) image.onload?.();
      });
      // No source-ready, idle or artificial styledata event is needed.
      expect(fake.map.hasImage(imageId)).toBe(true);
      expect(fake.map.getLayer(layerId)).toBeDefined();
      expect(
        fake.map.getLayer(transit ? "transit-stops-labels" : "category-results-labels"),
      ).toBeDefined();
      expect(fake.map.isStyleLoaded()).toBe(false);
    } finally {
      view?.unmount();
      fake.state.styleLoaded = true;
      reach.isTransitCategory = false;
      transitStops = undefined;
      useCategorySearchStore.setState({ mode: "category", textQuery: "" });
      globalThis.Image = OriginalImage;
    }
  },
);

it("opens full result details from focused and ordinary markers", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-cafes", {} as never);
  const place = {
    id: "osm:node/51",
    name: "Cafe",
    coordinates: [8, 50] as [number, number],
    osmTags: { wheelchair: "yes" },
    provenance: [{ sourceId: "osm", dataset: "OpenStreetMap" }],
  };
  reach.filtered = [place];
  useCategorySearchStore.setState({ activeCategory: "cafes", hoveredCategoryPlaceId: place.id });
  usePlaceStore.setState({ selectedPlace: null });
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});

  const pinHook = usePinMarker as unknown as ReturnType<typeof vi.fn>;
  const onPinClick = pinHook.mock.calls.at(-1)?.[4] as (() => void) | undefined;
  expect(onPinClick).toBeTypeOf("function");
  act(() => onPinClick?.());
  expect(usePlaceStore.getState().selectedPlace).toMatchObject({
    id: place.id,
    osmTags: place.osmTags,
    provenance: place.provenance,
  });
  act(() => usePlaceStore.setState({ selectedPlace: null }));
  fake.setRenderedFeatures("category-results-layer", [
    { properties: { id: place.id }, layer: { id: "category-results-layer" } } as never,
  ]);
  act(() => fake.emit("click", { point: { x: 0, y: 0 } }));
  expect(usePlaceStore.getState().selectedPlace).toMatchObject({
    id: place.id,
    osmTags: place.osmTags,
    provenance: place.provenance,
  });
  view.unmount();
  reach.filtered = [result];
  usePlaceStore.setState({ selectedPlace: null });
});

it("keeps hover while the pointer crosses a focused pin and clears it after leaving", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  reach.filtered = [{ id: "osm:node/1", name: "One", coordinates: [8, 50] }];
  useCategorySearchStore.setState({
    activeCategory: "restaurant",
    hoveredCategoryPlaceId: "osm:node/1",
  });
  fake.state.projectedPoint = { x: 30, y: 30 };
  fake.setRenderedFeatures("category-results-layer", []);
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});
  act(() => fake.emit("mousemove", { point: { x: 30, y: 14 } }));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBe("osm:node/1");
  act(() => fake.emit("mousemove", { point: { x: 100, y: 100 } }));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBeNull();
  view.unmount();
  reach.filtered = [result];
});

it("opens and hovers a visible name when its icon did not place", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  const place = {
    id: "osm:node/90",
    name: "Visible label",
    coordinates: [8, 50] as [number, number],
    osmTags: { wheelchair: "yes" },
  };
  reach.filtered = [place];
  usePlaceStore.setState({ selectedPlace: null });
  useCategorySearchStore.setState({ activeCategory: "restaurant", hoveredCategoryPlaceId: null });
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});
  fake.setRenderedFeatures("category-results-layer", []);
  fake.setRenderedFeatures("category-results-labels", [
    { properties: { id: place.id }, layer: { id: "category-results-labels" } } as never,
  ]);

  act(() => fake.emit("mousemove", { point: { x: 100, y: 100 } }));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBe(place.id);
  act(() => fake.emit("click", { point: { x: 100, y: 100 } }));
  expect(usePlaceStore.getState().selectedPlace).toMatchObject({
    id: place.id,
    osmTags: place.osmTags,
  });
  view.unmount();
  reach.filtered = [result];
  usePlaceStore.setState({ selectedPlace: null });
});

it("keeps hover over the focused name outside the pin symbol", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  reach.filtered = [{ id: "osm:node/1", name: "Long focused label", coordinates: [8, 50] }];
  useCategorySearchStore.setState({
    activeCategory: "restaurant",
    hoveredCategoryPlaceId: "osm:node/1",
  });
  fake.setRenderedFeatures("category-results-layer", []);
  fake.setRenderedFeatures("category-results-labels", []);
  const marker = document.createElement("div");
  marker.dataset.openmapxPinMarker = "";
  const name = document.createElement("span");
  marker.appendChild(name);
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});

  act(() => fake.emit("mousemove", { point: { x: 150, y: 14 }, originalEvent: { target: name } }));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBe("osm:node/1");
  act(() => fake.emit("mousemove", { point: { x: 150, y: 14 } }));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBeNull();
  view.unmount();
  reach.filtered = [result];
});

it("keeps hover on the pinned result while the pointer is on the pin over a neighbour", async () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  reach.filtered = [
    { id: "osm:node/1", name: "One", coordinates: [8, 50] },
    { id: "osm:node/2", name: "Two", coordinates: [8, 50.0001] },
  ];
  useCategorySearchStore.setState({
    activeCategory: "restaurant",
    hoveredCategoryPlaceId: "osm:node/1",
  });
  const pinElement = document.createElement("div");
  pinElement.dataset.openmapxPinMarker = "";
  const head = document.createElement("span");
  pinElement.appendChild(head);
  const view = render(<CategoryResultMarkers />);
  await act(async () => {});
  fake.setRenderedFeatures("category-results-layer", [
    { properties: { id: "osm:node/2" }, layer: { id: "category-results-layer" } } as never,
  ]);

  act(() => fake.emit("mousemove", { point: { x: 30, y: 14 }, originalEvent: { target: head } }));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBe("osm:node/1");
  act(() => fake.emit("mousemove", { point: { x: 30, y: 14 } }));
  await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  expect(useCategorySearchStore.getState().hoveredCategoryPlaceId).toBe("osm:node/2");
  view.unmount();
  reach.filtered = [result];
});

it("does not register a stale marker image after the category changes", async () => {
  const OriginalImage = globalThis.Image;
  const images: Array<{ onload: (() => void) | null }> = [];
  globalThis.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    src = "";
    constructor() {
      images.push(this);
    }
  } as unknown as typeof Image;
  let view: ReturnType<typeof render> | undefined;
  try {
    fake.map.setStyle({} as never);
    useCategorySearchStore.setState({ activeCategory: "restaurant" });
    view = render(<CategoryResultMarkers />);
    act(() => useCategorySearchStore.setState({ activeCategory: "cafes" }));
    await act(async () => nth(images, 0).onload?.());
    expect(fake.map.hasImage("category-marker-restaurant")).toBe(false);
    await act(async () => images.at(-1)?.onload?.());
    expect(fake.map.hasImage("category-marker-cafes")).toBe(true);
  } finally {
    view?.unmount();
    globalThis.Image = OriginalImage;
  }
});

it("credits only the actually placed marker and label fields, keeping cached receipts", async () => {
  vi.useFakeTimers();
  const { useMapAttributionStore } = await import("@/integration-api/overlay/mapAttributionStore");
  const old = reach.filtered;
  const geometry = { sourceId: "geometry", name: "Geometry notice" };
  const label = { sourceId: "label", name: "Label notice" };
  const contact = { sourceId: "contact", name: "Hidden phone notice" };
  let view: ReturnType<typeof render> | undefined;
  try {
    fake.map.setStyle({} as never);
    fake.state.zoom = 14;
    fake.map.addImage("category-marker-restaurant", {} as never);
    useMapAttributionStore.setState({ byLayer: {} });
    useCategorySearchStore.setState({ activeCategory: "restaurant", hoveredCategoryPlaceId: null });
    reach.isTransitCategory = false;
    reach.filtered = [
      {
        id: "receipt",
        name: "Name",
        coordinates: [8, 50],
        phone: "123",
        contributors: [geometry, label, contact],
        fieldContributors: {
          coordinates: [geometry],
          name: [label],
          phone: [contact],
          category: [],
        },
      } as typeof result,
    ];
    view = render(<CategoryResultMarkers />);
    await act(async () => {});
    const data = fake.state.sources.get("category-results-source")
      ?.data as GeoJSON.FeatureCollection;
    fake.setRenderedFeatures("category-results-layer", [
      {
        ...data.features[0],
        layer: {
          id: "category-results-layer",
          type: "symbol",
          layout: { "icon-image": "category-marker-restaurant", "icon-size": 0.6 },
        },
      } as never,
    ]);
    fake.setRenderedFeatures("category-results-labels", [
      {
        ...data.features[0],
        layer: {
          id: "category-results-labels",
          type: "symbol",
          layout: { "text-field": "Name", "text-size": 11 },
        },
      } as never,
    ]);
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
    expect(html()).toContain("Geometry notice");
    expect(html()).not.toContain("Label notice");
    expect(html()).not.toContain("Hidden phone notice");
    geometry.name = "Changed catalogue";
    fake.state.styleLoaded = false;
    fake.state.zoom = 16;
    fake.setRenderedFeatures("category-results-layer", []);
    flush();
    expect(html()).toContain("Geometry notice");
    expect(html()).toContain("Label notice");
    expect(html()).not.toContain("Changed catalogue");
    fake.setRenderedFeatures("category-results-labels", []);
    flush();
    expect(html()).toBe("");
  } finally {
    view?.unmount();
    reach.filtered = old;
    vi.useRealTimers();
  }
});

it("dims distant category names by projected position without re-uploading results or touching pins", () => {
  fake.map.setStyle({} as never);
  fake.map.addImage("category-marker-restaurant", {} as never);
  fake.state.pitch = 60;
  fake.state.zoom = 16;
  useLayerStore.setState({ globeView: false, activeLayer: "default" });
  useNavigationStore.setState({ status: "idle" });
  useCategorySearchStore.setState({ activeCategory: "restaurant", hoveredCategoryPlaceId: null });
  const places = [
    { id: "near", name: "Near", coordinates: [1, 50] },
    { id: "far", name: "Far", coordinates: [2, 50] },
    { id: "accessible", name: "Accessible", coordinates: [3, 50], osmTags: { wheelchair: "yes" } },
  ];
  reach.filtered = places;
  const project = vi
    .spyOn(fake.map, "project")
    .mockImplementation(
      (point) =>
        ({ x: 200, y: Array.isArray(point) && point[0] === 1 ? 600 : 80 }) as ReturnType<
          typeof fake.map.project
        >,
    );
  const write = vi.spyOn(fake.map, "setFeatureState");
  const clear = vi.spyOn(fake.map, "removeFeatureState");
  const view = render(<CategoryResultMarkers />);
  try {
    const target = { source: "category-results-source", id: 1 };
    expect(fake.state.sources.get(target.source)?.generateId).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(target, { "openmapx-label-opacity": expect.any(Number) });
    expect(write.mock.calls[0]?.[1]["openmapx-label-opacity"]).toBeLessThan(1);
    expect(fake.map.getPaintProperty("category-results-layer", "icon-opacity")).toBeUndefined();
    const opacity = () => fake.map.getPaintProperty("category-results-labels", "text-opacity");
    expect(opacity()).toContainEqual(["number", ["feature-state", "openmapx-label-opacity"], 1]);
    const uploads = fake.state.counts.setData.get(target.source);
    const changes = fake.state.counts.setPaintProperty.get("category-results-labels");
    project.mockClear();
    act(() => {
      fake.emit("move");
      fake.emit("render");
      fake.emit("idle");
    });
    expect(project).not.toHaveBeenCalled();
    act(() => fake.emit("moveend"));
    expect(write).toHaveBeenCalledTimes(1);
    project.mockReturnValue({ x: 200, y: 500 } as ReturnType<typeof fake.map.project>);
    act(() => fake.emit("moveend"));
    expect(clear).toHaveBeenCalledWith(target, "openmapx-label-opacity");
    expect(fake.state.counts.setData.get(target.source)).toBe(uploads);
    expect(fake.state.counts.setPaintProperty.get("category-results-labels")).toBe(changes);
    project.mockReturnValue({ x: 200, y: 80 } as ReturnType<typeof fake.map.project>);
    act(() => {
      fake.map.setStyle({} as never);
    });
    expect(write).toHaveBeenCalledTimes(3);
    act(() => useNavigationStore.setState({ status: "navigating" }));
    expect(opacity()).toEqual(["case", ["==", ["get", "id"], ""], 0, 1]);
    project.mockClear();
    act(() => fake.emit("moveend"));
    expect(project).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    fake.state.pitch = 0;
    fake.state.zoom = 10;
    useNavigationStore.setState({ status: "idle" });
    reach.filtered = [result];
    project.mockRestore();
    write.mockRestore();
    clear.mockRestore();
  }
});

it("coalesces concurrent brand logo loads into a single GeoJSON upload and ignores late unmounted loads", async () => {
  const OriginalImage = globalThis.Image;
  const images: Array<{ onload: (() => void) | null; onerror: (() => void) | null; src: string }> =
    [];
  globalThis.Image = class {
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    src = "";
    constructor() {
      images.push(this);
    }
  } as unknown as typeof Image;
  const oldResults = reach.filtered;
  let view: ReturnType<typeof render> | undefined;
  try {
    fake.map.setStyle({} as never);
    fake.map.addImage("category-marker-supermarket", {} as never);
    const { apiClient } = await import("@openmapx/core");
    vi.spyOn(apiClient, "get").mockImplementation(async (url) => {
      const match = /Q(\d+)/.exec(String(url));
      const num = match?.[1] ?? "0";
      if (String(url).endsWith("logo-attribution")) {
        return {
          logoFile: `Logo${num}.svg`,
          url: `https://upload.wikimedia.org/wikipedia/commons/a/ab/Logo${num}.svg`,
          source: "wikimedia-commons",
          author: `Creator ${num}`,
          licensing: licensingFromDeclaration(
            "CC BY 4.0",
            "https://creativecommons.org/licenses/by/4.0/",
          ),
          pageUrl: `https://commons.wikimedia.org/wiki/File:Logo${num}.svg`,
          contributors: [
            {
              sourceId: "wikimedia-commons",
              name: `Commons ${num}`,
              attributionText: `Artist ${num}`,
              url: `https://commons.wikimedia.org/wiki/File:Logo${num}.svg`,
            },
          ],
        };
      }
      return {
        logoFile: `Logo${num}.svg`,
        fieldContributors: {
          logoFile: [{ sourceId: "name-suggestion-index", name: `NSI ${num}` }],
        },
      };
    });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Blob(["logo"])));

    const brandCount = 30;
    reach.filtered = Array.from({ length: brandCount * 2 }, (_, i) => ({
      id: `shop-${i}`,
      name: `Shop ${i}`,
      coordinates: [8 + i * 0.001, 50] as [number, number],
      osmTags: { "brand:wikidata": `Q${1000 + (i % brandCount)}` },
    }));
    useCategorySearchStore.setState({
      activeCategory: "supermarket",
      hoveredCategoryPlaceId: null,
    });
    view = render(<CategoryResultMarkers />);
    await waitFor(() =>
      expect(images.filter((img) => decodeURIComponent(img.src).includes("<image ")).length).toBe(
        brandCount,
      ),
    );
    const uploadsBefore = fake.state.counts.setData.get("category-results-source") ?? 0;
    await act(async () => {
      for (const img of images) {
        if (decodeURIComponent(img.src).includes("<image ")) img.onload?.();
      }
    });
    const uploadsAfter = fake.state.counts.setData.get("category-results-source") ?? 0;
    expect(uploadsAfter - uploadsBefore).toBe(1);
    const data = fake.state.sources.get("category-results-source")
      ?.data as GeoJSON.FeatureCollection;
    const brandedFeatures = data.features.filter((feature) =>
      String(feature.properties?.imageId ?? "").startsWith("brand-marker-Q"),
    );
    expect(brandedFeatures).toHaveLength(brandCount * 2);

    // Unmounting before a pending microtask flush must not fail or update state.
    const pendingFrom = images.length;
    act(() => fake.map.setStyle({} as never));
    await waitFor(() =>
      expect(
        images.slice(pendingFrom).filter((img) => decodeURIComponent(img.src).includes("<image "))
          .length,
      ).toBe(brandCount),
    );
    const beforeUnmount = images.slice(pendingFrom);
    for (const img of beforeUnmount) {
      if (decodeURIComponent(img.src).includes("<image ")) img.onload?.();
    }
    view.unmount();
    view = undefined;
    await act(async () => {});
  } finally {
    view?.unmount();
    globalThis.Image = OriginalImage;
    reach.filtered = oldResults;
    vi.restoreAllMocks();
  }
});
