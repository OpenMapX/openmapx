import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { itemAt } from "@openmapx/core/item-at";
import type { CategoryFilter, OsmFilter } from "@openmapx/core/places/osmCategoryFilters";
import { CATEGORY_FILTERS } from "@openmapx/core/places/osmCategoryFilters";
import { execa } from "execa";
import { latLngToCell } from "h3-js";
import type postgres from "postgres";
import { osmPbfName } from "../download-osm.js";
import { dataWorkerSignal } from "../execution/worker-scope.js";
import { withOsmiumLocationIndex } from "../osm-resources.js";
import { osmiumFeatureLines } from "../osmium-export.js";
import {
  type LockRetry,
  PUBLICATION_LOCK_RETRY,
  publishTableSwap,
} from "../publish-schema-swap.js";
import { h3CellToBigint } from "./h3.js";
import { assertValidRegion } from "./pull.js";
import {
  assertValidOvertureSchema,
  buildOsmPoisIndexesDDL,
  buildOsmPoisTableDDL,
} from "./schema.js";

export type { OsmFilter };

/**
 * Indexes the filled `osm_pois__staging` table and swaps it in for
 * `osm_pois`. The indexes are built before the swap, so the table lock the
 * rename takes is held only for the rename.
 */
export async function publishOsmPoisSnapshot(
  sql: postgres.Sql,
  schema: string,
  retry: LockRetry = PUBLICATION_LOCK_RETRY,
): Promise<void> {
  assertValidOvertureSchema(schema);
  await sql.unsafe(buildOsmPoisIndexesDDL(schema, "osm_pois__staging"));
  await publishTableSwap(sql, { schema, live: "osm_pois", staging: "osm_pois__staging", retry });
}

type FilterOfCategory = {
  catId: string;
  filter: CategoryFilter;
  extraTags: readonly [string, string][] | undefined;
};

/** The filters grouped by tag key then value, those of the later categories first. */
function indexFiltersByKeyThenValue(): Map<string, Map<string, FilterOfCategory[]>> {
  const byKey = new Map<string, Map<string, FilterOfCategory[]>>();
  for (const [catId, filters] of Object.entries(CATEGORY_FILTERS).reverse()) {
    for (const filter of filters) {
      let byValue = byKey.get(filter.key);
      if (!byValue) {
        byValue = new Map<string, FilterOfCategory[]>();
        byKey.set(filter.key, byValue);
      }
      let list = byValue.get(filter.value);
      if (!list) {
        list = [];
        byValue.set(filter.value, list);
      }
      const extraEntries = filter.tags ? Object.entries(filter.tags) : undefined;
      list.push({
        catId,
        filter,
        extraTags: extraEntries && extraEntries.length > 0 ? extraEntries : undefined,
      });
    }
  }
  return byKey;
}

const filtersByKeyThenValue = indexFiltersByKeyThenValue();

/**
 * Maps a set of OSM tags to the first matching OpenMapX category, using the
 * CATEGORY_FILTERS reverse index. Returns `undefined` when no filter matches.
 */
