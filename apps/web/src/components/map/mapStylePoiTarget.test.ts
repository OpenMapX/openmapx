import type { MapGeoJSONFeature, Map as MaplibreMap, PointLike } from "maplibre-gl";
import { describe, expect, it, vi } from "vitest";
import { createFakeMap } from "@/test";
import {
  filterWithoutFeature,
  findStylePoiAtPoint,
  findStylePoiFeatureId,
  getStylePoiLayerIds,
} from "./mapStylePoiTarget";

const point = { x: 12, y: 24 } as unknown as PointLike;

function pointFeature(
  properties: Record<string, unknown>,
  options: { id?: string | number; coordinates?: [number, number] } = {},
): MapGeoJSONFeature {
  return {
    type: "Feature",
    id: options.id,
    geometry: { type: "Point", coordinates: options.coordinates ?? [-77.02573, 38.88859] },
    properties,
    layer: { id: "poi-label", type: "symbol" },
    source: "openmaptiles",
    sourceLayer: "poi",
    state: {},
  } as unknown as MapGeoJSONFeature;
}

function makeHitMap(featuresByLayer: Record<string, MapGeoJSONFeature[]>) {
  return {
    getLayer: (id: string) => (featuresByLayer[id] ? { id } : undefined),
    queryRenderedFeatures: (_point: unknown, options: { layers?: string[] }) =>
      options.layers?.flatMap((id) => featuresByLayer[id] ?? []) ?? [],
  } as unknown as MaplibreMap;
}

