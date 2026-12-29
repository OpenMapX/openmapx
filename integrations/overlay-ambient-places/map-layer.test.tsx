import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { usePlaceStore } from "@openmapx/core";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { MapGeoJSONFeature } from "maplibre-gl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerMapOverlayInteraction } from "@/integration-api/map/mapInteractionArbiter";

const webRequire = createRequire(resolve(process.cwd(), "apps/web/package.json"));
const rendererRequire = createRequire(webRequire.resolve("maplibre-gl/package.json"));
const { createExpression, latest } = rendererRequire("@maplibre/maplibre-gl-style-spec") as {
  latest: { layout_symbol: Record<string, unknown>; paint_symbol: Record<string, unknown> };
  createExpression: (
    value: unknown,
    rootKey: string,
    specification: unknown,
  ) => {
    result: string;
    value: {
      evaluate: (
        globals: { zoom: number },
        feature: { type: string; properties: Record<string, unknown>; geometry: never[] },
        state?: unknown,
        canonical?: unknown,
        images?: string[],
      ) => unknown;
    };
  };
};

const test = vi.hoisted(() => ({
  group: null as unknown,
  styleVersion: 0,
  attribution: vi.fn(),
  map: {
    getLayer: vi.fn(() => true),
    getSource: vi.fn(() => true),
    getZoom: () => 16,
    querySourceFeatures: vi.fn((): MapGeoJSONFeature[] => []),
    queryRenderedFeatures: vi.fn((): MapGeoJSONFeature[] => []),
    getStyle: vi.fn(
      (): { layers: { id: string; type: string; source?: string; "source-layer"?: string }[] } => ({
        layers: [],
      }),
    ),
    getFilter: vi.fn(() => undefined),
    setFilter: vi.fn(),
    on: vi.fn<(event: string, handler: (event?: unknown) => void) => void>(),
    off: vi.fn<(event: string, handler: (event?: unknown) => void) => void>(),
    getCanvas: () => ({ style: { cursor: "" } }),
  },
}));
vi.mock("@/integration-api/map/MapContext", () => {
  const context = { mapRef: { current: test.map }, mapReady: true, styleVersion: 0 };
  return { useMap: () => ({ ...context, styleVersion: test.styleVersion }) };
});
vi.mock("@/integration-api/map/useMapLayerGroup", () => ({
  useMapLayerGroup: (group: unknown) => {
    test.group = group;
  },
}));
vi.mock("@/integration-api/overlay/useRenderedMapAttributions", () => ({
  useRenderedMapAttributions: test.attribution,
}));
vi.mock("@/integration-api/runtime/EnvProvider", () => ({
  useEnv: () => ({ apiUrl: "http://fixture" }),
}));
vi.mock("@/lib/useExploreReachResults", () => {
  const result = { filtered: [] };
  return { useExploreReachResults: () => result };
});
vi.mock("next-intl", () => ({ useLocale: () => "de" }));

import type { Map as MapLibreMap } from "maplibre-gl";
import { getAmbientIdentity } from "@/components/map/ambientPlaceIdentity";
import { localizeTextField } from "@/components/map/localizeTextField";
import { renderedFeature } from "@/test";
import { AmbientPlacesLayer } from "./map-layer";

