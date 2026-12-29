import { isBuildingStyleLayer } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";

export interface BuildingSourceReference {
  source: string;
  sourceLayer: string;
}

type InspectableBuildingLayer = {
  id: string;
  type: string;
  source?: unknown;
  sourceLayer?: unknown;
  "source-layer"?: unknown;
  layout?: { visibility?: unknown };
  paint?: Record<string, unknown>;
};

function readSourceLayer(layer: InspectableBuildingLayer): string | undefined {
  const sourceLayer = layer.sourceLayer ?? layer["source-layer"];
  return typeof sourceLayer === "string" ? sourceLayer : undefined;
}

/**
 * Resolve the vector source that an existing building style layer actually uses.
 * Style order is intentional and deterministic: prefer the first visible match,
 * then fall back to the first hidden match so styles that initially hide their
 * building layer remain compatible.
 */
export function findBuildingSourceReference(map: maplibregl.Map): BuildingSourceReference | null {
  if (
    typeof map.getLayersOrder === "function" &&
    typeof map.getLayer === "function" &&
    typeof map.getSource === "function" &&
    typeof map.getLayoutProperty === "function"
  ) {
    let firstHidden: BuildingSourceReference | null = null;
    for (const id of map.getLayersOrder()) {
      const layer = map.getLayer(id) as InspectableBuildingLayer | undefined;
      if (!layer || typeof layer.source !== "string") continue;
      const sourceLayer = readSourceLayer(layer);
      if (sourceLayer === undefined) continue;
      if (
        !isBuildingStyleLayer({
          id: layer.id,
          type: layer.type,
          "source-layer": sourceLayer,
        })
      ) {
        continue;
      }
      if (map.getSource(layer.source)?.type !== "vector") continue;
      const visibility = map.getLayoutProperty(id, "visibility") ?? layer.layout?.visibility;
      const candidate: BuildingSourceReference = { source: layer.source, sourceLayer };
      if (visibility !== "none") return candidate;
      if (!firstHidden) firstHidden = candidate;
    }
    return firstHidden;
  }

  const style = map.getStyle();
  const sources = style?.sources;
  const layers = style?.layers;
  if (!sources || !layers) return null;

  let firstHidden: BuildingSourceReference | null = null;
  for (const layer of layers) {
    if (!isBuildingStyleLayer(layer) || !("source" in layer) || typeof layer.source !== "string") {
      continue;
    }

    const source = sources[layer.source];
    const sourceLayer = layer["source-layer"];
    if (source?.type !== "vector" || sourceLayer === undefined) continue;

    const candidate: BuildingSourceReference = { source: layer.source, sourceLayer };
    if (layer.layout?.visibility !== "none") return candidate;
    if (!firstHidden) firstHidden = candidate;
  }

  return firstHidden;
}

/** Match the visible roof to the basemap, including its dark theme. */
export function findBuildingRoofColor(
  map: maplibregl.Map,
  reference: BuildingSourceReference,
): string | null {
  if (
    typeof map.getLayersOrder === "function" &&
    typeof map.getLayer === "function" &&
    typeof map.getPaintProperty === "function"
  ) {
    const order = map.getLayersOrder();
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const id = order[i];
      if (id === undefined) continue;
      const layer = map.getLayer(id) as InspectableBuildingLayer | undefined;
      if (
        layer?.type !== "fill" ||
        layer.source !== reference.source ||
        readSourceLayer(layer) !== reference.sourceLayer
      ) {
        continue;
      }
      const color = map.getPaintProperty(id, "fill-color") ?? layer.paint?.["fill-color"];
      if (typeof color === "string") return color;
    }
    return null;
  }

  const layers = map.getStyle()?.layers ?? [];
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i];
    if (
      layer?.type !== "fill" ||
      layer.source !== reference.source ||
      layer["source-layer"] !== reference.sourceLayer
    ) {
      continue;
    }
    const color = layer.paint?.["fill-color"];
    if (typeof color === "string") return color;
  }
  return null;
}

