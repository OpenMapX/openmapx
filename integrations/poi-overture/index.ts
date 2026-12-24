import type { BoundingBox, OvertureAddressItem, OvertureSourceItem } from "@openmapx/core";
import {
  captureOvertureFieldContributors,
  cleanOvertureString,
  createPlace,
  normalizeOvertureProvenance,
  OVERTURE_COMMERCIAL_CATEGORIES,
  openMapXCategoryToOvertureConcepts,
  overtureTaxonomyToOpenMapX,
  selectFirstOvertureString,
  selectOvertureAddress,
  selectOvertureName,
  selectOvertureStrings,
} from "@openmapx/core";
import { overtureTaxonomyCategoryEvidence } from "@openmapx/core/places/overtureCategoryMap";
import { OVERTURE_PLACES_SCHEMA_VERSION } from "@openmapx/core/published-data";
import {
  type DatabaseClient,
  httpError,
  type IntegrationContext,
} from "@openmapx/integration-framework";
import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorsForRecords,
  parseContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { registerPlaceResolver } from "@openmapx/place-ids";
import { getCategoryLabel } from "@openmapx/presets";
import type {
  CategoryId,
  PoiSearchOutcome,
  PoiSearchProvider,
  PoiSearchResult,
} from "@openmapx/provider-kit/poi-search";

interface OvertureRow {
  canonical_id?: string | null;
  gers_id: string;
  name: string;
  longitude: number;
  latitude: number;
  basic_category: string | null;
  taxonomy_primary: string | null;
  taxonomy_hierarchy: string[] | null;
  taxonomy_alternates: string[] | null;
  names: OvertureNames | null;
  addresses: OvertureAddressItem[] | null;
  websites: string[] | null;
  socials: string[] | null;
  emails: string[] | null;
  phones: string[] | null;
  brand: OvertureBrand | null;
  sources: OvertureSourceItem[] | null;
  release: string;
}

/** Places of the published release, with the source catalogue it was ingested with. */
interface OverturePlaces {
  rows: OvertureRow[];
  catalogue: Attribution[];
}

interface OvertureNames {
  primary?: string;
  common?: Record<string, string> | null;
}

interface OvertureBrand {
  names?: OvertureNames | null;
  wikidata?: string | null;
}

interface OvertureHealthRow {
  place_count: number | string;
  place_release: string | null;
  state_release: string | null;
  schema_version: number;
  status: string | null;
  phase: string | null;
  updated_at: Date | string | null;
  last_error: string | null;
}

export function localizedOvertureName(
  names: OvertureNames | null,
  fallback: string,
  lang?: string,
): { name: string; variants?: Record<string, string> } {
  const { name, variants } = selectOvertureName(names, fallback, lang);
  return { name, variants };
}

export function normalizeOvertureAddress(addresses: OvertureAddressItem[] | null): {
  address?: string;
  city?: string;
  countryCode?: string;
} {
  const { address, city, countryCode } = selectOvertureAddress(addresses);
  return { address, city, countryCode };
}

function normalizeBrand(brand: OvertureBrand | null, lang?: string) {
  if (!brand) return undefined;
  const selected = selectOvertureName(brand.names ?? null, "", lang);
  if (!selected.name) return undefined;
  const wikidata = cleanOvertureString(brand.wikidata);
  return {
    brand: { name: selected.name, wikidata },
    namePointer: `/brand${selected.property}`,
  };
}

interface SelectedOvertureFields {
  namePointer: string;
  brandNamePointer?: string;
  phonePointer?: string;
  emailPointer?: string;
  websitePointer?: string;
  socialPointers?: string[];
  addressPointers: { address?: string[]; city?: string[]; countryCode?: string[] };
}