describe("mapStylePoiTarget", () => {
  it("keeps underscore translations consistent between the label and clicked place", () => {
    const map = makeHitMap({
      "poi-label": [
        pointFeature({ name: "Kölner Dom", name_en: "Cologne Cathedral" }, { id: 45320222 }),
      ],
    });
    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set(), "en")).toMatchObject({
      name: "Cologne Cathedral",
      featureId: "45320222",
    });
  });

  it("prefers name:latin over server-filled non-Latin underscore fallbacks and resolves regional locales", () => {
    const map = makeHitMap({
      "poi-label": [
        pointFeature({ name: "琴浦町", "name:latin": "Kotoura", name_de: "琴浦町" }, { id: 99 }),
      ],
    });
    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set(), "de-AT")).toMatchObject({
      name: "Kotoura",
      featureId: "99",
    });
  });
  it("discovers only basemap POI symbol layers", () => {
    const map = {
      getStyle: () => ({
        layers: [
          { id: "poi-label", type: "symbol", "source-layer": "poi" },
          { id: "road-label", type: "symbol", "source-layer": "transportation_name" },
          { id: "poi-circle", type: "circle", "source-layer": "poi" },
          { id: "category-results-labels", type: "symbol", "source-layer": "poi" },
          { id: "poi-transit-stop-labels", type: "symbol", source: "transit-stop-labels" },
        ],
      }),
    } as unknown as MaplibreMap;

    // The stop labels re-publish basemap stops, so a click on a name opens the stop.
    expect(getStylePoiLayerIds(map)).toEqual(["poi-label", "poi-transit-stop-labels"]);
  });

  it("discovers POI layers via live StyleLayer lookup and fakeMap without calling getStyle", () => {
    const liveLayers = new Map<string, Record<string, unknown>>([
      [
        "poi-label",
        { id: "poi-label", type: "symbol", source: "openmaptiles", sourceLayer: "poi" },
      ],
      [
        "road-label",
        {
          id: "road-label",
          type: "symbol",
          source: "openmaptiles",
          sourceLayer: "transportation_name",
        },
      ],
      [
        "poi-circle",
        { id: "poi-circle", type: "circle", source: "openmaptiles", sourceLayer: "poi" },
      ],
      [
        "category-results-labels",
        { id: "category-results-labels", type: "symbol", source: "cat", sourceLayer: "poi" },
      ],
      [
        "poi-transit-stop-labels",
        { id: "poi-transit-stop-labels", type: "symbol", source: "stops" },
      ],
    ]);
    const getStyle = vi.fn();
    const liveMap = {
      getLayersOrder: () => [...liveLayers.keys()],
      getLayer: (id: string) => liveLayers.get(id),
      getStyle,
    } as unknown as MaplibreMap;

    expect(getStylePoiLayerIds(liveMap)).toEqual(["poi-label", "poi-transit-stop-labels"]);
    expect(getStyle).not.toHaveBeenCalled();

    const emptyLiveMap = {
      getLayersOrder: () => [],
      getLayer: () => undefined,
      getStyle,
    } as unknown as MaplibreMap;
    expect(getStylePoiLayerIds(emptyLiveMap)).toEqual([]);
    expect(getStyle).not.toHaveBeenCalled();

    const fake = createFakeMap({
      baseLayers: [
        { id: "poi-label", type: "symbol", source: "openmaptiles", "source-layer": "poi" } as never,
        { id: "poi-transit-stop-labels", type: "symbol", source: "stops" } as never,
      ],
    });
    const fakeGetStyle = vi.spyOn(fake.map, "getStyle");
    expect(getStylePoiLayerIds(fake.map)).toEqual(["poi-label", "poi-transit-stop-labels"]);
    expect(fakeGetStyle).not.toHaveBeenCalled();
  });

  it("maps the top named point to the shared target shape", () => {
    const feature = pointFeature(
      { name: "Smithsonian Institution Building", class: "culture", subclass: "museum" },
      { id: 42 },
    );
    const map = makeHitMap({ "poi-label": [feature] });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toEqual({
      featureId: "42",
      name: "Smithsonian Institution Building",
      coordinates: [-77.02573, 38.88859],
      category: "museum",
      rawCategory: "culture/museum",
    });
  });

  it("returns null when an interactive overlay is hit", () => {
    const map = makeHitMap({
      "poi-label": [pointFeature({ name: "Smithsonian" })],
      "category-results-layer": [pointFeature({ name: "Result" })],
    });

    expect(
      findStylePoiAtPoint(map, point, ["poi-label"], new Set(["category-results-layer"])),
    ).toBeNull();
  });

  it("does not treat a POI layer as an overlay", () => {
    const map = makeHitMap({ "poi-label": [pointFeature({ name: "Smithsonian" })] });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set(["poi-label"]))).toMatchObject({
      name: "Smithsonian",
    });
  });

  it("takes the label's localized name over the local one", () => {
    const map = makeHitMap({
      "poi-label": [
        pointFeature({ name: "Berliner Fernsehturm", "name:en": "Fernsehturm Berlin" }),
      ],
    });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set(), "en")).toMatchObject({
      name: "Fernsehturm Berlin",
    });
    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set(), "fr")).toMatchObject({
      name: "Berliner Fernsehturm",
    });
  });

  it("returns null for unnamed features", () => {
    const map = makeHitMap({ "poi-label": [pointFeature({ class: "culture" })] });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toBeNull();
  });

  it("returns null for non-point features", () => {
    const feature = {
      ...pointFeature({ name: "Smithsonian" }),
      geometry: { type: "LineString", coordinates: [] },
    } as unknown as MapGeoJSONFeature;
    const map = makeHitMap({ "poi-label": [feature] });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toBeNull();
  });

  it("returns null when no POI layer is live", () => {
    const map = makeHitMap({});

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toBeNull();
  });

  it("uses subclass alone as the raw category when class is absent", () => {
    const map = makeHitMap({
      "poi-label": [pointFeature({ name: "Smithsonian", subclass: "museum" })],
    });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toMatchObject({
      category: "museum",
      rawCategory: "museum",
    });
  });

  it("derives a coordinate id when the feature id is missing", () => {
    const map = makeHitMap({ "poi-label": [pointFeature({ name: "Smithsonian" })] });

    expect(findStylePoiAtPoint(map, point, ["poi-label"], new Set())).toMatchObject({
      featureId: "38.888590,-77.025730",
    });
  });
});

