import { createRequire } from "node:module";
import type * as maplibregl from "maplibre-gl";
import { assert, describe, expect, it, vi } from "vitest";
import {
  buildingExtrusionColor,
  CLOSE_OPACITY,
  CRUISE_BASE,
  CRUISE_HEIGHT,
  CRUISE_OPACITY,
  contactShadowPaint,
  EXTRUSION_BASE,
  EXTRUSION_COLOR,
  EXTRUSION_HEIGHT,
  findBuildingRoofColor,
  findBuildingSourceReference,
  SKYLINE_FILTER,
  SKYLINE_OPACITY,
  WALL_SHADE,
  wallShadePaint,
} from "../building-style";

const requireFromMapLibre = createRequire(import.meta.resolve("maplibre-gl/package.json"));
const { createExpression, validateStyleMin } = requireFromMapLibre(
  "@maplibre/maplibre-gl-style-spec",
) as {
  validateStyleMin: (style: unknown) => unknown[];
  createExpression: (
    input: unknown,
    spec: unknown,
  ) => {
    result: string;
    value: unknown;
  };
};

type Rgba = [number, number, number, number];

/** Evaluate with MapLibre's own expression engine; returns 0–255 channels. */
function evaluateColor(
  expression: maplibregl.ExpressionSpecification,
  properties: Record<string, unknown>,
): Rgba {
  const parsed = createExpression(expression, {
    type: "color",
    "property-type": "data-driven",
    expression: { interpolated: true, parameters: ["zoom", "feature"] },
  });
  if (parsed.result !== "success") throw new Error(JSON.stringify(parsed.value));
  const { r, g, b, a } = (
    parsed.value as {
      evaluate: (
        globals: { zoom: number },
        feature: unknown,
      ) => { r: number; g: number; b: number; a: number };
    }
  ).evaluate({ zoom: 17 }, { type: "Polygon", properties });
  // MapLibre stores premultiplied 0–1 channels; every colour here is opaque.
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255), a];
}

function evaluateNumber(
  expression: maplibregl.ExpressionSpecification,
  properties: Record<string, unknown>,
  zoom = 17,
): number {
  const parsed = createExpression(expression, {
    type: "number",
    "property-type": "data-driven",
    expression: { interpolated: true, parameters: ["zoom", "feature"] },
  });
  if (parsed.result !== "success") throw new Error(JSON.stringify(parsed.value));
  return (
    parsed.value as { evaluate: (globals: { zoom: number }, feature: unknown) => number }
  ).evaluate({ zoom }, { type: "Polygon", properties });
}

function mapWithStyle(style: maplibregl.StyleSpecification): maplibregl.Map {
  return { getStyle: () => style } as unknown as maplibregl.Map;
}

