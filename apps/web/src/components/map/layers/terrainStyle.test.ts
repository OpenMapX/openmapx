import { describe, expect, it, vi } from "vitest";
import { syncTerrainStyle, type TerrainRelief } from "./terrainStyle";

function fakeMap() {
  const sources = new Map<string, unknown>();
  const layers = new Map<
    string,
    { layout?: { visibility?: string }; paint?: Record<string, unknown>; type: string }
  >();
  let terrain: { source: string } | null = null;
  const map = {
    getSource: (id: string) => sources.get(id),
    addSource: vi.fn((id: string, source: unknown) => sources.set(id, source)),
    getLayer: (id: string) => layers.get(id),
    addLayer: vi.fn((...args: unknown[]) => {
      const layer = args[0] as { id: string; type: string };
      layers.set(layer.id, layer);
    }),
    getLayoutProperty: (id: string, property: string) =>
      property === "visibility" ? layers.get(id)?.layout?.visibility : undefined,
    setLayoutProperty: vi.fn((...args: unknown[]) => {
      const [id, , value] = args as [string, string, string];
      const layer = layers.get(id);
      if (layer) layer.layout = { ...layer.layout, visibility: value };
    }),
    getPaintProperty: (id: string, property: string) => layers.get(id)?.paint?.[property],
    setPaintProperty: vi.fn((...args: unknown[]) => {
      const [id, property, value] = args as [string, string, unknown];
      const layer = layers.get(id);
      if (layer) layer.paint = { ...layer.paint, [property]: value };
    }),
    getTerrain: () => terrain,
    setTerrain: vi.fn((...args: unknown[]) => {
      terrain = args[0] as { source: string } | null;
    }),
    getStyle: () => ({
      layers: [
        { id: "landcover", type: "fill" },
        { id: "water", type: "fill", "source-layer": "water" },
        { id: "road", type: "line" },
        { id: "place-label", type: "symbol" },
      ],
    }),
  };
  return {
    map,
    sources,
    layers,
    resetStyle: () => {
      sources.clear();
      layers.clear();
      terrain = null;
    },
  };
}

const options = {
  demUrl: "/api/maptiler/tiles/terrain-rgb-v2/tiles.json",
  contoursUrl: "/api/maptiler/tiles/contours-v2/tiles.json",
  dark: false,
};

describe("terrain on the vector basemap", () => {
  it("uses Terrarium elevation and browser-generated contours for self-hosted basemaps", () => {
    const { map, sources, layers } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", {
      ...options,
      demEncoding: "terrarium",
      generatedContourUrl: "dem-contour://fixture/{z}/{x}/{y}",
    });
    expect(sources.get("openmapx-terrain-dem")).toMatchObject({ encoding: "terrarium" });
    expect(sources.get("openmapx-terrain-contours")).toMatchObject({
      type: "vector",
      tiles: ["dem-contour://fixture/{z}/{x}/{y}"],
    });
    expect(layers.get("openmapx-terrain-contour-lines")).toMatchObject({
      "source-layer": "contours",
    });
    expect(layers.get("openmapx-terrain-contour-labels")).toMatchObject({
      filter: [">", ["get", "level"], 0],
    });
    expect(layers.get("openmapx-terrain-hillshade")?.paint).toMatchObject({
      "hillshade-method": "multidirectional",
    });
    expect(layers.get("openmapx-terrain-elevation-tint")).toMatchObject({
      type: "color-relief",
      source: "openmapx-terrain-hillshade-dem",
    });
  });
  it("adds elevation and contours below roads and labels, and enables 3D terrain", () => {
    const { map, sources } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    expect(sources.get("openmapx-terrain-dem")).toMatchObject({
      type: "raster-dem",
      url: options.demUrl,
      encoding: "mapbox",
    });
    expect(sources.get("openmapx-terrain-hillshade-dem")).toMatchObject({
      type: "raster-dem",
      url: options.demUrl,
    });
    expect(sources.get("openmapx-terrain-contours")).toMatchObject({
      type: "vector",
      url: options.contoursUrl,
    });
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "openmapx-terrain-hillshade", type: "hillshade" }),
      "water",
    );
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({ id: "openmapx-terrain-contour-lines", "source-layer": "contour" }),
      "road",
    );
    expect(map.setTerrain).toHaveBeenCalledWith({
      source: "openmapx-terrain-dem",
      exaggeration: 1,
    });
  });

  it("applies slope and contour contrast in the first frame cached on terrain tiles", () => {
    const { map, layers } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    const immediate = { duration: 0, delay: 0 };
    const hillshade = layers.get("openmapx-terrain-hillshade")?.paint;
    expect.soft(hillshade?.["hillshade-exaggeration-transition"]).toEqual(immediate);
    expect(hillshade).not.toHaveProperty("hillshade-illumination-altitude-transition");
    expect(
      layers.get("openmapx-terrain-contour-lines")?.paint?.["line-opacity-transition"],
    ).toEqual(immediate);
  });

  it("turns relief off without fetching sources when selected again offline", () => {
    const { map } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "off", options);
    expect(map.addSource).not.toHaveBeenCalled();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "off", options);
    expect(map.setTerrain).toHaveBeenLastCalledWith(null);
    expect(map.setLayoutProperty).toHaveBeenCalledWith(
      "openmapx-terrain-hillshade",
      "visibility",
      "none",
    );
  });

  it("keeps hillshade and 3D elevation when contour generation is unavailable", () => {
    const { map, sources } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", {
      ...options,
      contoursUrl: "",
      demEncoding: "terrarium",
    });
    expect(sources.has("openmapx-terrain-contours")).toBe(false);
    expect(map.setTerrain).toHaveBeenCalledWith({
      source: "openmapx-terrain-dem",
      exaggeration: 1,
    });
  });

  it("restores missing layers after a style reload", () => {
    const { map, sources, layers, resetStyle } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    const initialSources = [...sources];
    const initialLayers = [...layers];
    expect(initialSources.length).toBeGreaterThan(0);
    expect(initialLayers.length).toBeGreaterThan(0);
    resetStyle();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    expect([...layers]).toEqual(initialLayers);
    expect([...sources]).toEqual(initialSources);
    expect(map.setTerrain).toHaveBeenCalledTimes(2);
  });

  it("does not repeatedly mutate the style on styledata", () => {
    const { map } = fakeMap();
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    const writes = [
      map.addSource.mock.calls.length,
      map.addLayer.mock.calls.length,
      map.setTerrain.mock.calls.length,
    ];
    for (const count of writes) expect(count).toBeGreaterThan(0);
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], "full", options);
    expect([
      map.addSource.mock.calls.length,
      map.addLayer.mock.calls.length,
      map.setTerrain.mock.calls.length,
    ]).toEqual(writes);
    expect(map.setPaintProperty).not.toHaveBeenCalled();
  });
});

