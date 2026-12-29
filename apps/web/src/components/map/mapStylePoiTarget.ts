import type { CategoryPlace } from "@openmapx/core";
import { coordinateId, haversineDistance } from "@openmapx/core";
import type * as maplibregl from "maplibre-gl";
import type { FilterSpecification, MapGeoJSONFeature, StyleSpecification } from "maplibre-gl";
import { hasInteractiveHit } from "@/integration-api/map/mapInteractionArbiter";
import { resolveLabelName } from "@/lib/labelNames";
import { getAmbientIdentity } from "./ambientPlaceIdentity";
import { STOP_LABEL_LAYER_ID } from "./stopLabelPoints";

const POI_SOURCE_LAYERS = new Set(["poi"]);
// Basemap POIs the app re-publishes through the style's own GeoJSON sources.
const REPUBLISHED_POI_LAYER_IDS = new Set([STOP_LABEL_LAYER_ID]);
const OWN_STYLE_POI_LAYER_IDS = new Set([
  "category-results-layer",
  "category-results-labels",
  "mapillary-sequence-layer",
  "mapillary-photo-layer",
  "mapillary-pano-layer",
]);

type StyleLayer = StyleSpecification["layers"][number];

type InspectableStyleLayer = {
  id: string;
  type: string;
  source?: unknown;
  sourceLayer?: unknown;
  "source-layer"?: unknown;
};

function readSourceLayer(layer: InspectableStyleLayer): string | undefined {
  const sourceLayer = layer.sourceLayer ?? layer["source-layer"];
  return typeof sourceLayer === "string" ? sourceLayer : undefined;
}

function isStylePoiLayer(layer: InspectableStyleLayer): boolean {
  if (layer.type !== "symbol" || OWN_STYLE_POI_LAYER_IDS.has(layer.id)) return false;
  if (REPUBLISHED_POI_LAYER_IDS.has(layer.id)) return true;
  const sourceLayer = readSourceLayer(layer);
  return sourceLayer !== undefined && POI_SOURCE_LAYERS.has(sourceLayer);
}

export interface StylePoiTarget {
  canonicalPlace?: CategoryPlace;
  featureId: string;
  name: string;
  coordinates: [number, number];
  category?: string;
  rawCategory?: string;
}

export function getStylePoiLayerIds(map: maplibregl.Map): string[] {
  if (typeof map.getLayersOrder === "function" && typeof map.getLayer === "function") {
    const ids: string[] = [];
    for (const id of map.getLayersOrder()) {
      const layer = map.getLayer(id) as InspectableStyleLayer | undefined;
      if (layer && isStylePoiLayer(layer)) ids.push(layer.id);
    }
    return ids;
  }
  const layers = map.getStyle()?.layers;
  if (!layers) return [];
  return (layers as StyleLayer[])
    .filter((layer) => isStylePoiLayer(layer))
    .map((layer) => layer.id);
}

function targetFromFeature(feature: MapGeoJSONFeature, locale?: string): StylePoiTarget | null {
  if (feature.geometry.type !== "Point") return null;
  // Match localizeMapLabels so the pin and panel agree with the label on the map.
  const name = resolveLabelName(feature.properties, locale);
  const [lng, lat] = feature.geometry.coordinates;
  if (name === null) return null;
  if (typeof lng !== "number" || typeof lat !== "number") return null;
  const poiClass = feature.properties?.class;
  const poiSubclass = feature.properties?.subclass;
  const className = typeof poiClass === "string" ? poiClass : undefined;
  const subclassName = typeof poiSubclass === "string" ? poiSubclass : undefined;
  return {
    featureId: String(feature.id ?? coordinateId([lng, lat])),
    name,
    coordinates: [lng, lat],
    category: subclassName ?? className,
    rawCategory:
      className && subclassName ? `${className}/${subclassName}` : (subclassName ?? className),
  };
}

export function findStylePoiAtPoint(
  map: maplibregl.Map,
  point: maplibregl.PointLike,
  poiLayerIds: readonly string[],
  interactiveLayerIds: ReadonlySet<string>,
  locale?: string,
): StylePoiTarget | null {
  const livePoiLayers = poiLayerIds.filter((id) => Boolean(map.getLayer(id)));
  if (livePoiLayers.length === 0) return null;
  const overlayLayers = [...interactiveLayerIds].filter(
    (id) => !livePoiLayers.includes(id) && Boolean(map.getLayer(id)),
  );
  if (hasInteractiveHit(map, point, overlayLayers)) return null;
  const features = map.queryRenderedFeatures(point, { layers: livePoiLayers });
  for (const feature of features) {
    const target = targetFromFeature(feature, locale);
    if (target) return { ...target, canonicalPlace: getAmbientIdentity(map, feature) };
  }
  return null;
}

/** How far a basemap POI may sit from the selected place's pin and still be the same place. */
const SAME_PLACE_RADIUS_M = 150;