describe("3D building style compatibility", () => {
  it.each([
    ["roofs", "Building"],
    ["buildings-3d", "structures"],
  ])(
    "recognizes the same provider building geometry as basemap sanitization: %s",
    (id, sourceLayer) => {
      const map = mapWithStyle({
        version: 8,
        sources: { city: { type: "vector", url: "https://example.test/tiles.json" } },
        layers: [
          {
            id: "shipbuilding-monument",
            type: "fill-extrusion",
            source: "city",
            "source-layer": "landmark",
          },
          { id, type: "fill", source: "city", "source-layer": sourceLayer },
        ],
      });
      expect(findBuildingSourceReference(map)).toEqual({ source: "city", sourceLayer });
    },
  );

  it("selects the vector source referenced by a visible building layer", () => {
    const map = mapWithStyle({
      version: 8,
      sources: {
        unrelated: { type: "vector", url: "mapbox://unrelated" },
        hiddenBuildings: { type: "vector", url: "mapbox://hidden" },
        city: { type: "vector", url: "mapbox://city" },
      },
      layers: [
        {
          id: "hidden-buildings",
          type: "fill",
          source: "hiddenBuildings",
          "source-layer": "building",
          layout: { visibility: "none" },
        },
        {
          id: "city-buildings",
          type: "fill",
          source: "city",
          "source-layer": "buildings",
        },
      ],
    });

    expect(findBuildingSourceReference(map)).toEqual({
      source: "city",
      sourceLayer: "buildings",
    });
  });

  it("falls back to a hidden building layer but never to an unrelated vector source", () => {
    const hiddenMap = mapWithStyle({
      version: 8,
      sources: {
        unrelated: { type: "vector", url: "mapbox://unrelated" },
        city: { type: "vector", url: "mapbox://city" },
      },
      layers: [
        {
          id: "roads",
          type: "line",
          source: "unrelated",
          "source-layer": "road",
        },
        {
          id: "city-buildings",
          type: "fill",
          source: "city",
          "source-layer": "building",
          layout: { visibility: "none" },
        },
      ],
    });
    const unrelatedMap = mapWithStyle({
      version: 8,
      sources: { unrelated: { type: "vector", url: "mapbox://unrelated" } },
      layers: [
        {
          id: "roads",
          type: "line",
          source: "unrelated",
          "source-layer": "road",
        },
      ],
    });

    expect(findBuildingSourceReference(hiddenMap)).toEqual({
      source: "city",
      sourceLayer: "building",
    });
    expect(findBuildingSourceReference(unrelatedMap)).toBeNull();
  });

  it.each([
    ["OpenMapTiles", { render_height: 18 }, { render_min_height: 6 }, 18, 6],
    ["common metre fields", { height: "12" }, { min_height: "4" }, 12, 4],
    ["OSM level fields", { "building:levels": 5 }, { "building:min_level": 2 }, 15, 6],
    ["short level fields", { levels: 4 }, { min_level: 1 }, 12, 3],
    ["missing fields", {}, {}, 3, 0],
    ["invalid fields", { height: "unknown" }, { min_height: "unknown" }, 3, 0],
    [
      "provider precedence",
      { render_height: 18, height: 30, "building:levels": 20 },
      { render_min_height: 6, min_height: 9, "building:min_level": 5 },
      18,
      6,
    ],
  ] as const)("evaluates %s as compatible height and base metres", (_name, height, base, h, b) => {
    expect(evaluateNumber(EXTRUSION_HEIGHT, height)).toBe(h);
    expect(evaluateNumber(EXTRUSION_BASE, base)).toBe(b);
  });

  it("uses the top building fill color for the active vector source", () => {
    const map = mapWithStyle({
      version: 8,
      sources: { city: { type: "vector", url: "mapbox://city" } },
      layers: [
        {
          id: "building",
          type: "fill",
          source: "city",
          "source-layer": "building",
          paint: { "fill-color": "#777777" },
        },
        {
          id: "building-top",
          type: "fill",
          source: "city",
          "source-layer": "building",
          paint: { "fill-color": "#242b35" },
        },
      ],
    });

    expect(findBuildingRoofColor(map, { source: "city", sourceLayer: "building" })).toBe("#242b35");
    expect(findBuildingRoofColor(map, { source: "other", sourceLayer: "building" })).toBeNull();
  });

  it("resolves building source and roof color from live StyleLayer methods without calling getStyle", () => {
    const getStyle = vi.fn();
    const sources = new Map<string, { type: string }>([
      ["raster", { type: "raster" }],
      ["hiddenBuildings", { type: "vector" }],
      ["city", { type: "vector" }],
    ]);
    const layers = new Map<string, Record<string, unknown>>([
      [
        "raster-building",
        { id: "raster-building", type: "fill", source: "raster", sourceLayer: "building" },
      ],
      [
        "hidden-buildings",
        {
          id: "hidden-buildings",
          type: "fill",
          source: "hiddenBuildings",
          sourceLayer: "building",
        },
      ],
      [
        "city-buildings-base",
        { id: "city-buildings-base", type: "fill", source: "city", sourceLayer: "building" },
      ],
      [
        "city-buildings-expr",
        { id: "city-buildings-expr", type: "fill", source: "city", sourceLayer: "building" },
      ],
    ]);
    const layoutProps = new Map<string, Record<string, unknown>>([
      ["hidden-buildings", { visibility: "none" }],
    ]);
    const paintProps = new Map<string, Record<string, unknown>>([
      ["city-buildings-base", { "fill-color": "#242b35" }],
      ["city-buildings-expr", { "fill-color": ["interpolate", ["linear"], ["zoom"], 15, "#aaa"] }],
    ]);

    const liveMap = {
      getLayersOrder: () => [...layers.keys()],
      getLayer: (id: string) => layers.get(id),
      getSource: (id: string) => sources.get(id),
      getLayoutProperty: (id: string, name: string) => layoutProps.get(id)?.[name],
      getPaintProperty: (id: string, name: string) => paintProps.get(id)?.[name],
      getStyle,
    } as unknown as maplibregl.Map;

    expect(findBuildingSourceReference(liveMap)).toEqual({
      source: "city",
      sourceLayer: "building",
    });
    expect(findBuildingRoofColor(liveMap, { source: "city", sourceLayer: "building" })).toBe(
      "#242b35",
    );

    // When only hidden building layers remain, fall back to the first hidden one.
    layers.delete("city-buildings-base");
    layers.delete("city-buildings-expr");
    expect(findBuildingSourceReference(liveMap)).toEqual({
      source: "hiddenBuildings",
      sourceLayer: "building",
    });
    expect(findBuildingRoofColor(liveMap, { source: "city", sourceLayer: "building" })).toBeNull();
    expect(getStyle).not.toHaveBeenCalled();
  });
});

