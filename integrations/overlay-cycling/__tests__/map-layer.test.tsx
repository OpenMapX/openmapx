// @vitest-environment jsdom

import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CYCLING_LAYER_IDS } from "@/integration-api/map/cyclingConfig";
import { layerRegistrations } from "@/integration-api/map/layerStack";
import { act, createFakeMap, type FakeMap, render } from "@/test";

const mapContext = vi.hoisted(() => ({ mapRef: { current: null as FakeMap["map"] | null } }));

vi.mock("@/integration-api/map/MapContext", () => ({
  useMap: () => ({ mapRef: mapContext.mapRef, mapReady: true, styleVersion: 0 }),
}));

import { CyclingLayer, findBasemapSource } from "../map-layer";
import { useCyclingStore } from "../store";

const BASEMAP_LAYERS = [
  { id: "road", type: "line", source: "basemap", "source-layer": "transportation" },
  { id: "poi-label", type: "symbol", source: "basemap", "source-layer": "poi" },
];

const ALL_LAYER_IDS = Object.values(CYCLING_LAYER_IDS);
const { paths, roads, permitted } = CYCLING_LAYER_IDS;

const requireFromMapLibre = createRequire(import.meta.resolve("maplibre-gl/package.json"));
const { featureFilter } = requireFromMapLibre("@maplibre/maplibre-gl-style-spec") as {
  featureFilter: (
    filter: unknown,
    rootKey: string,
  ) => {
    filter: (globals: { zoom: number }, feature: { type: 2; properties: object }) => boolean;
  };
};

let fake: FakeMap;

function setVisible(layerVisible: boolean) {
  act(() => useCyclingStore.setState({ layerVisible }));
}

beforeEach(() => {
  fake = createFakeMap({ baseLayers: BASEMAP_LAYERS as never });
  mapContext.mapRef.current = fake.map;
  useCyclingStore.setState({ panelOpen: true, layerVisible: true, autoEnabled: false });
});

afterEach(() => {
  useCyclingStore.setState({ panelOpen: false, layerVisible: false, autoEnabled: false });
});

