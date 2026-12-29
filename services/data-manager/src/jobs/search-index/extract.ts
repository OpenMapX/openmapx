import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execa } from "execa";
import { dataWorkerSignal } from "../execution/worker-scope.js";
import { withOsmiumLocationIndex } from "../osm-resources.js";
import { osmiumFeatureLines } from "../osmium-export.js";

export { withOsmiumLocationIndex } from "../osm-resources.js";

import { osmPbfName } from "../download-osm.js";
import { assertValidRegion } from "../overture/pull.js";
import {
  deriveCategory,
  deriveImportance,
  extractTerms,
  isSearchableProperties,
  type OsmTags,
  type SearchTerm,
} from "./terms.js";

export interface SearchPlaceRecord {
  osmType: "node" | "way" | "relation";
  osmId: string;
  name: string;
  lat: number;
  lng: number;
  category: string | null;
  tags: OsmTags;
  importance: number;
  terms: SearchTerm[];
}

export interface SearchGeoJsonFeature {
  type?: string;
  id?: string;
  geometry?: { type: string; coordinates: unknown };
  properties?: Record<string, unknown>;
}

function isSignedIntegerString(value: string): boolean {
  const len = value.length;
  if (len === 0) return false;
  let i = value.charCodeAt(0) === 45 ? 1 : 0;
  if (i === len) return false;
  for (; i < len; i++) {
    const code = value.charCodeAt(i);
    if (code < 48 || code > 57) return false;
  }
  return true;
}

function sourceIdentity(
  feature: SearchGeoJsonFeature,
): Pick<SearchPlaceRecord, "osmType" | "osmId"> | null {
  const props = feature.properties;
  const type = props?.["@type"];
  if (type === "node" || type === "way" || type === "relation") {
    const id = props?.["@id"];
    if (typeof id === "number" && Number.isSafeInteger(id)) {
      return { osmType: type, osmId: String(id) };
    }
    const idStr = String(id);
    if (isSignedIntegerString(idStr)) {
      return { osmType: type, osmId: idStr };
    }
  }
  const featureId = feature.id;
  if (featureId && featureId.length >= 2) {
    const kind = featureId.charCodeAt(0);
    if (kind === 110 || kind === 119 || kind === 114) {
      const osmId = featureId.slice(1);
      if (isSignedIntegerString(osmId)) {
        return {
          osmType: kind === 110 ? "node" : kind === 119 ? "way" : "relation",
          osmId,
        };
      }
    }
  }
  return null;
}

function representativePoint(geometry: {
  type: string;
  coordinates: unknown;
}): [number, number] | null {
  if (geometry.type === "Point") return geometry.coordinates as [number, number];
  let points: number[][] = [];
  if (geometry.type === "LineString") points = geometry.coordinates as number[][];
  else if (geometry.type === "Polygon") points = (geometry.coordinates as number[][][])[0] ?? [];
  else if (geometry.type === "MultiPolygon")
    points = (geometry.coordinates as number[][][][])[0]?.[0] ?? [];
  const count = points.length;
  if (count === 0) return null;
  let sin = 0;
  let cos = 0;
  let lat = 0;
  for (let i = 0; i < count; i++) {
    const pt = points[i];
    const lngValue = pt?.[0];
    const latValue = pt?.[1];
    if (lngValue === undefined || latValue === undefined) return null;
    sin += Math.sin((lngValue * Math.PI) / 180);
    cos += Math.cos((lngValue * Math.PI) / 180);
    lat += latValue;
  }
  return [(Math.atan2(sin / count, cos / count) * 180) / Math.PI, lat / count];
}

export function featureToSearchPlace(feature: SearchGeoJsonFeature): SearchPlaceRecord | null {
  const geometry = feature.geometry;
  const props = feature.properties;
  if (!geometry || !props) return null;
  if (!Object.hasOwn(props, "name") || !Object.prototype.propertyIsEnumerable.call(props, "name"))
    return null;
  const name = props.name;
  if (typeof name !== "string" || !isSearchableProperties(props)) return null;
  const identity = sourceIdentity(feature);
  if (!identity) return null;
  const point = representativePoint(geometry);
  if (!point) return null;
  const [lng, lat] = point;
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  )
    return null;
  const tags: OsmTags = {};
  for (const key in props) {
    if (!Object.hasOwn(props, key) || key.charCodeAt(0) === 64) continue;
    const value = props[key];
    if (typeof value !== "string") continue;
    if (key === "__proto__") {
      Object.defineProperty(tags, key, {
        value,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      tags[key] = value;
    }
  }
  const terms = extractTerms(tags);
  return {
    osmType: identity.osmType,
    osmId: identity.osmId,
    name: name.trim(),
    lat,
    lng,
    category: deriveCategory(tags),
    tags,
    importance: deriveImportance(tags),
    terms,
  };
}

export interface ExtractSearchPlacesOptions {
  dataDir: string;
  region: string;
  pbfPath?: string;
  onBatch: (records: SearchPlaceRecord[]) => Promise<void>;
  onProgress?: (message: string) => void;
  onCheckpoint?: (extracted: number) => Promise<void>;
}

export async function extractSearchPlaces(
  opts: ExtractSearchPlacesOptions,
): Promise<{ emitted: number; extracted: number }> {
  assertValidRegion(opts.region);
  const pbfPath = opts.pbfPath ?? join(opts.dataDir, "osm", osmPbfName(opts.region));
  const tempDir = join(opts.dataDir, "search-index", "extract");
  const filteredPbf = join(tempDir, `${opts.region.replace(/\//g, "-")}-named.osm.pbf`);
  mkdirSync(tempDir, { recursive: true });
  return withOsmiumLocationIndex(opts.region, tempDir, async (indexArgs) => {
    try {
      opts.onProgress?.(`Filtering named OSM features from ${pbfPath}`);
      await execa("osmium", ["tags-filter", pbfPath, "nwr/name", "-o", filteredPbf, "-O"], {
        stdio: "inherit",
        cancelSignal: dataWorkerSignal(),
      });
      let emitted = 0;
      let extracted = 0;
      let batch: SearchPlaceRecord[] = [];
      for await (const line of osmiumFeatureLines(filteredPbf, indexArgs)) {
        emitted += 1;
        let feature: SearchGeoJsonFeature;
        try {
          feature = JSON.parse(line) as SearchGeoJsonFeature;
        } catch {
          continue;
        }
        const record = featureToSearchPlace(feature);
        if (!record) continue;
        batch.push(record);
        extracted += 1;
        if (batch.length >= 1_000) {
          await opts.onBatch(batch);
          batch = [];
          await opts.onCheckpoint?.(extracted);
        }
      }
      if (batch.length) await opts.onBatch(batch);
      return { emitted, extracted };
    } finally {
      rmSync(filteredPbf, { force: true });
    }
  });
}