export const EXTRUSION_HEIGHT: maplibregl.ExpressionSpecification = [
  "case",
  ["has", "render_height"],
  ["to-number", ["get", "render_height"], 3],
  ["has", "height"],
  ["to-number", ["get", "height"], 3],
  ["has", "building:levels"],
  ["*", ["to-number", ["get", "building:levels"], 1], 3],
  ["has", "levels"],
  ["*", ["to-number", ["get", "levels"], 1], 3],
  3,
];

export const EXTRUSION_BASE: maplibregl.ExpressionSpecification = [
  "case",
  ["has", "render_min_height"],
  ["to-number", ["get", "render_min_height"], 0],
  ["has", "min_height"],
  ["to-number", ["get", "min_height"], 0],
  ["has", "building:min_level"],
  ["*", ["to-number", ["get", "building:min_level"], 0], 3],
  ["has", "min_level"],
  ["*", ["to-number", ["get", "min_level"], 0], 3],
  0,
];

const TALL: maplibregl.ExpressionSpecification = [">=", EXTRUSION_HEIGHT, 45];
export const SKYLINE_FILTER: maplibregl.ExpressionSpecification = [
  "all",
  ["!=", ["get", "hide_3d"], true],
  TALL,
];

/**
 * At high pitch, GL JS can bind feature-dependent paint attributes at
 * tile zoom 18 even with the camera at 16.6. Scale each building part as
 * a unit, then select the opaque pass with a camera-only opacity step.
 * This keeps the navigation foreground low even on overzoomed tiles.
 */
const CRUISE_SCALE: maplibregl.ExpressionSpecification = [
  "min",
  0.25,
  ["/", 6, ["max", 1, EXTRUSION_HEIGHT]],
];
export const CRUISE_HEIGHT: maplibregl.ExpressionSpecification = [
  "*",
  EXTRUSION_HEIGHT,
  CRUISE_SCALE,
];
export const CRUISE_BASE: maplibregl.ExpressionSpecification = ["*", EXTRUSION_BASE, CRUISE_SCALE];
export const STREET_ZOOM = 16.5;
export const SKYLINE_OPACITY: maplibregl.ExpressionSpecification = [
  "step",
  ["zoom"],
  1,
  STREET_ZOOM,
  0,
];
export const CRUISE_OPACITY: maplibregl.ExpressionSpecification = ["step", ["zoom"], 1, 17, 0];
export const CLOSE_OPACITY: maplibregl.ExpressionSpecification = ["step", ["zoom"], 0, 17, 1];

/** How much of the ambient light a wall loses where it meets the ground. */
export const WALL_SHADE = 0.45;

/**
 * Walls darken over their lowest 10 m, about three storeys, so a building
 * reads as standing on the street. MapLibre skips the extra shading work at 0.
 */
export function wallShadePaint(
  intensity: number,
): NonNullable<maplibregl.FillExtrusionLayerSpecification["paint"]> {
  return {
    "fill-extrusion-ambient-occlusion-wall-intensity": intensity,
    "fill-extrusion-ambient-occlusion-wall-radius": 10,
  };
}

const RGBA_CHANNELS = [0, 1, 2] as const;

/**
 * A calmer roof: the basemap roof is first lifted towards white in proportion
 * to its luminance, so light roofs read as pastel while dark-theme roofs
 * barely change. Then the OpenMapTiles `colour` field (OSM `building:colour`,
 * or a palette colour derived from `building:material`) is mixed in. Raw OSM
 * colours are often saturated CSS names, so they only tint the roof: about 25%
 * on a light roof, falling to about 8% on a dark one so a tagged white facade
 * does not glow in the dark theme. Unparseable values such as misspelt colour
 * names leave the lifted roof untinted.
 */