describe("3D building colour", () => {
  const lightRoof = "#e8e9ed";
  const darkRoof = "#242b35";

  it("lifts an untagged roof without tinting it", () => {
    const [red, green, blue] = evaluateColor(buildingExtrusionColor("#e0e0e0"), {});
    // Luminance 0.878 lifts 26.4% of the way to white.
    for (const channel of [red, green, blue])
      expect(Math.abs(channel - 232.17)).toBeLessThanOrEqual(1);
  });

  it("treats an unparseable tag like an untagged building", () => {
    const color = buildingExtrusionColor(lightRoof);
    expect(evaluateColor(color, { colour: "mocassin" })).toEqual(evaluateColor(color, {}));
  });

  it("lifts a light roof towards white and tints it more softly", () => {
    const [red, green, blue] = evaluateColor(buildingExtrusionColor("#e0e0e0"), {
      colour: "#ff0000",
    });
    // Lifted roof 232.17, tag weight 0.08 + 0.17 × 0.878 = 0.229.
    expect(Math.abs(red - (0.2293 * 255 + 0.7707 * 232.17))).toBeLessThanOrEqual(1);
    expect(Math.abs(green - 0.7707 * 232.17)).toBeLessThanOrEqual(1);
    expect(Math.abs(blue - 0.7707 * 232.17)).toBeLessThanOrEqual(1);
  });

  it("barely lifts a dark roof", () => {
    const [red, green] = evaluateColor(buildingExtrusionColor("#202020"), { colour: "#ff0000" });
    // Luminance 0.1255: lift 0.0376 gives 40.4, tag weight 0.1013.
    expect(Math.abs(red - (0.1013 * 255 + 0.8987 * 40.39))).toBeLessThanOrEqual(1);
    expect(Math.abs(green - 0.8987 * 40.39)).toBeLessThanOrEqual(1);
  });

  it("mixes a tagged colour into a light roof without replacing it", () => {
    const [red, green, blue] = evaluateColor(buildingExtrusionColor(lightRoof), {
      colour: "maroon",
    });

    expect(red).toBeGreaterThan(green);
    expect(green).toBeLessThan(200);
    expect(green).toBeGreaterThan(100);
    expect(blue).toBeLessThan(green + 5);
  });

  it("tints dark roofs much more gently than light ones", () => {
    const dark = evaluateColor(buildingExtrusionColor(darkRoof), { colour: "white" });
    const shift = dark[1] - 43;

    expect(shift).toBeGreaterThan(10);
    expect(shift).toBeLessThan(50);
  });

  it("accepts hex values and the height-graded fallback roof", () => {
    const untagged = evaluateColor(buildingExtrusionColor(lightRoof), {});
    expect(evaluateColor(buildingExtrusionColor(lightRoof), { colour: "#d48741" })).not.toEqual(
      untagged,
    );
    // The fallback roof #d4d0cc is lifted like any light roof.
    const [red, green, blue] = evaluateColor(buildingExtrusionColor(EXTRUSION_COLOR), {
      render_height: 0,
    });
    expect(red).toBeGreaterThan(212);
    expect(green).toBeGreaterThan(208);
    expect(blue).toBeGreaterThan(204);
  });
});