function overtureRowToPoiSearchResult(
  row: OvertureRow,
  catalogue: readonly Attribution[],
  requestedCategory?: CategoryId,
  lang?: string,
): PoiSearchResult {
  const localized = selectOvertureName(
    row.names,
    cleanOvertureString(row.name) ?? row.gers_id,
    lang,
  );
  const address = selectOvertureAddress(row.addresses);
  const brandSelection = normalizeBrand(row.brand, lang);
  const brand = brandSelection?.brand;
  const phone = selectFirstOvertureString(row.phones, "/phones");
  const email = selectFirstOvertureString(row.emails, "/emails");
  const website = selectFirstOvertureString(row.websites, "/websites");
  const socials = selectOvertureStrings(row.socials, "/socials");
  const osmTags: Record<string, string> = {};
  if (brand?.name) osmTags.brand = brand.name;
  if (brand?.wikidata) osmTags["brand:wikidata"] = brand.wikidata;

  const category =
    requestedCategory ??
    overtureTaxonomyToOpenMapX({
      basicCategory: row.basic_category,
      primary: row.taxonomy_primary,
      hierarchy: row.taxonomy_hierarchy,
      alternates: row.taxonomy_alternates,
    });

  const result: PoiSearchResult = {
    id: row.canonical_id ?? `overture:${row.gers_id}`,
    gersId: row.gers_id,
    name: localized.name,
    coordinates: [row.longitude, row.latitude],
    category: category ?? undefined,
    address: address.address,
    phone: phone?.value,
    email: email?.value,
    website: website?.value,
    socials: socials?.values,
    brand,
    names: localized.variants,
    provenance: normalizeOvertureProvenance(row.sources, row.release),
    osmTags: Object.keys(osmTags).length > 0 ? osmTags : undefined,
  };
  return captureRowContributors(result, row, catalogue, {
    namePointer: localized.property,
    brandNamePointer: brandSelection?.namePointer,
    phonePointer: phone?.pointer,
    emailPointer: email?.pointer,
    websitePointer: website?.pointer,
    socialPointers: socials?.pointers,
    addressPointers: address.pointers,
  });
}