export function buildingExtrusionColor(
  roof: string | maplibregl.ExpressionSpecification,
): maplibregl.ExpressionSpecification {
  const roofColor: maplibregl.ExpressionSpecification =
    typeof roof === "string" ? ["to-color", roof] : roof;
  const roofLuminance: maplibregl.ExpressionSpecification = [
    "/",
    [
      "+",
      ["*", 0.2126, ["at", 0, ["var", "roof"]]],
      ["*", 0.7152, ["at", 1, ["var", "roof"]]],
      ["*", 0.0722, ["at", 2, ["var", "roof"]]],
    ],
    255,
  ];
  const lifted = (channel: number): maplibregl.ExpressionSpecification => [
    "+",
    ["at", channel, ["var", "roof"]],
    ["*", ["-", 255, ["at", channel, ["var", "roof"]]], ["var", "lift"]],
  ];
  const mix = (channel: (typeof RGBA_CHANNELS)[number]): maplibregl.ExpressionSpecification => [
    "+",
    ["*", ["at", channel, ["var", "tag"]], ["var", "weight"]],
    ["*", ["at", channel, ["var", "lifted"]], ["-", 1, ["var", "weight"]]],
  ];
  const [red, green, blue] = [mix(RGBA_CHANNELS[0]), mix(RGBA_CHANNELS[1]), mix(RGBA_CHANNELS[2])];

  // Each `let` sees only the bindings of the ones around it, hence the nesting.
  return [
    "let",
    "roof",
    ["to-rgba", roofColor],
    [
      "let",
      "lift",
      ["*", 0.3, roofLuminance],
      "weight",
      ["+", 0.08, ["*", 0.17, roofLuminance]],
      [
        "let",
        "liftedColor",
        ["rgb", lifted(0), lifted(1), lifted(2)],
        [
          "case",
          ["has", "colour"],
          [
            "let",
            "lifted",
            ["to-rgba", ["var", "liftedColor"]],
            // The fallback keeps a height-graded roof expression typed as a colour.
            "tag",
            ["to-rgba", ["to-color", ["get", "colour"], ["var", "liftedColor"]]],
            ["rgb", red, green, blue],
          ],
          ["var", "liftedColor"],
        ],
      ],
    ],
  ];
}

export const CONTACT_LAYER_ID = "openmapx-3d-buildings-contact";

/** A roof darker than this means a dark style, where the rim needs more weight to show. */
const DARK_ROOF_LUMINANCE = 0.35;

function hexLuminance(color: string | null): number | null {
  const digits = color?.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i)?.[1];
  if (digits === undefined) return null;
  const hex = digits.length === 3 ? [...digits].map((c) => c + c).join("") : digits;
  const channel = (at: number) => Number.parseInt(hex.slice(at, at + 2), 16);
  return (0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4)) / 255;
}

/**
 * A soft dark rim on the ground around each building, drawn just below the
 * extrusions so the building covers its inner half: a cheap stand-in for the
 * contact shadow where walls meet the street.
 */
export function contactShadowPaint(
  roofColor: string | null,
  minZoom: number,
): maplibregl.LineLayerSpecification["paint"] {
  const luminance = hexLuminance(roofColor);
  const peak = luminance !== null && luminance < DARK_ROOF_LUMINANCE ? 0.2 : 0.12;
  const width: maplibregl.ExpressionSpecification = [
    "interpolate",
    ["exponential", 2],
    ["zoom"],
    17,
    3,
    20,
    24,
  ];
  return {
    "line-color": "#000000",
    "line-width": width,
    "line-blur": width,
    "line-opacity": ["interpolate", ["linear"], ["zoom"], minZoom, 0, minZoom + 0.5, peak],
  };
}

export const EXTRUSION_COLOR: maplibregl.ExpressionSpecification = [
  "interpolate",
  ["linear"],
  EXTRUSION_HEIGHT,
  0,
  "#d4d0cc",
  20,
  "#c8c4c0",
  60,
  "#b8b4b2",
  150,
  "#a8a6a8",
  300,
  "#9898a0",
];