describe("findStylePoiFeatureId", () => {
  const tower: [number, number] = [13.40942, 52.52082];

  function sourceMap(features: MapGeoJSONFeature[]) {
    const queried: Array<{ source: string; sourceLayer?: string }> = [];
    const map = {
      getStyle: () => ({
        layers: [
          { id: "poi-level-1", type: "symbol", source: "openmaptiles", "source-layer": "poi" },
          { id: "road-label", type: "symbol", source: "openmaptiles", "source-layer": "road" },
        ],
      }),
      querySourceFeatures: (source: string, options: { sourceLayer?: string }) => {
        queried.push({ source, sourceLayer: options.sourceLayer });
        return features;
      },
    } as unknown as MaplibreMap;
    return { map, queried };
  }

  it("takes a clicked POI's tile id without searching", () => {
    const { map, queried } = sourceMap([]);

    expect(
      findStylePoiFeatureId(map, ["poi-level-1"], {
        coordinates: tower,
        names: ["Fernsehturm Berlin"],
        stylePoiId: "5564352411",
      }),
    ).toBe(5564352411);
    expect(queried).toEqual([]);
  });

  it("matches the nearest POI carrying one of the place's names in any language", () => {
    const { map, queried } = sourceMap([
      pointFeature({ name: "Espresso House" }, { id: 1, coordinates: [13.4096, 52.52085] }),
      pointFeature(
        { name: "Berliner Fernsehturm", "name:en": "Fernsehturm Berlin" },
        { id: 2, coordinates: [13.40945, 52.5208] },
      ),
    ]);

    expect(
      findStylePoiFeatureId(map, ["poi-level-1"], {
        coordinates: tower,
        names: ["fernsehturm berlin"],
      }),
    ).toBe(2);
    expect(queried).toEqual([{ source: "openmaptiles", sourceLayer: "poi" }]);
  });

  it("ignores a same-named POI that is not the selected place", () => {
    const { map } = sourceMap([
      pointFeature({ name: "Starbucks" }, { id: 3, coordinates: [13.42, 52.5208] }),
    ]);

    expect(
      findStylePoiFeatureId(map, ["poi-level-1"], { coordinates: tower, names: ["Starbucks"] }),
    ).toBeNull();
  });

  it("queries live StyleLayer sources in style order without calling getStyle even with unsorted poiLayerIds", () => {
    const queried: Array<{ source: string; sourceLayer?: string }> = [];
    const getStyle = vi.fn();
    const liveLayers = new Map<string, Record<string, unknown>>([
      ["poi-first", { id: "poi-first", type: "symbol", source: "src-a", sourceLayer: "poi_a" }],
      ["poi-second", { id: "poi-second", type: "symbol", source: "src-b", sourceLayer: "poi_b" }],
      ["no-source", { id: "no-source", type: "background" }],
    ]);
    const liveMap = {
      getLayersOrder: () => [...liveLayers.keys()],
      getLayer: (id: string) => liveLayers.get(id),
      getStyle,
      querySourceFeatures: (source: string, options: { sourceLayer?: string }) => {
        queried.push({ source, sourceLayer: options.sourceLayer });
        if (source === "src-a") {
          return [pointFeature({ name: "Fernsehturm" }, { id: 101, coordinates: tower })];
        }
        return [pointFeature({ name: "Fernsehturm" }, { id: 202, coordinates: tower })];
      },
    } as unknown as MaplibreMap;

    // Equal-distance tie-breaking must follow style order (src-a before src-b),
    // even when poiLayerIds is passed in reverse order.
    expect(
      findStylePoiFeatureId(liveMap, ["poi-second", "poi-first", "no-source"], {
        coordinates: tower,
        names: ["Fernsehturm"],
      }),
    ).toBe(101);
    expect(queried).toEqual([
      { source: "src-a", sourceLayer: "poi_a" },
      { source: "src-b", sourceLayer: "poi_b" },
    ]);
    expect(getStyle).not.toHaveBeenCalled();

    expect(
      findStylePoiFeatureId(liveMap, [], {
        coordinates: tower,
        names: ["Fernsehturm"],
      }),
    ).toBeNull();
    expect(getStyle).not.toHaveBeenCalled();
  });
});

describe("filterWithoutFeature", () => {
  it("adds an expression clause to an expression filter", () => {
    expect(filterWithoutFeature(["has", "name"], 7)).toEqual([
      "all",
      ["has", "name"],
      ["!=", ["id"], 7],
    ]);
    expect(filterWithoutFeature(["==", ["get", "class"], "park"], 7)).toEqual([
      "all",
      ["==", ["get", "class"], "park"],
      ["!=", ["id"], 7],
    ]);
  });

  it("keeps a legacy filter in legacy syntax, which cannot mix with expressions", () => {
    const legacy = ["all", ["==", "$type", "Point"], ["==", "class", "park"]];

    expect(filterWithoutFeature(legacy as never, 7)).toEqual(["all", legacy, ["!=", "$id", 7]]);
  });

  it("filters out just the feature when the layer has no filter", () => {
    expect(filterWithoutFeature(undefined, 7)).toEqual(["!=", ["id"], 7]);
  });
});