describe("CyclingLayer map layers", () => {
  it("draws from the basemap's own vector sources in declared slots", () => {
    render(<CyclingLayer />);

    for (const id of ALL_LAYER_IDS) {
      expect(fake.state.layers.get(id)).toMatchObject({ source: "basemap" });
    }
    expect(fake.state.layers.get(CYCLING_LAYER_IDS.paths)).toMatchObject({
      "source-layer": "transportation",
    });
    expect(fake.state.layers.get(CYCLING_LAYER_IDS.parking)).toMatchObject({
      "source-layer": "poi",
    });
    expect(fake.state.sources.size).toBe(0);
    expect(layerRegistrations()).toEqual(
      expect.arrayContaining([
        { id: CYCLING_LAYER_IDS.paths, slot: "overlay-lines", order: 0 },
        { id: CYCLING_LAYER_IDS.permitted, slot: "overlay-lines", order: 2 },
        { id: CYCLING_LAYER_IDS.parking, slot: "overlay-points", order: 9 },
        { id: CYCLING_LAYER_IDS.shops, slot: "overlay-points", order: 10 },
        { id: CYCLING_LAYER_IDS.labels, slot: "overlay-markers", order: 2 },
      ]),
    );
  });

  it.each([
    ["a cycleway", { class: "path", subclass: "cycleway" }, paths],
    ["a shared path", { class: "path", subclass: "path", bicycle: "designated" }, paths],
    ["a signed footway", { class: "path", subclass: "footway", bicycle: "designated" }, paths],
    ["a signed farm track", { class: "track", bicycle: "designated" }, paths],
    ["a bicycle street", { class: "minor", bicycle: "designated" }, roads],
    ["a road that allows bikes", { class: "secondary", bicycle: "yes" }, permitted],
    [
      "a footway that allows bikes",
      { class: "path", subclass: "footway", bicycle: "yes" },
      permitted,
    ],
    [
      "a cycleway that also allows bikes",
      { class: "path", subclass: "cycleway", bicycle: "yes" },
      paths,
    ],
    ["a footway without bikes", { class: "path", subclass: "footway", bicycle: "no" }, undefined],
    ["a road beside a cycle path", { class: "primary", bicycle: "use_sidepath" }, undefined],
    ["an untagged road", { class: "minor" }, undefined],
  ])("draws %s once, or not at all", (_name, properties, layer) => {
    render(<CyclingLayer />);

    const drawn = [paths, roads, permitted].filter((id) => {
      const { filter } = fake.state.layers.get(id) as { filter: unknown };
      return featureFilter(filter, `layers.${id}.filter`).filter(
        { zoom: 14 },
        { type: 2, properties },
      );
    });
    expect(drawn).toEqual(layer ? [layer] : []);
  });

  it("hides its layers without removing them and shows them again", () => {
    render(<CyclingLayer />);

    setVisible(false);
    for (const id of ALL_LAYER_IDS) {
      expect(fake.state.layers.has(id)).toBe(true);
      expect(fake.state.layout.get(id)?.visibility).toBe("none");
    }

    setVisible(true);
    for (const id of ALL_LAYER_IDS) {
      expect(fake.state.layout.get(id)?.visibility).toBe("visible");
    }
  });

  it("re-adds its layers after a style replacement while visible", () => {
    render(<CyclingLayer />);

    act(() => fake.map.setStyle({} as never));

    for (const id of ALL_LAYER_IDS) expect(fake.state.layers.has(id)).toBe(true);
  });

  it("does not add layers while hidden, including after a style replacement", () => {
    useCyclingStore.setState({ layerVisible: false });
    render(<CyclingLayer />);
    act(() => fake.map.setStyle({} as never));

    for (const id of ALL_LAYER_IDS) expect(fake.state.layers.has(id)).toBe(false);
  });

  it("draws only the layers whose basemap source layer the style has", () => {
    fake = createFakeMap({ baseLayers: [BASEMAP_LAYERS[0]] as never });
    mapContext.mapRef.current = fake.map;
    render(<CyclingLayer />);

    expect(fake.state.layers.has(CYCLING_LAYER_IDS.paths)).toBe(true);
    expect(fake.state.layers.has(CYCLING_LAYER_IDS.parking)).toBe(false);
    expect(fake.state.layers.has(CYCLING_LAYER_IDS.labels)).toBe(false);
  });

  it("finds basemap sources via live StyleLayer lookup without serializing the style", () => {
    const getStyle = vi.fn();
    const layers = new Map<string, Record<string, unknown>>([
      ["bg", { id: "bg", type: "background" }],
      ["road", { id: "road", type: "line", source: "openmaptiles", sourceLayer: "transportation" }],
      ["poi", { id: "poi", type: "symbol", source: "openmaptiles", sourceLayer: "poi" }],
    ]);
    const liveMap = {
      getLayersOrder: () => [...layers.keys()],
      getLayer: (id: string) => layers.get(id),
      getStyle,
    } as unknown as FakeMap["map"];

    expect(findBasemapSource(liveMap, "transportation")).toBe("openmaptiles");
    expect(findBasemapSource(liveMap, "poi")).toBe("openmaptiles");
    expect(findBasemapSource(liveMap, "missing")).toBeNull();
    expect(getStyle).not.toHaveBeenCalled();

    const fakeGetStyle = vi.spyOn(fake.map, "getStyle");
    expect(findBasemapSource(fake.map, "transportation")).toBe("basemap");
    expect(fakeGetStyle).not.toHaveBeenCalled();

    const stubMap = {
      getStyle: () => ({ layers: BASEMAP_LAYERS }),
    } as unknown as FakeMap["map"];
    expect(findBasemapSource(stubMap, "poi")).toBe("basemap");
    expect(findBasemapSource(stubMap, "missing")).toBeNull();
  });
});