export function osmTagsToCategory(tags: Record<string, string>): string | undefined {
  for (const key in tags) {
    if (!Object.hasOwn(tags, key)) continue;
    const byValue = filtersByKeyThenValue.get(key);
    if (!byValue) continue;
    const value = tags[key];
    if (value === undefined) continue;
    const candidates = byValue.get(value);
    if (!candidates) continue;
    for (const candidate of candidates) {
      const extraTags = candidate.extraTags;
      if (!extraTags) return candidate.catId;
      let allMatch = true;
      for (const pair of extraTags) {
        if (tags[pair[0]] !== pair[1]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) return candidate.catId;
    }
  }
  return undefined;
}

export interface ExtractOsmPoisOptions {
  sql: postgres.Sql;
  /** Defaults to the region's downloaded PBF: <dataDir>/osm/<osmPbfName(region)>. */
  pbfPath?: string;
  dataDir: string;
  region: string;
  schema?: string;
  onProgress?: (msg: string) => void;
  /** Durable-job heartbeat invoked after each streamed database batch. */
  onCheckpoint?: (extracted: number) => Promise<void>;
}

export function cleanupFilteredOsmPbf(path: string, onProgress?: (message: string) => void): void {
  try {
    rmSync(path, { force: true });
  } catch (error) {
    onProgress?.(
      `Could not remove temporary filtered OSM PBF ${path}: ${(error as Error).message}`,
    );
  }
}

export interface OsmPoiRecord {
  osmType: "node" | "way" | "relation";
  osmId: string;
  name: string;
  lat: number;
  lng: number;
  h3R8: string;
  category: string | undefined;
  tags: Record<string, string>;
}

interface GeoJsonFeature {
  type?: string;
  id?: string;
  geometry?: { type: string; coordinates: unknown };
  properties?: Record<string, unknown>;
}

const INTEGER_ID_RE = /^-?\d+$/;
const FEATURE_ID_RE = /^([nwa])(-?\d+)$/;

function sourceIdentity(feature: GeoJsonFeature): {
  osmType: "node" | "way" | "relation";
  osmId: string;
} | null {
  const attributeType = feature.properties?.["@type"];
  const attributeId = feature.properties?.["@id"];
  if (
    (attributeType === "node" || attributeType === "way" || attributeType === "relation") &&
    (typeof attributeId === "string" || typeof attributeId === "number")
  ) {
    if (typeof attributeId === "number") {
      if (Number.isSafeInteger(attributeId)) {
        return { osmType: attributeType, osmId: String(attributeId) };
      }
      const osmId = String(attributeId);
      if (INTEGER_ID_RE.test(osmId)) return { osmType: attributeType, osmId };
    } else if (INTEGER_ID_RE.test(attributeId)) {
      return { osmType: attributeType, osmId: attributeId };
    }
  }

  const idMatch = FEATURE_ID_RE.exec(feature.id ?? "");
  const kind = idMatch?.[1];
  const encodedId = idMatch?.[2];
  if (encodedId === undefined) return null;
  if (kind === "n") return { osmType: "node", osmId: encodedId };
  if (kind === "w") return { osmType: "way", osmId: encodedId };

  // Osmium area IDs encode the source object: 2*way or 2*relation+1.
  const areaId = BigInt(encodedId);
  if (areaId < 0n) return null;
  return areaId % 2n === 0n
    ? { osmType: "way", osmId: String(areaId / 2n) }
    : { osmType: "relation", osmId: String((areaId - 1n) / 2n) };
}

/**
 * Maps one osmium-exported GeoJSON feature to an OsmPoiRecord, or null when it
 * is unnamed, lacks a usable geometry, or has no parseable id. osmium
 * `--add-unique-id=type_id` emits ids like n123 / w123 / r123.
 *
 * Exported for testing only: internal helper used by `extractOsmPois`.
 */
export function featureToOsmPoiRecord(feature: GeoJsonFeature): OsmPoiRecord | null {
  const rawProps = feature.properties;
  if (!rawProps || !Object.hasOwn(rawProps, "name")) return null;
  const name = rawProps.name;
  if (typeof name !== "string" || name.length === 0) return null;

  const geom = feature.geometry;
  if (!geom) return null;

  let lat: number;
  let lng: number;
  if (geom.type === "Point") {
    const coords = geom.coordinates as number[];
    const lngVal = coords[0];
    const latVal = coords[1];
    if (lngVal === undefined || latVal === undefined) return null;
    lng = lngVal;
    lat = latVal;
  } else if (
    geom.type === "LineString" ||
    geom.type === "Polygon" ||
    geom.type === "MultiPolygon"
  ) {
    const coords = representativePoint(geom);
    if (!coords) return null;
    lng = coords[0];
    lat = coords[1];
  } else {
    return null;
  }
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    return null;
  }

  const identity = sourceIdentity(feature);
  if (!identity) return null;

  const props: Record<string, string> = {};
  for (const key in rawProps) {
    if (!Object.hasOwn(rawProps, key)) continue;
    if (key.charCodeAt(0) === 64) continue;
    const value = rawProps[key];
    if (typeof value === "string") {
      if (key === "__proto__") {
        Object.defineProperty(props, key, {
          value,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        props[key] = value;
      }
    }
  }

  const category = osmTagsToCategory(props);
  return {
    osmType: identity.osmType,
    osmId: identity.osmId,
    name,
    lat,
    lng,
    h3R8: latLngToCell(lat, lng, 8),
    category,
    tags: props,
  };
}

/**
 * Extracts named POIs from a local OSM PBF file using `osmium tags-filter`,
 * writing a GeoJSON output that is then parsed into structured records.
 *
 * This shells out to `osmium` (same pattern as convert-overpass.ts) so the
 * heavy XML/PBF work stays in the C++ tool rather than Node.
 */
export async function extractOsmPois(
  opts: ExtractOsmPoisOptions,
): Promise<{ emitted: number; extracted: number }> {
  const { sql } = opts;
  assertValidRegion(opts.region);
  const schema = opts.schema ?? "overture_places";
  assertValidOvertureSchema(schema);
  const pbfPath = opts.pbfPath ?? join(opts.dataDir, "osm", osmPbfName(opts.region));
  const outDir = join(opts.dataDir, "overture", "osm-extract");
  const slug = opts.region.replace(/\//g, "-");
  const filteredPbf = join(outDir, `${slug}-pois.osm.pbf`);

  const filterExpressions: string[] = [];
  for (const filters of Object.values(CATEGORY_FILTERS)) {
    for (const { key, value } of filters) {
      filterExpressions.push(`${key}=${value}`);
    }
  }
  const uniqueFilters = [...new Set(filterExpressions)];

  opts.onProgress?.(`Extracting OSM POIs from ${pbfPath}...`);
  mkdirSync(outDir, { recursive: true });

  // osmium tags-filter only emits OSM formats, so filter to a temp PBF first,
  // then convert that to GeoJSON via osmium export (a single tags-filter →
  // geojson step is rejected by osmium).
  return withOsmiumLocationIndex(opts.region, outDir, async (indexArgs) => {
    try {
      await execa(
        "osmium",
        ["tags-filter", pbfPath, ...uniqueFilters.map((f) => `nwr/${f}`), "-o", filteredPbf, "-O"],
        { stdio: "inherit", cancelSignal: dataWorkerSignal() },
      );
      const stagingTable = "osm_pois__staging";
      opts.onProgress?.("Preparing a fresh OSM POI staging table...");
      await sql.unsafe(`DROP TABLE IF EXISTS "${schema}"."${stagingTable}"`);
      await sql.unsafe(buildOsmPoisTableDDL(schema, stagingTable));

      opts.onProgress?.("Streaming osmium GeoJSON output into PostGIS...");
      let emitted = 0;
      let records: OsmPoiRecord[] = [];
      for await (const line of osmiumFeatureLines(filteredPbf, indexArgs)) {
        let feature: GeoJsonFeature;
        try {
          feature = JSON.parse(line);
        } catch {
          continue;
        }
        const record = featureToOsmPoiRecord(feature);
        if (!record) continue;
        records.push(record);
        emitted += 1;
        if (records.length >= OSM_POIS_INSERT_BATCH) {
          await insertOsmPois(sql, schema, stagingTable, records);
          records = [];
          await opts.onCheckpoint?.(emitted);
          if (emitted % 25_000 === 0) {
            opts.onProgress?.(`Streamed ${emitted} OSM geometries into PostGIS...`);
          }
        }
      }
      await insertOsmPois(sql, schema, stagingTable, records);

      const { count: uniqueCountText } = itemAt(
        await sql.unsafe<{ count: string }[]>(
          `SELECT COUNT(*)::TEXT AS count FROM "${schema}"."${stagingTable}"`,
          [],
        ),
        0,
        "row from the unique OSM POI count query",
      );
      const extracted = Number(uniqueCountText ?? 0);
      opts.onProgress?.(
        `Emitted ${emitted} OSM geometries and retained ${extracted} unique POIs; ` +
          "indexing and publishing the staged snapshot...",
      );
      await publishOsmPoisSnapshot(sql, schema);
      opts.onProgress?.(
        `Published ${extracted} unique OSM POIs to ${schema}.osm_pois ` +
          `(${emitted} geometries emitted).`,
      );

      return { emitted, extracted };
    } finally {
      // This country-scale intermediate is consumed only by `osmium export`.
      // Keeping it provided no resume value and caused silent disk growth.
      cleanupFilteredOsmPbf(filteredPbf, opts.onProgress);
    }
  });
}

/**
 * Exported for testing only: internal helper used by `extractOsmPois`.
 *
 * Computes a representative [lng, lat] point for non-Point geometries.
 * For LineString: mean of all coordinates.
 * For Polygon: mean of the outer ring coordinates.
 * For MultiPolygon: mean of the first polygon's outer ring.
 * Returns null if no usable coordinates are present.
 */
export function representativePoint(geom: {
  type: string;
  coordinates: unknown;
}): [number, number] | null {
  let ring: number[][];
  if (geom.type === "LineString") {
    ring = geom.coordinates as number[][];
  } else if (geom.type === "Polygon") {
    const poly = geom.coordinates as number[][][];
    ring = poly[0] ?? [];
  } else if (geom.type === "MultiPolygon") {
    const multi = geom.coordinates as number[][][][];
    ring = multi[0]?.[0] ?? [];
  } else {
    return null;
  }
  if (ring.length === 0) return null;
  let sumSin = 0;
  let sumCos = 0;
  let sumLat = 0;
  for (const [lngVal, latVal] of ring) {
    if (lngVal === undefined || latVal === undefined) return null;
    const rad = (lngVal * Math.PI) / 180;
    sumSin += Math.sin(rad);
    sumCos += Math.cos(rad);
    sumLat += latVal;
  }
  const meanLng = (Math.atan2(sumSin / ring.length, sumCos / ring.length) * 180) / Math.PI;
  return [meanLng, sumLat / ring.length];
}

const OSM_POIS_INSERT_BATCH = 5_000;

/** Keeps the last geometry emitted for an OSM object within one bounded batch. */
export function deduplicateOsmPoiRecords(records: OsmPoiRecord[]): OsmPoiRecord[] {
  const bySource = new Map<string, OsmPoiRecord>();
  for (const record of records) {
    bySource.set(`${record.osmType}:${record.osmId}`, record);
  }
  return [...bySource.values()];
}

/**
 * Batch-inserts OSM POI records into the fresh staging table.
 * osm_id is BIGINT in the table; OsmPoiRecord.osmId is a numeric string. We
 * parse it with parseInt and pass as a number so postgres-js can send it.
 * Osmium emits each OSM object once; a duplicate therefore fails the staged
 * extract instead of silently hiding a malformed snapshot.
 */
async function insertOsmPois(
  sql: postgres.Sql,
  schema: string,
  table: "osm_pois__staging",
  records: OsmPoiRecord[],
): Promise<void> {
  if (records.length === 0) return;

  for (let i = 0; i < records.length; i += OSM_POIS_INSERT_BATCH) {
    const batch = deduplicateOsmPoiRecords(records.slice(i, i + OSM_POIS_INSERT_BATCH));

    const osmTypes = batch.map((r) => r.osmType);
    const osmIds = batch.map((r) => parseInt(r.osmId, 10));
    const names = batch.map((r) => r.name);
    const lats = batch.map((r) => r.lat);
    const lngs = batch.map((r) => r.lng);
    const h3Cells = batch.map((r) => h3CellToBigint(r.h3R8));
    const categories = batch.map((r) => r.category ?? null);
    const tags = batch.map((r) => JSON.stringify(r.tags));

    await sql.unsafe(
      `INSERT INTO "${schema}"."${table}"
         (osm_type, osm_id, name, geom, h3_r8, category, tags)
       SELECT r.osm_type, r.osm_id, r.name, ST_SetSRID(ST_MakePoint(r.lng, r.lat), 4326),
              r.h3_r8, r.category, r.tags
         FROM UNNEST($1::TEXT[], $2::BIGINT[], $3::TEXT[], $4::DOUBLE PRECISION[],
           $5::DOUBLE PRECISION[], $6::BIGINT[], $7::TEXT[], $8::JSONB[])
           AS r (osm_type, osm_id, name, lat, lng, h3_r8, category, tags)
       ON CONFLICT (osm_type, osm_id) DO UPDATE SET
         name = EXCLUDED.name,
         geom = EXCLUDED.geom,
         h3_r8 = EXCLUDED.h3_r8,
         category = EXCLUDED.category,
         tags = EXCLUDED.tags`,
      [osmTypes, osmIds, names, lats, lngs, h3Cells, categories, tags],
    );
  }
}