describe("soft relief on the default street map", () => {
  const sync = (map: ReturnType<typeof fakeMap>["map"], relief: TerrainRelief, dark = false) =>
    syncTerrainStyle(map as unknown as Parameters<typeof syncTerrainStyle>[0], relief, {
      ...options,
      dark,
    });

  it("adds only a generalised hillshade below water, without contours or 3D terrain", () => {
    const { map, sources, layers } = fakeMap();
    sync(map, "subtle");

    expect([...sources.keys()]).toEqual(["openmapx-default-relief-dem"]);
    expect(sources.get("openmapx-default-relief-dem")).toMatchObject({
      type: "raster-dem",
      url: options.demUrl,
      maxzoom: 9,
    });
    expect(map.addLayer).toHaveBeenCalledTimes(1);
    expect(map.addLayer).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "openmapx-default-relief",
        type: "hillshade",
        minzoom: 6,
        maxzoom: 14,
      }),
      "water",
    );
    expect(layers.get("openmapx-default-relief")?.paint).toMatchObject({
      "hillshade-method": "standard",
    });
    expect(map.setTerrain).not.toHaveBeenCalled();
  });

  it("fades out before street zooms", () => {
    const { map, layers } = fakeMap();
    sync(map, "subtle");
    const exaggeration = layers.get("openmapx-default-relief")?.paint?.[
      "hillshade-exaggeration"
    ] as unknown[];

    expect(exaggeration.slice(3, 5)).toEqual([6, 0]);
    expect(exaggeration.slice(-2)).toEqual([14, 0]);
  });

  it("swaps with the full relief when switching between Default and Terrain", () => {
    const { map, layers } = fakeMap();
    sync(map, "subtle");
    sync(map, "full");

    expect(layers.get("openmapx-default-relief")?.layout?.visibility).toBe("none");
    expect(layers.get("openmapx-terrain-hillshade")?.layout?.visibility).not.toBe("none");
    expect(map.setTerrain).toHaveBeenLastCalledWith({
      source: "openmapx-terrain-dem",
      exaggeration: 1,
    });

    sync(map, "subtle");

    expect(layers.get("openmapx-default-relief")?.layout?.visibility).toBe("visible");
    expect(layers.get("openmapx-terrain-hillshade")?.layout?.visibility).toBe("none");
    expect(layers.get("openmapx-terrain-contour-lines")?.layout?.visibility).toBe("none");
    expect(map.setTerrain).toHaveBeenLastCalledWith(null);

    sync(map, "off");

    expect(layers.get("openmapx-default-relief")?.layout?.visibility).toBe("none");
  });

  it("retints for the dark basemap and stays idle when nothing changed", () => {
    const { map, layers } = fakeMap();
    sync(map, "subtle");
    sync(map, "subtle");
    expect(map.setPaintProperty).not.toHaveBeenCalled();

    sync(map, "subtle", true);

    expect(layers.get("openmapx-default-relief")?.paint).toMatchObject({
      "hillshade-shadow-color": "rgba(4, 8, 14, 0.6)",
    });
  });
});
