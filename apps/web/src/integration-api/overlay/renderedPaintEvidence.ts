import type { MapGeoJSONFeature, Map as MapLibreMap } from "maplibre-gl";

type Tile = ReturnType<MapLibreMap["style"]["tileManagers"][string]["getTile"]>;
type SourceFeature = Parameters<Tile["querySourceFeatures"]>[0][number];
type FeatureLike = Pick<SourceFeature, "id" | "properties" | "geometry">;
type GradientAlpha = "opaque" | "partial" | "transparent" | "missing";

interface IndexedRecord {
  record: SourceFeature;
  tile: Tile;
}

const EMPTY_PROPERTIES: Record<string, unknown> = {};

function numSig(value: unknown): string {
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "null";
  if (value === null) return "null";
  return "";
}

function coordSig(coord: unknown): string {
  if (!Array.isArray(coord)) return "";
  return `${coord.length}:${numSig(coord[0])},${numSig(coord[1])}`;
}

/**
 * O(1) structural signature that never serializes full coordinate arrays.
 * Guaranteed invariant: featuresEqual(a, b) => coarseFeatureKey(a) === coarseFeatureKey(b).
 */
function coarseFeatureKey(feature: FeatureLike): string {
  const id = feature.id ?? null;
  const idKey =
    id === null
      ? "n"
      : typeof id === "number"
        ? Number.isFinite(id)
          ? `d:${id}`
          : "n"
        : `s:${String(id)}`;
  const geom = feature.geometry as { type?: unknown; coordinates?: unknown } | null | undefined;
  if (!geom || typeof geom !== "object") return `${idKey}|null`;
  const type = typeof geom.type === "string" ? geom.type : "";
  const coords = geom.coordinates;
  if (!Array.isArray(coords)) return `${idKey}|${type}`;
  const len = coords.length;
  switch (type) {
    case "Point":
      return `${idKey}|Point|${coordSig(coords)}`;
    case "LineString":
    case "MultiPoint":
      return `${idKey}|${type}|${len}|${coordSig(coords[0])}|${coordSig(coords[len >> 1])}|${coordSig(coords[len - 1])}`;
    case "Polygon":
    case "MultiLineString": {
      const first = coords[0];
      const last = coords[len - 1];
      const firstLen = Array.isArray(first) ? first.length : 0;
      const lastLen = Array.isArray(last) ? last.length : 0;
      return `${idKey}|${type}|${len}|${firstLen}|${lastLen}|${Array.isArray(first) ? coordSig(first[0]) : ""}|${Array.isArray(last) ? coordSig(last[lastLen - 1]) : ""}`;
    }
    case "MultiPolygon": {
      const firstPoly = coords[0];
      const firstRing = Array.isArray(firstPoly) ? firstPoly[0] : undefined;
      return `${idKey}|MultiPolygon|${len}|${Array.isArray(firstPoly) ? firstPoly.length : 0}|${Array.isArray(firstRing) ? firstRing.length : 0}|${Array.isArray(firstRing) ? coordSig(firstRing[0]) : ""}`;
    }
    default:
      return `${idKey}|${type}`;
  }
}

function isJsonOmittedObjectValue(value: unknown): boolean {
  return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function normalizeJsonValue(value: unknown, inArray: boolean): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (inArray && isJsonOmittedObjectValue(value)) return null;
  return value;
}

/** Structural JSON-serialization equality without allocating strings or sorting keys. */
function jsonValuesEqual(a: unknown, b: unknown, inArray: boolean): boolean {
  if (a === b) return true;
  const na = normalizeJsonValue(a, inArray);
  const nb = normalizeJsonValue(b, inArray);
  if (na === nb) return true;
  if (typeof na !== "object" || typeof nb !== "object" || na === null || nb === null) return false;
  const aIsArray = Array.isArray(na);
  if (aIsArray !== Array.isArray(nb)) return false;
  if (aIsArray) {
    const arrA = na as unknown[];
    const arrB = nb as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i++) {
      if (!jsonValuesEqual(arrA[i], arrB[i], true)) return false;
    }
    return true;
  }
  const objA = na as Record<string, unknown>;
  const objB = nb as Record<string, unknown>;
  let countA = 0;
  for (const key of Object.keys(objA)) {
    const va = objA[key];
    if (isJsonOmittedObjectValue(va)) continue;
    countA++;
    if (!Object.hasOwn(objB, key)) return false;
    const vb = objB[key];
    if (isJsonOmittedObjectValue(vb)) return false;
    if (!jsonValuesEqual(va, vb, false)) return false;
  }
  let countB = 0;
  for (const key of Object.keys(objB)) {
    if (!isJsonOmittedObjectValue(objB[key])) countB++;
  }
  return countA === countB;
}

function positionsEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b)) return jsonValuesEqual(a, b, true);
  const len = a.length;
  if (len !== b.length) return false;
  for (let i = 0; i < len; i++) {
    const pa = a[i];
    const pb = b[i];
    if (pa === pb) continue;
    if (!Array.isArray(pa) || !Array.isArray(pb)) {
      if (!jsonValuesEqual(pa, pb, true)) return false;
      continue;
    }
    const plen = pa.length;
    if (plen !== pb.length) return false;
    if (plen === 2) {
      const a0 = pa[0];
      const b0 = pb[0];
      const a1 = pa[1];
      const b1 = pb[1];
      if (a0 === b0 && a1 === b1) continue;
      if (!jsonValuesEqual(a0, b0, true) || !jsonValuesEqual(a1, b1, true)) return false;
    } else {
      for (let j = 0; j < plen; j++) {
        if (pa[j] !== pb[j] && !jsonValuesEqual(pa[j], pb[j], true)) return false;
      }
    }
  }
  return true;
}

function geometriesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") {
    return jsonValuesEqual(a, b, false);
  }
  const ga = a as Record<string, unknown>;
  const gb = b as Record<string, unknown>;
  if (ga.type !== gb.type) return false;
  // Standard GeoJSON geometries carry only `type` and `coordinates`.
  // Fall back to full JSON equality if custom fields (e.g. `bbox`) or GeometryCollection are present.
  if (
    (ga.type === "LineString" || ga.type === "MultiPoint") &&
    Object.keys(ga).length === 2 &&
    Object.keys(gb).length === 2 &&
    Object.hasOwn(ga, "coordinates") &&
    Object.hasOwn(gb, "coordinates")
  ) {
    return positionsEqual(ga.coordinates, gb.coordinates);
  }
  if (
    (ga.type === "Polygon" || ga.type === "MultiLineString") &&
    Object.keys(ga).length === 2 &&
    Object.keys(gb).length === 2 &&
    Array.isArray(ga.coordinates) &&
    Array.isArray(gb.coordinates)
  ) {
    const ringsA = ga.coordinates;
    const ringsB = gb.coordinates;
    if (ringsA.length !== ringsB.length) return false;
    for (let i = 0; i < ringsA.length; i++) {
      if (!positionsEqual(ringsA[i], ringsB[i])) return false;
    }
    return true;
  }
  return jsonValuesEqual(a, b, false);
}

function propertiesEqual(
  a: Record<string, unknown> | null | undefined,
  b: Record<string, unknown> | null | undefined,
): boolean {
  const pa = a ?? EMPTY_PROPERTIES;
  const pb = b ?? EMPTY_PROPERTIES;
  if (pa === pb) return true;
  const keysA = Object.keys(pa);
  const keysB = Object.keys(pb);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i] as string;
    if (!Object.hasOwn(pb, key)) return false;
    if (!jsonValuesEqual(pa[key], pb[key], true)) return false;
  }
  return true;
}

/**
 * Exact match against a tile's clipped record. A stable ID can occur in several
 * differently clipped tiles, so geometry is always verified so a neighboring
 * ready tile cannot lend paint proof.
 */
function featuresEqual(a: FeatureLike, b: FeatureLike): boolean {
  if (a === b) return true;
  if (!jsonValuesEqual(a.id ?? null, b.id ?? null, true)) return false;
  if (!propertiesEqual(a.properties, b.properties)) return false;
  return geometriesEqual(a.geometry, b.geometry);
}

function rampAlpha(value: unknown): GradientAlpha {
  if (
    !value ||
    typeof value !== "object" ||
    !("data" in value) ||
    !(value.data instanceof Uint8Array) ||
    !value.data.length
  )
    return "missing";
  let positive = false;
  let zero = false;
  for (let i = 3; i < value.data.length; i += 4) {
    if ((value.data[i] ?? 0) > 0) positive = true;
    else zero = true;
    if (positive && zero) return "partial";
  }
  return !positive ? "transparent" : "opaque";
}

function patternNames(value: unknown, fade: number | undefined): string[] {
  if (typeof value === "string") return value ? [value] : [];
  if (!value || typeof value !== "object") return [];
  if ("name" in value && typeof value.name === "string") return value.name ? [value.name] : [];
  if (fade === undefined || !Number.isFinite(fade) || fade < 0 || fade > 1) return [];
  // Both pattern shaders mix from/to with u_fade = crossfade.t. A loaded
  // endpoint with zero effective weight provides no visible pixels.
  return [
    ...new Set([
      ...(fade < 1 && "from" in value ? patternNames(value.from, fade) : []),
      ...(fade > 0 && "to" in value ? patternNames(value.to, fade) : []),
    ]),
  ];
}