describe("3D building contact shadow", () => {
  const opacityPeak = (paint: ReturnType<typeof contactShadowPaint>) => {
    const opacity = paint?.["line-opacity"];
    assert(Array.isArray(opacity), "the contact shadow's opacity is an expression");
    return opacity.at(-1);
  };

  it("gives the contact shadow a stronger rim on a dark style", () => {
    expect(opacityPeak(contactShadowPaint("#202020", 16.5))).toBe(0.2);
    expect(opacityPeak(contactShadowPaint("#e0e0e0", 16.5))).toBe(0.12);
    expect(opacityPeak(contactShadowPaint(null, 16.5))).toBe(0.12);
    expect(opacityPeak(contactShadowPaint("hsl(0, 0%, 10%)", 16.5))).toBe(0.12);
  });

  it("fades in with the extrusions and blurs as it widens", () => {
    const paint = contactShadowPaint("#e0e0e0", 16.5);
    expect(paint?.["line-opacity"]).toEqual([
      "interpolate",
      ["linear"],
      ["zoom"],
      16.5,
      0,
      17,
      0.12,
    ]);
    const ramp = ["interpolate", ["exponential", 2], ["zoom"], 17, 3, 20, 24];
    expect(paint?.["line-width"]).toEqual(ramp);
    expect(paint?.["line-blur"]).toEqual(ramp);
    expect(paint?.["line-color"]).toBe("#000000");
  });
});

describe("wall shade", () => {
  // MapLibre may rename these experimental properties, and it refuses a whole
  // layer over one unknown property.
  it.each([0, WALL_SHADE])("is accepted by the installed MapLibre at %d", (intensity) => {
    expect(
      validateStyleMin({
        version: 8,
        sources: { city: { type: "vector", tiles: [] } },
        layers: [
          {
            id: "buildings",
            type: "fill-extrusion",
            source: "city",
            "source-layer": "building",
            paint: wallShadePaint(intensity),
          },
        ],
      }),
    ).toEqual([]);
  });
});

describe("street and skyline handoff", () => {
  it.each([
    [{ render_height: 45 }, true],
    [{ height: "64" }, true],
    [{ "building:levels": 15 }, true],
    [{ render_height: 44, height: 75 }, false],
    [{ render_height: 166, hide_3d: true }, false],
    [{ levels: "unknown" }, false],
    [{}, false],
  ] as const)("selects only visible tall structures %o", (properties, visible) => {
    expect(evaluateNumber(["case", SKYLINE_FILTER, 1, 0], properties)).toBe(Number(visible));
  });

  it("keeps the driving foreground low on overscaled z17 and z18 tiles at camera zoom 16.612", () => {
    for (const tileZoom of [16, 17, 18]) {
      const part = { render_min_height: 8, render_height: 32 };
      const height = evaluateNumber(CRUISE_HEIGHT, part, tileZoom);
      const base = evaluateNumber(CRUISE_BASE, part, tileZoom);
      expect(height).toBeGreaterThan(base);
      expect(base / height).toBeCloseTo(8 / 32);
      expect(height).toBeLessThanOrEqual(6);
      expect(evaluateNumber(CRUISE_HEIGHT, { height: 190 }, tileZoom)).toBeLessThanOrEqual(6);
      expect(evaluateNumber(CRUISE_HEIGHT, { height: 3 }, tileZoom)).toBeLessThan(3);
    }
  });

  it("switches the single opaque driving pass by camera zoom alone", () => {
    for (const zoom of [16.5, 16.612, 16.99, 17, 18]) {
      expect(evaluateNumber(CRUISE_OPACITY, {}, zoom)).toBe(zoom < 17 ? 1 : 0);
      expect(evaluateNumber(CLOSE_OPACITY, {}, zoom)).toBe(zoom < 17 ? 0 : 1);
      expect(evaluateNumber(SKYLINE_OPACITY, {}, zoom)).toBe(0);
    }
    expect(evaluateNumber(SKYLINE_OPACITY, {}, 16.49)).toBe(1);
  });
});