function normalizeName(name: string): string {
  return name.trim().toLocaleLowerCase();
}

function featureNames(properties: MapGeoJSONFeature["properties"]): string[] {
  const names: string[] = [];
  for (const [key, value] of Object.entries(properties ?? {})) {
    if (typeof value !== "string") continue;
    if (key === "name" || key.startsWith("name:") || key.startsWith("name_")) {
      names.push(normalizeName(value));
    }
  }
  return names;
}

/**
 * The basemap POI feature standing for a selected place, so its own icon and
 * label can step aside for the place's pin. A clicked POI carries its tile
 * feature id; a place picked any other way (search, category results, saved
 * lists) is matched to the nearest POI within a short walk that carries one
 * of its names in any language.
 */
export function findStylePoiFeatureId(
  map: maplibregl.Map,
  poiLayerIds: readonly string[],
  place: { coordinates: [number, number]; names: readonly string[]; stylePoiId?: string },
): number | null {
  if (place.stylePoiId && /^\d+$/.test(place.stylePoiId)) return Number(place.stylePoiId);
  const wanted = new Set(place.names.filter(Boolean).map(normalizeName));
  if (wanted.size === 0 || poiLayerIds.length === 0) return null;
  const sources = new Map<string, { source: string; sourceLayer: string }>();
  const poiLayerIdSet = new Set(poiLayerIds);
  const collectSource = (layer: InspectableStyleLayer) => {
    if (typeof layer.source !== "string") return;
    const sourceLayer = readSourceLayer(layer);
    if (sourceLayer) {
      sources.set(`${layer.source}\u0000${sourceLayer}`, { source: layer.source, sourceLayer });
    }
  };
  if (typeof map.getLayersOrder === "function" && typeof map.getLayer === "function") {
    for (const id of map.getLayersOrder()) {
      if (!poiLayerIdSet.has(id)) continue;
      const layer = map.getLayer(id) as InspectableStyleLayer | undefined;
      if (layer) collectSource(layer);
    }
  } else {
    const layers = (map.getStyle()?.layers ?? []) as StyleLayer[];
    for (const layer of layers) {
      if (!poiLayerIdSet.has(layer.id)) continue;
      collectSource(layer);
    }
  }
  let best: { id: number; distance: number } | null = null;
  for (const { source, sourceLayer } of sources.values()) {
    for (const feature of map.querySourceFeatures(source, { sourceLayer })) {
      if (typeof feature.id !== "number" || feature.geometry.type !== "Point") continue;
      const [lng, lat] = feature.geometry.coordinates;
      if (lng === undefined || lat === undefined) continue;
      const distance = haversineDistance(place.coordinates, [lng, lat]);
      if (distance > SAME_PLACE_RADIUS_M || (best && distance >= best.distance)) continue;
      if (featureNames(feature.properties).some((name) => wanted.has(name))) {
        best = { id: feature.id, distance };
      }
    }
  }
  return best?.id ?? null;
}

/**
 * Mirrors MapLibre's own filter classification: a layer filter is either the
 * deprecated legacy syntax or an expression, and the two cannot be mixed in
 * one filter. `neutral` nodes parse either way.
 */
function filterSyntax(filter: unknown): "legacy" | "expression" | "neutral" {
  if (typeof filter === "boolean") return "neutral";
  if (!Array.isArray(filter) || filter.length === 0) return "legacy";
  switch (filter[0]) {
    case "has":
      if (filter.length < 2 || filter[1] === "$id" || filter[1] === "$type") return "legacy";
      return filter.length === 2 ? "neutral" : "expression";
    case "in":
      return filter.length >= 3 && (typeof filter[1] !== "string" || Array.isArray(filter[2]))
        ? "expression"
        : "legacy";
    case "!in":
    case "!has":
    case "none":
      return "legacy";
    case "==":
    case "!=":
    case ">":
    case ">=":
    case "<":
    case "<=":
      return filter.length !== 3 || Array.isArray(filter[1]) || Array.isArray(filter[2])
        ? "expression"
        : "legacy";
    case "any":
    case "all": {
      let sawLegacy = false;
      for (const child of filter.slice(1)) {
        const syntax = filterSyntax(child);
        if (syntax === "expression") return "expression";
        if (syntax === "legacy") sawLegacy = true;
      }
      return sawLegacy ? "legacy" : "neutral";
    }
    default:
      return "expression";
  }
}

/**
 * `filter` narrowed to leave out one feature, written in the syntax the filter
 * already uses: basemap styles still ship legacy filters on some POI layers.
 */
export function filterWithoutFeature(
  filter: FilterSpecification | undefined | null,
  featureId: number,
): FilterSpecification {
  if (filter === undefined || filter === null) return ["!=", ["id"], featureId];
  if (filterSyntax(filter) === "legacy") {
    return ["all", filter, ["!=", "$id", featureId]] as FilterSpecification;
  }
  return ["all", filter, ["!=", ["id"], featureId]] as FilterSpecification;
}