function captureRowContributors<T extends PoiSearchResult | ReturnType<typeof createPlace>>(
  record: T,
  row: OvertureRow,
  catalogue: readonly Attribution[],
  selected: SelectedOvertureFields,
): T {
  const pointers: Record<string, string[]> = {
    coordinates: ["/geometry"],
    name: [selected.namePointer],
  };
  if (selected.phonePointer) pointers.phone = [selected.phonePointer];
  if (selected.emailPointer) pointers.email = [selected.emailPointer];
  if (selected.websitePointer) pointers.website = [selected.websitePointer];
  if (record.address && selected.addressPointers.address) {
    pointers.address = selected.addressPointers.address;
  }
  if (record.countryCode && selected.addressPointers.countryCode) {
    pointers.countryCode = selected.addressPointers.countryCode;
  }
  if ("city" in record && record.city && selected.addressPointers.city) {
    pointers.city = selected.addressPointers.city;
  }
  if (selected.socialPointers?.length) pointers.socials = selected.socialPointers;
  if (record.names) {
    pointers.names = [];
    for (const key of Object.keys(record.names)) {
      const pointer = `/names/common/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
      pointers[`names.${key}`] = [pointer];
      pointers.names.push(pointer);
    }
  }
  if (record.brand) {
    pointers["brand.name"] = selected.brandNamePointer ? [selected.brandNamePointer] : [];
    pointers.brand = [...pointers["brand.name"]];
    if (record.brand.wikidata) {
      pointers.brand.push("/brand/wikidata");
      pointers["brand.wikidata"] = ["/brand/wikidata"];
    }
  }
  if (record.category)
    pointers.category = overtureTaxonomyCategoryEvidence(
      {
        basicCategory: row.basic_category,
        primary: row.taxonomy_primary,
        hierarchy: row.taxonomy_hierarchy,
        alternates: row.taxonomy_alternates,
      },
      record.category,
    ).propertyPointers;
  for (const key of Object.keys(record.osmTags ?? {})) {
    pointers[`osmTags.${key}`] =
      key === "brand"
        ? selected.brandNamePointer
          ? [selected.brandNamePointer]
          : []
        : key === "brand:wikidata"
          ? ["/brand/wikidata"]
          : (pointers[key] ?? []);
  }
  const captured = captureOvertureFieldContributors(record, row.sources, catalogue, pointers);
  const overture = snapshotContributors(
    catalogue.filter((receipt) => receipt.sourceId === "overture"),
  );
  captured.fieldContributors.gersId = overture;
  if ("ids" in record) {
    captured.fieldContributors["ids.overture"] = overture;
    // A conflation link supplies an OSM identity, not OpenStreetMap field data.
    if (record.ids?.osm) captured.fieldContributors["ids.osm"] = overture;
  }
  captured.contributors = contributorsForRecords(
    Object.values(captured.fieldContributors).map((contributors) => ({ contributors })),
  );
  return captured;
}

/**
 * Rows fetched per bbox query. Ordered nearest-first, so this is a candidate
 * pool the orchestrator narrows further — one row beyond it is fetched so
 * hitting the ceiling is detectable and can be reported as truncation. Kept
 * above the display cap so this augment source still has something to
 * contribute after fusion with OSM.
 */
const OVERTURE_FETCH_LIMIT = 500;

// Data Manager publishes the whole schema atomically. An absent publication
// is expected after a restore. A damaged live schema must still raise an error.
async function hasOvertureSchema(db: DatabaseClient, signal?: AbortSignal): Promise<boolean> {
  const [schema] = await db.execute<{ present: boolean }[]>(
    "SELECT to_regnamespace('overture_places') IS NOT NULL AS present",
    [],
    { signal },
  );
  signal?.throwIfAborted();
  if (!schema) throw new Error("Missing Overture schema check result");
  return schema.present;
}

const OVERTURE_PLACE_COLUMNS = `
      (SELECT 'osm:' || link.osm_type || '/' || link.osm_id::TEXT
       FROM overture_places.poi_conflation_link link
       WHERE link.gers_id = places.gers_id AND link.release = places.release) AS canonical_id,
      gers_id,
      name,
      ST_X(geom) AS longitude,
      ST_Y(geom) AS latitude,
      basic_category,
      taxonomy_primary,
      taxonomy_hierarchy,
      taxonomy_alternates,
      names,
      addresses,
      websites,
      socials,
      emails,
      phones,
      brand,
      sources,
      places.release`;

/**
 * Selects places of the published release, `state`, whose layout is `$1`. The
 * source catalogue is larger than a place and the same for all of them, so it
 * is read once, and in the same statement, so both are of one publication.
 */
async function readOverturePlaces(
  db: DatabaseClient,
  selection: string,
  params: unknown[],
  signal?: AbortSignal,
): Promise<OverturePlaces> {
  const [result] = await db.execute<{ places: OvertureRow[]; sources_catalogue: unknown }[]>(
    `
    WITH state AS (
      SELECT release, sources_catalogue
      FROM overture_places.conflation_state
      WHERE singleton = 1 AND schema_version = $1
    )
    SELECT
      (SELECT sources_catalogue FROM state) AS sources_catalogue,
      (SELECT COALESCE(JSON_AGG(place), '[]'::JSON) FROM (
        SELECT ${OVERTURE_PLACE_COLUMNS}
        FROM overture_places.places
        JOIN state ON state.release = places.release
        ${selection}
      ) AS place) AS places
  `,
    [OVERTURE_PLACES_SCHEMA_VERSION, ...params],
    { signal },
  );
  return {
    rows: result?.places ?? [],
    catalogue: parseContributors(result?.sources_catalogue) ?? [],
  };
}

async function queryOverturePlaces(
  db: DatabaseClient,
  opts: { bbox: BoundingBox; concepts: string[]; signal?: AbortSignal; minConfidence: number },
): Promise<OverturePlaces> {
  if (!(await hasOvertureSchema(db, opts.signal))) {
    // The orchestrator keeps other providers' partial results, or returns
    // unavailable when this is the only provider. Never cache a false zero.
    throw httpError(503, "Overture Places has not been published");
  }
  const { bbox, concepts, minConfidence } = opts;
  return readOverturePlaces(
    db,
    `
        WHERE geom && ST_MakeEnvelope($2, $3, $4, $5, 4326)
          AND (operating_status IS NULL OR operating_status = 'open')
          AND (confidence IS NULL OR confidence >= $7)
          AND (
            basic_category = ANY($6::TEXT[])
            OR taxonomy_primary = ANY($6::TEXT[])
            OR taxonomy_hierarchy && $6::TEXT[]
            OR taxonomy_alternates && $6::TEXT[]
          )
        ORDER BY
          geom <-> ST_SetSRID(ST_MakePoint(($2 + $4) / 2, ($3 + $5) / 2), 4326),
          confidence DESC NULLS LAST,
          ((NULLIF(BTRIM(COALESCE(addresses->0->>'freeform', '')), '') IS NOT NULL)::INT +
           (EXISTS (SELECT 1 FROM unnest(websites) AS v WHERE BTRIM(v) <> ''))::INT +
           (EXISTS (SELECT 1 FROM unnest(phones) AS v WHERE BTRIM(v) <> ''))::INT +
           (EXISTS (SELECT 1 FROM unnest(emails) AS v WHERE BTRIM(v) <> ''))::INT) DESC,
          gers_id
        LIMIT ${OVERTURE_FETCH_LIMIT + 1}`,
    [bbox.west, bbox.south, bbox.east, bbox.north, concepts, minConfidence],
    opts.signal,
  );
}

async function fetchOverturePlaceByGers(db: DatabaseClient, gers: string): Promise<OverturePlaces> {
  if (!(await hasOvertureSchema(db))) return { rows: [], catalogue: [] };
  return readOverturePlaces(db, "WHERE gers_id = $2 LIMIT 1", [gers]);
}

function overtureRowToPlace(row: OvertureRow, catalogue: readonly Attribution[], lang?: string) {
  const localized = selectOvertureName(
    row.names,
    cleanOvertureString(row.name) ?? row.gers_id,
    lang,
  );
  const address = selectOvertureAddress(row.addresses);
  const brandSelection = normalizeBrand(row.brand, lang);
  const brand = brandSelection?.brand;
  const phone = selectFirstOvertureString(row.phones, "/phones");
  const email = selectFirstOvertureString(row.emails, "/emails");
  const website = selectFirstOvertureString(row.websites, "/websites");
  const socials = selectOvertureStrings(row.socials, "/socials");
  const osmTags: Record<string, string> = {};
  if (brand?.name) osmTags.brand = brand.name;
  if (brand?.wikidata) osmTags["brand:wikidata"] = brand.wikidata;
  if (email?.value) osmTags.email = email.value;

  const category = overtureTaxonomyToOpenMapX({
    basicCategory: row.basic_category,
    primary: row.taxonomy_primary,
    hierarchy: row.taxonomy_hierarchy,
    alternates: row.taxonomy_alternates,
  });

  const osmId = row.canonical_id?.match(/^osm:((?:node|way|relation)\/\d+)$/)?.[1];
  const place = createPlace({
    primaryScheme: osmId ? "osm" : "overture",
    ids: { overture: row.gers_id, ...(osmId ? { osm: osmId } : {}) },
    name: localized.name,
    address: address.address ?? "",
    city: address.city,
    countryCode: address.countryCode,
    coordinates: [row.longitude, row.latitude],
    category: category ?? undefined,
    categoryLabel: category ? getCategoryLabel(category, undefined, lang) : undefined,
    phone: phone?.value,
    email: email?.value,
    website: website?.value,
    socials: socials?.values,
    brand,
    names: localized.variants,
    provenance: normalizeOvertureProvenance(row.sources, row.release),
    osmTags: Object.keys(osmTags).length > 0 ? osmTags : undefined,
  });
  return captureRowContributors(place, row, catalogue, {
    namePointer: localized.property,
    brandNamePointer: brandSelection?.namePointer,
    phonePointer: phone?.pointer,
    emailPointer: email?.pointer,
    websitePointer: website?.pointer,
    socialPointers: socials?.pointers,
    addressPointers: address.pointers,
  });
}

let boundDb: DatabaseClient | undefined;

function bindDb(db: DatabaseClient): void {
  boundDb = db;
}

export const overtureProvider: PoiSearchProvider = {
  id: "overture",
  categories: [...OVERTURE_COMMERCIAL_CATEGORIES],
  // Overture fills gaps in OSM; it never supplies the authoritative set.
  fusionRole: "augment",
  async search(category, bbox, options): Promise<PoiSearchOutcome> {
    const concepts = openMapXCategoryToOvertureConcepts(category);
    if (!concepts.length) return { results: [], truncated: false };
    if (!boundDb) return { results: [], truncated: false };
    const { rows, catalogue } = await queryOverturePlaces(boundDb, {
      bbox,
      concepts,
      signal: options?.signal,
      // Calibrated to 0.5 (was 0.7): the sweep showed 0.7 excludes most genuine
      // places; matches the offline conflation candidate floor.
      minConfidence: 0.5,
    });
    options?.signal?.throwIfAborted();
    const truncated = rows.length > OVERTURE_FETCH_LIMIT;
    const kept = truncated ? rows.slice(0, OVERTURE_FETCH_LIMIT) : rows;
    return {
      results: kept.map((row) =>
        overtureRowToPoiSearchResult(row, catalogue, category as CategoryId, options?.lang),
      ),
      truncated,
    };
  },
};

export function setup(ctx: IntegrationContext): void {
  const db = ctx.db;
  if (!db) {
    ctx.log.warn("[poi-overture] ctx.db undefined — manifest must require postgis");
    return;
  }
  bindDb(db);

  ctx.registerHealthCheck(async () => {
    try {
      const rows = await db.execute<OvertureHealthRow[]>(
        `SELECT
           state.place_count,
           (SELECT release FROM overture_places.places LIMIT 1) AS place_release,
           state.release AS state_release, state.schema_version, state.status, state.phase,
           state.updated_at, state.last_error
         FROM overture_places.conflation_state AS state
         WHERE state.singleton = 1`,
      );
      const state = rows[0];
      if (!state || Number(state.place_count) <= 0) {
        return { status: "down" as const, error: "overture_places is empty" };
      }
      if (state.place_release !== state.state_release) {
        return {
          status: "down" as const,
          error: `Overture release mismatch: places=${state.place_release}, state=${state.state_release}`,
        };
      }
      if (state.schema_version !== OVERTURE_PLACES_SCHEMA_VERSION) {
        return {
          status: "down" as const,
          error: "Overture places have an outdated layout and await their rebuild",
        };
      }
      const updatedAt = state.updated_at ? new Date(state.updated_at).getTime() : 0;
      if (
        state.status === "running" &&
        (!Number.isFinite(updatedAt) || Date.now() - updatedAt > 30 * 60 * 1000)
      ) {
        return {
          status: "up" as const,
          error: `Places available; conflation ${state.phase ?? "unknown"} heartbeat is stale`,
        };
      }
      if (state.status !== "completed" || state.phase !== "complete") {
        return {
          status: "up" as const,
          error:
            `Places available; conflation is ${state.status ?? "unknown"}` +
            (state.phase ? ` in ${state.phase}` : "") +
            (state.last_error ? `: ${state.last_error}` : ""),
        };
      }
      return { status: "up" as const };
    } catch {
      return { status: "down" as const, error: "overture_places not ingested" };
    }
  });

  ctx.registerPoiSearchProvider(overtureProvider);

  registerPlaceResolver("overture", async (gers, rctx) => {
    const { rows, catalogue } = await fetchOverturePlaceByGers(db, gers);
    return rows[0] ? overtureRowToPlace(rows[0], catalogue, rctx.lang) : null;
  });
}