/** Per-refresh host-only evidence cache for MapLibre 6.22 render-produced paint. */
export function createRenderedPaintEvidence(map: MapLibreMap) {
  const indexes = new Map<string, Map<string, IndexedRecord[]>>();
  const gradientAlphaCache = new WeakMap<Tile, Map<string, GradientAlpha>>();

  const getCandidates = (feature: MapGeoJSONFeature): IndexedRecord[] => {
    const sourceId = feature.source ?? feature.layer.source;
    const sourceLayer =
      feature.sourceLayer ??
      ("source-layer" in feature.layer ? feature.layer["source-layer"] : undefined);
    const scope = `${sourceId}\0${sourceLayer ?? ""}`;
    let index = indexes.get(scope);
    if (!index) {
      index = new Map();
      indexes.set(scope, index);
      const manager = map.style?.tileManagers?.[sourceId];
      // Feature geometry is part of the match; tiles project it through the
      // style's world coordinates, as the public querySourceFeatures does.
      const worldCoordinateHelper = map.style?.projection?.worldCoordinateHelper;
      if (
        !manager ||
        !worldCoordinateHelper ||
        typeof manager.getVisibleCoordinates !== "function" ||
        typeof manager.getTile !== "function"
      )
        return [];
      for (const coordinate of manager.getVisibleCoordinates()) {
        const tile = manager.getTile(coordinate);
        if (!tile?.hasData() || typeof tile.querySourceFeatures !== "function") continue;
        const records: SourceFeature[] = [];
        tile.querySourceFeatures(records, { sourceLayer, worldCoordinateHelper });
        for (const record of records) {
          const key = coarseFeatureKey(record);
          const bucket = index.get(key);
          if (bucket) bucket.push({ record, tile });
          else index.set(key, [{ record, tile }]);
        }
      }
    }
    return index.get(coarseFeatureKey(feature)) ?? [];
  };

  const tileGradientAlpha = (
    tile: Tile,
    layer: NonNullable<ReturnType<MapLibreMap["getLayer"]>>,
  ): GradientAlpha => {
    let byLayer = gradientAlphaCache.get(tile);
    const cached = byLayer?.get(layer.id);
    if (cached !== undefined) return cached;
    let alpha: GradientAlpha = "missing";
    const bucket = tile.getBucket(layer);
    if (
      bucket &&
      "uploaded" in bucket &&
      bucket.uploaded === true &&
      !bucket.isEmpty() &&
      "gradients" in bucket
    ) {
      const gradients = bucket.gradients;
      if (gradients && typeof gradients === "object" && layer.id in gradients) {
        const entry: unknown = gradients[layer.id as keyof typeof gradients];
        if (
          entry &&
          typeof entry === "object" &&
          "gradient" in entry &&
          "texture" in entry &&
          entry.texture
        ) {
          alpha = rampAlpha(entry.gradient);
        }
      }
    }
    if (!byLayer) {
      byLayer = new Map();
      gradientAlphaCache.set(tile, byLayer);
    }
    byLayer.set(layer.id, alpha);
    return alpha;
  };

  const tileHasPattern = (
    tile: Tile,
    layer: NonNullable<ReturnType<MapLibreMap["getLayer"]>>,
    names: readonly string[],
    allowTransparent: boolean,
  ): boolean => {
    const bucket = tile.getBucket(layer);
    if (
      !bucket ||
      !("uploaded" in bucket) ||
      bucket.uploaded !== true ||
      bucket.isEmpty() ||
      !tile.patternsLoaded() ||
      !tile.imageAtlasTexture ||
      !tile.imageAtlas
    )
      return false;
    const atlas = tile.imageAtlas;
    for (const name of names) {
      const position = atlas.patternPositions[name];
      if (!position) continue;
      if (allowTransparent) return true;
      const [left, top, right, bottom] = position.tlbr;
      if (left === undefined || top === undefined || right === undefined || bottom === undefined)
        continue;
      for (let y = Math.max(0, top); y < Math.min(atlas.image.height, bottom); y++) {
        for (let x = Math.max(0, left); x < Math.min(atlas.image.width, right); x++) {
          if ((atlas.image.data[(y * atlas.image.width + x) * 4 + 3] ?? 0) > 0) return true;
        }
      }
    }
    return false;
  };

  return {
    gradient(feature: MapGeoJSONFeature, allowPartial: boolean): boolean {
      const layer = map.getLayer(feature.layer.id);
      if (!layer) return false;
      for (const candidate of getCandidates(feature)) {
        const alpha = tileGradientAlpha(candidate.tile, layer);
        if (alpha !== "opaque" && !(allowPartial && alpha === "partial")) continue;
        if (featuresEqual(feature, candidate.record)) return true;
      }
      return false;
    },
    pattern(feature: MapGeoJSONFeature, value: unknown, allowTransparent = false): boolean {
      const layer = map.getLayer(feature.layer.id);
      if (!layer) return false;
      // Explicit solid fill outlines are independent of the pattern blend;
      // they still require the pattern's tile to have reached draw readiness.
      const fade = allowTransparent
        ? 0.5
        : typeof layer.getCrossfadeParameters === "function"
          ? layer.getCrossfadeParameters()?.t
          : undefined;
      const names = patternNames(value, fade);
      if (!names.length) return false;
      for (const candidate of getCandidates(feature)) {
        if (!tileHasPattern(candidate.tile, layer, names, allowTransparent)) continue;
        if (featuresEqual(feature, candidate.record)) return true;
      }
      return false;
    },
  };
}

export type RenderedPaintEvidence = ReturnType<typeof createRenderedPaintEvidence>;