const manifest = {
  version: 1,
  policyVersion: 1,
  generation: "11111111-1111-4111-8111-111111111111",
  publishedAt: new Date().toISOString(),
  region: { name: "Aachen", bounds: [5.9, 50.65, 6.3, 50.95] },
  placeCount: 1,
  enabled: true,
  sources: {
    osm: { region: "Germany", epoch: "one", publishedAt: new Date().toISOString(), count: 1 },
    overture: null,
  },
};
beforeEach(() => {
  test.group = null;
  test.styleVersion = 0;
  vi.clearAllMocks();
  test.map.querySourceFeatures.mockReturnValue([]);
  test.map.queryRenderedFeatures.mockReturnValue([]);
  test.map.getStyle.mockReturnValue({ layers: [] });
  usePlaceStore.setState({ selectedPlace: null });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
describe("ambient generation lifecycle", () => {
  it.each(["openmapx-streets.json", "openmapx-dark.json"])(
    "uses the active %s POI badges, typography and category colors without uncoupled dots",
    async (file) => {
      const style = JSON.parse(
        readFileSync(resolve(process.cwd(), "apps/web/public/styles", file), "utf8"),
      );
      const images = Object.keys(
        JSON.parse(
          readFileSync(resolve(process.cwd(), "apps/web/public/styles/sprite.json"), "utf8"),
        ),
      );
      const original = JSON.stringify(style);
      test.map.getStyle.mockReturnValue(style);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
      );
      render(<AmbientPlacesLayer />);
      await waitFor(() => expect(test.group).not.toBeNull());
      const descriptor = test.group as {
        layers: {
          id: string;
          type: string;
          layout: Record<string, unknown>;
          paint: Record<string, unknown>;
          filter: unknown;
        }[];
      };
      expect(descriptor.layers.every((layer) => layer.type === "symbol")).toBe(true);
      const ordinary = descriptor.layers.find((layer) => layer.id === "ambient-places-labels");
      const landmark = descriptor.layers.find((layer) => layer.id === "ambient-places-landmarks");
      if (!ordinary || !landmark) throw new Error("Expected both ambient symbol partitions");
      const native = style.layers.find((layer: { id: string }) => layer.id === "poi-level-1");
      const nativeLandmark = style.layers.find(
        (layer: { id: string }) => layer.id === "poi-landmark",
      );
      for (const [layer, template] of [
        [ordinary, native],
        [landmark, nativeLandmark],
      ]) {
        expect(layer.layout["text-font"]).toEqual(template.layout["text-font"]);
        expect(layer.layout["text-size"]).toEqual(template.layout["text-size"]);
        expect(layer.layout["text-max-width"]).toEqual(
          layer === landmark ? 6 : template.layout["text-max-width"],
        );
        expect(layer.paint["text-halo-color"]).toEqual(template.paint["text-halo-color"]);
        expect(layer.paint["text-halo-width"]).toEqual(template.paint["text-halo-width"]);
        expect(layer.layout["icon-allow-overlap"]).toBe(false);
        expect(layer.layout["text-optional"]).toBe(false);
        expect(layer.layout["icon-optional"]).toBe(false);
      }
      const evaluate = (
        value: unknown,
        key: string,
        properties: Record<string, unknown>,
        paint = false,
      ) => {
        const expression = createExpression(
          value,
          key,
          (paint ? latest.paint_symbol : latest.layout_symbol)[key],
        );
        expect(expression.result, JSON.stringify(expression.value)).toBe("success");
        return expression.value.evaluate(
          { zoom: 16 },
          { type: "Point", properties, geometry: [] },
          undefined,
          undefined,
          images,
        );
      };
      for (const [category, poiClass, subclass] of [
        ["cafe", "cafe", "cafe"],
        ["doctor", "doctors", "doctor"],
        ["supermarket", "grocery", "supermarket"],
        ["townhall", "town_hall", "townhall"],
        ["station", "railway", "station"],
        ["gallery", "art_gallery", "gallery"],
        ["florist", "shop", "florist"],
        ["place_of_worship", "place_of_worship", "place_of_worship"],
        ["unmapped", "unmapped", "unmapped"],
      ]) {
        expect(evaluate(ordinary.layout["icon-image"], "icon-image", { category })).toEqual(
          evaluate(native.layout["icon-image"], "icon-image", { class: poiClass, subclass }),
        );
        expect(evaluate(ordinary.paint["text-color"], "text-color", { category }, true)).toEqual(
          evaluate(native.paint["text-color"], "text-color", { class: poiClass, subclass }, true),
        );
      }
      for (const rank of [2059, 2499, 2500, 2559, 2599, 2600, 3059]) {
        for (const layer of [ordinary, landmark]) {
          const filter = [...test.map.setFilter.mock.calls]
            .reverse()
            .find(([id]) => id === layer.id)?.[1];
          const expression = createExpression(filter, `layers.${layer.id}.filter`, {
            type: "boolean",
          });
          expect(expression.result).toBe("success");
          const matches = expression.value.evaluate(
            { zoom: 16 },
            { type: "Point", properties: { rank, min_zoom: 16, id: "osm:node/123" }, geometry: [] },
          );
          expect(matches).toBe(
            layer === landmark ? rank >= 2500 && rank < 2600 : rank < 2500 || rank >= 2600,
          );
        }
      }
      const offsets = evaluate(
        ordinary.layout["text-variable-anchor-offset"],
        "text-variable-anchor-offset",
        { rank: 2059 },
      ) as { values: unknown[] };
      expect(offsets.values).toEqual(["top", [0, 1.05]]);
      expect(JSON.stringify(style)).toBe(original);
    },
  );
  it("refreshes cartography when the basemap style changes without a theme render", async () => {
    const style = (file: string) =>
      JSON.parse(readFileSync(resolve(process.cwd(), "apps/web/public/styles", file), "utf8"));
    test.map.getStyle.mockReturnValue(style("openmapx-streets.json"));
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    const view = render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    const light = JSON.stringify(test.group);
    test.map.getStyle.mockReturnValue(style("openmapx-dark.json"));
    test.styleVersion = 1;
    view.rerender(<AmbientPlacesLayer />);
    expect(JSON.stringify(test.group)).not.toBe(light);
    expect(JSON.stringify(test.group)).toContain("rgba(11, 15, 20, 0.85)");
  });
  it("keeps supplied ambient translations after production styledata localization", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    const descriptor = test.group as {
      layers: { id: string; type: string; layout?: Record<string, unknown> }[];
    };
    let textField = descriptor.layers.find((layer) => layer.type === "symbol")?.layout?.[
      "text-field"
    ];
    for (const [locale, expected] of [
      ["en", "Cologne Cathedral"],
      ["de", "Dom zu Köln"],
      ["en", "Cologne Cathedral"],
    ] as const) {
      textField = localizeTextField(textField, locale);
      const expression = createExpression(
        textField,
        "layers.ambient-places-labels.layout.text-field",
        latest.layout_symbol["text-field"],
      );
      expect(expression.result).toBe("success");
      expect(
        String(
          expression.value.evaluate(
            { zoom: 16 },
            {
              type: "Point",
              properties: {
                name: "Kölner Dom",
                name_en: "Cologne Cathedral",
                name_de: "Dom zu Köln",
              },
              geometry: [],
            },
          ),
        ),
      ).toBe(expected);
      expect(
        String(
          expression.value.evaluate(
            { zoom: 16 },
            { type: "Point", properties: { name: "Source name" }, geometry: [] },
          ),
        ),
      ).toBe("Source name");
    }
  });
  it.each(["category marker", "DOM pin"])(
    "keeps an overlapping %s selection instead of choosing a different ambient point",
    async (owner) => {
      const ambient = renderedFeature({
        type: "Feature",
        layer: { id: "ambient-places-labels" },
        geometry: { type: "Point", coordinates: [6.08, 50.77] },
        properties: {
          id: "osm:node/1",
          name: "Ambient A",
          category: "cafe",
          rank: 2000,
          min_zoom: 15,
          tenant: false,
          sources: "osm",
        },
      });
      const category = renderedFeature({
        ...ambient,
        layer: { id: "category-results-layer" },
        properties: { id: "osm:node/2", name: "Category B" },
      });
      test.map.querySourceFeatures.mockReturnValue([ambient]);
      test.map.queryRenderedFeatures.mockImplementation((...args: unknown[]) => {
        const options = args[1] as { layers?: string[] } | undefined;
        return (owner === "category marker" ? [category, ambient] : [ambient]).filter((feature) =>
          options?.layers?.includes(feature.layer.id),
        );
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
      );
      render(<AmbientPlacesLayer />);
      await waitFor(() => expect(test.group).not.toBeNull());
      const selected = {
        primaryScheme: "osm",
        ids: { osm: "node/2" },
        id: "osm:node/2",
        name: "Category B",
        address: "",
        coordinates: [6.08, 50.77],
      } as const;
      usePlaceStore.setState({
        selectedPlace: { ...selected, coordinates: [...selected.coordinates] },
      });
      const click = test.map.on.mock.calls.find(([event]) => event === "click")?.[1];
      const pin = document.createElement("div");
      pin.dataset.openmapxPinMarker = "true";
      act(() =>
        click?.({
          point: { x: 1, y: 2 },
          ...(owner === "DOM pin" ? { originalEvent: { target: pin } } : {}),
        }),
      );
      expect(usePlaceStore.getState().selectedPlace?.id).toBe("osm:node/2");
    },
  );
  it("uses a bounded generation source and cleans handlers/identity on disable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    const view = render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    expect(JSON.stringify(test.group)).toContain(manifest.generation);
    expect(JSON.stringify(test.group)).toContain('"maxzoom":18');
    const descriptor = test.group as {
      layers: { id: string; type: string; layout?: Record<string, unknown> }[];
    };
    const expression = createExpression(
      descriptor.layers.find((layer) => layer.id === "ambient-places-landmarks")?.layout?.[
        "text-variable-anchor-offset"
      ],
      "layers.ambient-places-labels.layout.text-variable-anchor-offset",
      latest.layout_symbol["text-variable-anchor-offset"],
    );
    expect(expression.result, JSON.stringify(expression.value)).toBe("success");
    if (expression.result !== "success") throw new Error("Invalid placement policy");
    const positions = (rank: number) =>
      (
        expression.value.evaluate(
          { zoom: 16 },
          { type: "Point", properties: { rank }, geometry: [] },
        ) as { values: unknown[] }
      ).values;
    // Landmarks use a separate symbol partition with six candidate positions.
    expect(positions(2559)).toHaveLength(12);

    expect(test.attribution).toHaveBeenLastCalledWith(
      "overlay-ambient-places",
      expect.arrayContaining(["ambient-places-labels"]),
      true,
      expect.objectContaining({ resolveFeatureContributors: expect.any(Function) }),
    );
    view.unmount();
    expect(test.map.off).toHaveBeenCalled();
  });
  it("registers combined publication for rendered receipt selection and releases it when a refresh disables it", async () => {
    vi.useFakeTimers();
    try {
      const combined = {
        ...manifest,
        sources: {
          ...manifest.sources,
          overture: {
            region: "Germany",
            release: "2026-09-23.1",
            publishedAt: new Date().toISOString(),
            count: 1,
          },
        },
      };
      let next: unknown = combined;
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest: next }) })),
      );
      render(<AmbientPlacesLayer />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(test.group).not.toBeNull();
      expect(test.attribution.mock.lastCall?.[2]).toBe(true);

      next = { ...combined, enabled: false };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(test.group).toBeNull();
      expect(test.attribution.mock.lastCall?.[2]).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("removes rendered places once the last-known publication ages out and refresh hangs", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-14T12:00:00Z"));
    try {
      const aged = new Date(Date.now() - 89 * 86_400_000).toISOString();
      const published = {
        ...manifest,
        publishedAt: aged,
        sources: { ...manifest.sources, osm: { ...manifest.sources.osm, publishedAt: aged } },
      };
      const fetches = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, json: async () => ({ manifest: published }) })
        .mockImplementation(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetches);
      render(<AmbientPlacesLayer />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(test.group).not.toBeNull();

      vi.setSystemTime(Date.now() + 2 * 86_400_000);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(fetches).toHaveBeenCalledTimes(2);
      expect(test.group).toBeNull();
      expect(test.attribution.mock.lastCall?.[2]).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
  it("ignores a late discovery after unmount and rediscovers when mounted again", async () => {
    let resolve!: (value: unknown) => void;
    const slow = vi.fn(
      () =>
        new Promise((r) => {
          resolve = r;
        }),
    );
    vi.stubGlobal("fetch", slow);
    const view = render(<AmbientPlacesLayer />);
    view.unmount();
    await act(async () => resolve({ ok: true, json: async () => ({ manifest }) }));
    expect(test.group).toBeNull();
    // A reply that arrives after unmount never installs handlers or identities.
    expect(test.map.on).not.toHaveBeenCalled();
    expect(test.map.setFilter).not.toHaveBeenCalled();

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    expect(test.map.on).toHaveBeenCalledWith("click", expect.any(Function));
  });
  it("can open an ambient place beneath a stale weather alert", async () => {
    const unregister = registerMapOverlayInteraction(test.map as unknown as MapLibreMap, {
      id: "weather",
      layerIds: ["alerts"],
      priority: 20,
      acceptFeature: () => false,
      onClick: vi.fn(),
    });
    try {
      const landmark = renderedFeature({
        type: "Feature",
        geometry: { type: "Point", coordinates: [6.08, 50.77] },
        properties: {
          id: "osm:node/123",
          rank: 800,
          min_zoom: 13,
          tenant: false,
          name: "Clinic",
          category: "amenity/hospital",
          sources: "osm",
        },
      });
      const alert = { ...landmark, layer: { ...landmark.layer, id: "alerts" } };
      test.map.queryRenderedFeatures.mockImplementation((...args: unknown[]) => {
        const { layers } = args[1] as { layers: string[] };
        return layers.includes("alerts") ? [alert] : [landmark];
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
      );
      render(<AmbientPlacesLayer />);
      await waitFor(() => expect(test.group).not.toBeNull());
      const click = test.map.on.mock.calls.findLast(([name]) => name === "click")?.[1];
      act(() => click?.({ point: { x: 1, y: 2 } }));
      expect(usePlaceStore.getState().selectedPlace?.id).toBe("osm:node/123");
    } finally {
      unregister();
    }
  });

  it("opens the canonical tile identity, suppresses its selected marker and reapplies filters after style replacement", async () => {
    const feature = renderedFeature({
      type: "Feature",
      geometry: { type: "Point", coordinates: [6.08, 50.77] },
      properties: {
        id: "osm:node/9007199254740993",
        gers_id: "gers-a",
        name: "Clinic",
        name_de: "Klinik",
        category: "amenity/hospital",
        rank: 800,
        min_zoom: 13,
        tenant: false,
        sources: "osm,overture",
      },
    });
    test.map.querySourceFeatures.mockReturnValue([feature]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    // The latest handler registered for the event; the test fails if there is none.
    const handler = (event: string) => {
      const registered = test.map.on.mock.calls.findLast(([name]) => name === event)?.[1];
      if (!registered) throw new Error(`No ${event} handler is registered`);
      return registered as (event?: unknown) => void;
    };
    test.map.queryRenderedFeatures.mockImplementation((...args: unknown[]) => {
      const options = args[1] as { layers?: string[] } | undefined;
      return options?.layers?.includes("ambient-places-labels") ? [feature] : [];
    });
    act(() => handler("click")({ point: { x: 1, y: 2 } }));
    expect(usePlaceStore.getState().selectedPlace).toMatchObject({
      id: "osm:node/9007199254740993",
      ids: { gers: "gers-a", overture: "gers-a" },
      name: "Klinik",
    });
    await waitFor(() =>
      expect(JSON.stringify(test.map.setFilter.mock.calls.at(-1))).toContain(
        "osm:node/9007199254740993",
      ),
    );
    const prior = test.map.setFilter.mock.calls.length;
    act(() => {
      handler("style.load")();
      handler("idle")();
    });
    expect(test.map.setFilter.mock.calls.length).toBeGreaterThan(prior);
  });
  it.each([2, "2", Number.MAX_SAFE_INTEGER + 1, 0, -2, 2.5, "invalid"])(
    "does not replace the explicit basemap OSM identity %s with a nearby different place",
    async (osmId) => {
      const feature = renderedFeature({
        type: "Feature",
        geometry: { type: "Point", coordinates: [6.08, 50.77] },
        properties: {
          id: "osm:node/1",
          name: "Cafe",
          category: "cafe",
          rank: 2000,
          min_zoom: 15,
          tenant: false,
          sources: "osm",
        },
      });
      const basemap = renderedFeature({
        type: "Feature",
        source: "basemap",
        sourceLayer: "poi",
        id: 77,
        layer: { id: "poi-level-1" },
        geometry: { type: "Point", coordinates: [6.08, 50.77] },
        properties: { name: "Cafe", class: "cafe", osm_type: "node", osm_id: osmId },
      });
      test.map.querySourceFeatures.mockReturnValue([feature]);
      test.map.queryRenderedFeatures.mockReturnValue([basemap]);
      test.map.getStyle.mockReturnValue({
        layers: [{ id: "poi-level-1", type: "symbol", source: "basemap", "source-layer": "poi" }],
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
      );
      render(<AmbientPlacesLayer />);
      await waitFor(() => expect(test.group).not.toBeNull());
      expect(getAmbientIdentity(test.map as unknown as MapLibreMap, basemap)).toBeUndefined();
      const filter = [...test.map.setFilter.mock.calls]
        .reverse()
        .find(([id]) => id === "ambient-places-labels")?.[1];
      const expression = createExpression(filter, "layers.ambient-places-labels.filter", {
        type: "boolean",
      });
      expect(expression.result).toBe("success");
      expect(
        expression.value.evaluate(
          { zoom: 16 },
          { type: "Point", properties: feature.properties, geometry: [] },
        ),
      ).toBe(true);
    },
  );
  it.each([1, "1"])("reconciles the exact basemap OSM identity %s", async (osmId) => {
    const feature = renderedFeature({
      type: "Feature",
      geometry: { type: "Point", coordinates: [6.08, 50.77] },
      properties: {
        id: "osm:node/1",
        name: "Cafe",
        category: "cafe",
        rank: 2000,
        min_zoom: 15,
        tenant: false,
        sources: "osm",
      },
    });
    const basemap = renderedFeature({
      type: "Feature",
      source: "basemap",
      sourceLayer: "poi",
      id: 77,
      layer: { id: "poi-level-1" },
      geometry: { type: "Point", coordinates: [6.08, 50.77] },
      properties: { name: "Basemap translation", class: "cafe", osm_type: "node", osm_id: osmId },
    });
    test.map.querySourceFeatures.mockReturnValue([feature]);
    test.map.queryRenderedFeatures.mockReturnValue([basemap]);
    test.map.getStyle.mockReturnValue({
      layers: [{ id: "poi-level-1", type: "symbol", source: "basemap", "source-layer": "poi" }],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    expect(getAmbientIdentity(test.map as unknown as MapLibreMap, basemap)).toMatchObject({
      id: "osm:node/1",
    });
  });
  it.each([-180.00001072883606, 180.00001072883606])(
    "reconciles and selects a buffered dateline copy at longitude %s",
    async (longitude) => {
      const feature = renderedFeature({
        type: "Feature",
        geometry: { type: "Point", coordinates: [longitude, 0] },
        properties: {
          id: "osm:node/9007199254740993",
          gers_id: "gers-seam",
          name: "病院",
          category: "hospital",
          rank: 3000,
          min_zoom: 13,
          sources: "osm,overture",
        },
      });
      test.map.querySourceFeatures.mockReturnValue([feature]);
      const basemap = renderedFeature({
        type: "Feature",
        source: "basemap",
        sourceLayer: "poi",
        id: 77,
        layer: { id: "poi-level-1" },
        geometry: {
          type: "Point",
          coordinates: [longitude < 0 ? 179.99998927116394 : -179.99998927116394, 0],
        },
        properties: {
          name: "病院",
          class: "hospital",
          osm_type: "node",
          osm_id: "9007199254740993",
        },
      });
      test.map.getStyle.mockReturnValue({
        layers: [{ id: "poi-level-1", type: "symbol", source: "basemap", "source-layer": "poi" }],
      });
      test.map.queryRenderedFeatures.mockImplementation((...args: unknown[]) => {
        const layers = (args[1] as { layers?: string[] })?.layers;
        return layers?.includes("poi-level-1")
          ? [basemap]
          : layers?.includes("ambient-places-labels")
            ? [feature]
            : [];
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
      );
      render(<AmbientPlacesLayer />);
      await waitFor(() => expect(test.group).not.toBeNull());
      expect(getAmbientIdentity(test.map as unknown as MapLibreMap, basemap)).toMatchObject({
        id: "osm:node/9007199254740993",
        gersId: "gers-seam",
      });
      const click = test.map.on.mock.calls.find(([event]) => event === "click")?.[1];
      act(() => click?.({ point: { x: 1, y: 2 } }));
      const selected = usePlaceStore.getState().selectedPlace;
      expect(selected).toMatchObject({
        id: "osm:node/9007199254740993",
        ids: { gers: "gers-seam" },
      });
      expect(selected?.coordinates[0]).toBeGreaterThanOrEqual(-180);
      expect(selected?.coordinates[0]).toBeLessThanOrEqual(180);
    },
  );
  it("shares a real worship identity with a religion-subclass basemap tap and hides its ambient copy", async () => {
    const place = renderedFeature({
      type: "Feature",
      geometry: { type: "Point", coordinates: [6.6933392733335495, 51.19904645716551] },
      properties: {
        id: "osm:way/28562993",
        name: "Quirinus-Münster",
        category: "place_of_worship",
        rank: 2559,
        min_zoom: 14,
        tenant: false,
        sources: "osm",
      },
    });
    const base = renderedFeature({
      id: 285629932,
      source: "openmaptiles",
      sourceLayer: "poi",
      layer: { id: "poi-level-3" },
      geometry: { type: "Point", coordinates: [6.693227291107178, 51.19902166658045] },
      properties: { name: "Quirinus-Münster", class: "place_of_worship", subclass: "christian" },
    });
    test.map.getStyle.mockReturnValue({
      layers: [
        { id: "poi-level-3", type: "symbol", source: "openmaptiles", "source-layer": "poi" },
      ],
    });
    test.map.querySourceFeatures.mockReturnValue([place]);
    test.map.queryRenderedFeatures.mockReturnValue([base]);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ manifest }) })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(test.group).not.toBeNull());
    expect(getAmbientIdentity(test.map as unknown as MapLibreMap, base)?.id).toBe(
      place.properties.id,
    );
    expect(JSON.stringify(test.map.setFilter.mock.calls.at(-1))).toContain(place.properties.id);
  });
  it("removes a disabled publication without resurrecting the previous generation", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ manifest: { ...manifest, enabled: false } }),
      })),
    );
    render(<AmbientPlacesLayer />);
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    await act(async () => {});
    expect(test.group).toBeNull();
    expect(test.map.on).not.toHaveBeenCalled();
  });
});
