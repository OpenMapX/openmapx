import type { AmbientRegion } from "./ambient-places-region";

export {
  AMBIENT_GENERATION_PATTERN,
  AMBIENT_GERMANY_REGION,
  AMBIENT_PLANET_REGION,
  type AmbientRegion,
  validateAmbientRegion,
} from "./ambient-places-region";

import { type Attribution, OPENSTREETMAP_ATTRIBUTION } from "@openmapx/mobility-core/attribution";
import {
  contributorsForRecordFields,
  contributorsForRecords,
  type FieldContributors,
  parseContributors,
  readCapturedContributors,
  readCapturedFieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import { overtureTaxonomyCategoryEvidence } from "./places/overtureCategoryMap";
import { type OvertureSourceItem, overtureDatasetSourceId } from "./places/overtureSource";
import type { CategoryPlace } from "./types/category";
import type { Place } from "./types/place";
import { haversineDistance } from "./utils/coordinates";

export const AMBIENT_POLICY_VERSION = 1;
export const AMBIENT_FORMAT_VERSION = 1;
/** Generic Overture receipt for an ambient record that carries no captured contributors. */
const AMBIENT_OVERTURE_ATTRIBUTION: Readonly<Attribution> = Object.freeze({
  sourceId: "overture",
  name: "Overture Maps",
  url: "https://overturemaps.org",
  licensing: {
    version: 1,
    bindings: [
      {
        scope: "data",
        subject: "Data",
        license: {
          kind: "spdx",
          expression: "CDLA-Permissive-2.0",
          url: "https://cdla.dev/permissive-2-0/",
        },
      },
    ],
  } as const,
});
export const AMBIENT_MAX_AGE_MS = 90 * 86400_000;
export const AMBIENT_LIMITS = {
  places: 100_000,
  countryPlaces: 20_000_000,
  countryBatch: 2_000,
  generations: 8,
  tileFeatures: 256,
  tileBytes: 128 * 1024,
  minZoom: 13,
  maxZoom: 18,
  cacheSeconds: 7 * 86400,
} as const;
export interface AmbientPlace {
  id: string;
  gersId?: string;
  name: string;
  names: Record<string, string>;
  coordinates: [number, number];
  category: string;
  rank: number;
  minZoom: number;
  tenant: boolean;
  sources: "osm" | "overture" | "osm,overture";
  contributors?: Attribution[];
  fieldContributors?: FieldContributors;
  sourceLineage?: { sources: readonly OvertureSourceItem[]; release?: string };
}
export interface AmbientManifest {
  version: typeof AMBIENT_FORMAT_VERSION;
  policyVersion: number;
  generation: string;
  publishedAt: string;
  region: AmbientRegion;
  placeCount: number;
  enabled: boolean;
  sources: {
    osm: { region: string; epoch: string; publishedAt: string; count: number };
    overture: { region: string; release: string; publishedAt: string; count: number } | null;
  };
}
export interface AmbientBuildProgress {
  phase: "osm" | "overture" | "validate";
  processed: number;
  batches: number;
  placeCount: number;
}
/** Operator-only durable global candidate; never included in public discovery. */
export interface AmbientPlanetCandidate {
  generation: string;
  status: "running" | "failed" | "completed";
  checkpoint: AmbientBuildProgress;
  error: string | null;
  startedAt: string;
  updatedAt: string;
}
export interface AmbientOsmRow {
  osm_type: string;
  osm_id: string;
  name: string;
  lng: number;
  lat: number;
  category: string | null;
  importance: number;
  tags: Record<string, string>;
}
export interface AmbientOvertureRow {
  gers_id: string;
  name: string;
  longitude: number;
  latitude: number;
  basic_category: string | null;
  taxonomy_primary?: string | null;
  taxonomy_hierarchy?: string[] | null;
  taxonomy_alternates?: string[] | null;
  names?: { common?: Record<string, string> | null } | null;
  confidence: number | null;
  operating_status: string | null;
  sources?: OvertureSourceItem[] | null;
  sources_catalogue: Attribution[];
  release?: string;
}

const aliases: Record<string, string> = {
  hospitals: "hospital",
  doctors: "doctor",
  pharmacies: "pharmacy",
  restaurants: "restaurant",
  cafes: "cafe",
  banks: "bank",
  hotels: "hotel",
  supermarkets: "supermarket",
  bakeries: "bakery",
  museums: "museum",
  coffee_shop: "cafe",
  railway_station: "station",
  townhall: "townhall",
};
export function ambientCategory(value: string): string {
  const raw = value.split("/").at(-1) ?? value;
  return aliases[raw] ?? raw;
}
const essential = new Set([
  "hospital",
  "doctor",
  "pharmacy",
  "station",
  "aerodrome",
  "townhall",
  "library",
  "police",
  "fire_station",
]);
const everyday = new Set([
  "restaurant",
  "cafe",
  "bank",
  "hotel",
  "supermarket",
  "bakery",
  "fuel",
  "gas_station",
  "shop",
  "dentist",
  "post_office",
]);
const OSM_RECEIPTS: readonly Attribution[] = Object.freeze(
  snapshotContributors([OPENSTREETMAP_ATTRIBUTION]),
);
const NAME_PRIMARY_POINTERS: readonly string[] = Object.freeze(["/names/primary"]);
const NAME_DE_POINTERS: readonly string[] = Object.freeze(["/names/common/de"]);
const NAME_EN_POINTERS: readonly string[] = Object.freeze(["/names/common/en"]);
const GEOMETRY_POINTERS: readonly string[] = Object.freeze(["/geometry"]);
const BASIC_CATEGORY_POINTERS: readonly string[] = Object.freeze(["/basic_category"]);
const EMPTY_POINTERS: readonly string[] = Object.freeze([]);

interface CachedOvertureCatalogue {
  readonly dedupedCatalogue: readonly Attribution[];
  readonly overtureReceipts: readonly Attribution[];
}

const cachedOvertureCatalogues = new WeakMap<object, CachedOvertureCatalogue>();

function isDeeplyFrozenPlain(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || typeof value !== "object") return true;
  if (seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) return false;
  } else {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
  }
  seen.add(value);
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || "get" in desc || "set" in desc) return false;
    if (!isDeeplyFrozenPlain(desc.value, seen)) return false;
  }
  return true;
}

function cloneOvertureSources(
  sources: readonly OvertureSourceItem[] | null | undefined,
): OvertureSourceItem[] {
  if (!sources || sources.length === 0) return [];
  const out = new Array<OvertureSourceItem>(sources.length);
  for (let i = 0; i < sources.length; i++) {
    const item = sources[i];
    if (
      item === null ||
      typeof item !== "object" ||
      Object.getPrototypeOf(item) !== Object.prototype
    ) {
      return structuredClone(sources as OvertureSourceItem[]);
    }
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(item)) {
      if (key === "__proto__") return structuredClone(sources as OvertureSourceItem[]);
      const value = (item as Record<string, unknown>)[key];
      if (
        value !== null &&
        typeof value !== "string" &&
        typeof value !== "number" &&
        typeof value !== "boolean" &&
        typeof value !== "undefined"
      ) {
        return structuredClone(sources as OvertureSourceItem[]);
      }
      copy[key] = value;
    }
    out[i] = copy as OvertureSourceItem;
  }
  return out;
}

function propertyMatchesPointer(pointer: string, property: string): boolean {
  return (
    property === "" ||
    pointer === property ||
    (pointer.length > property.length &&
      pointer.charCodeAt(property.length) === 47 &&
      pointer.startsWith(property))
  );
}

function overtureFieldReceipts(
  sources: readonly OvertureSourceItem[] | null | undefined,
  resolved: CachedOvertureCatalogue,
  pointers: readonly string[],
): Attribution[] {
  if (pointers.length === 0) return [];
  if (!sources || sources.length === 0) return resolved.overtureReceipts.slice();
  let extraIds: Set<string> | null = null;
  for (const pointer of pointers) {
    let specificity = -1;
    for (const source of sources) {
      const prop = source.property;
      if (typeof prop === "string" && propertyMatchesPointer(pointer, prop)) {
        if (prop.length > specificity) specificity = prop.length;
      }
    }
    if (specificity < 0) continue;
    for (const source of sources) {
      const prop = source.property;
      if (
        typeof prop === "string" &&
        prop.length === specificity &&
        propertyMatchesPointer(pointer, prop) &&
        source.dataset?.trim()
      ) {
        const sourceId = overtureDatasetSourceId(source.dataset);
        if (sourceId !== "overture") {
          if (extraIds === null) extraIds = new Set<string>();
          extraIds.add(sourceId);
        }
      }
    }
  }
  if (extraIds === null) return resolved.overtureReceipts.slice();
  const out: Attribution[] = [];
  for (const receipt of resolved.dedupedCatalogue) {
    if (receipt.sourceId === "overture" || extraIds.has(receipt.sourceId)) {
      out.push(receipt);
    }
  }
  return out;
}

function label(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  // Every Unicode code point takes 1 or 2 UTF-16 code units, so <= 120 code
  // units always has <= 120 code points and never needs truncation.
  if (trimmed.length <= 120) return trimmed;
  let cpCount = 0;
  let idx = 0;
  while (idx < trimmed.length && cpCount < 120) {
    const code = trimmed.charCodeAt(idx);
    if (code >= 0xd800 && code <= 0xdbff && idx + 1 < trimmed.length) {
      const next = trimmed.charCodeAt(idx + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        idx += 2;
        cpCount++;
        continue;
      }
    }
    idx++;
    cpCount++;
  }
  return trimmed.slice(0, idx);
}
function point(lng: number, lat: number): boolean {
  return (
    Number.isFinite(lng) &&
    Number.isFinite(lat) &&
    Math.abs(lng) <= 180 &&
    Math.abs(lat) <= 85.051129
  );
}
const culturalDestinations = new Set([
  "place_of_worship",
  "museum",
  "gallery",
  "castle",
  "monument",
  "archaeological_site",
  "attraction",
]);
function landmarkZoom(category: string, tags: Record<string, string>): 14 | 15 | null {
  if (!culturalDestinations.has(ambientCategory(category))) return null;
  const identified =
    /^Q[1-9]\d*$/.test(tags.wikidata ?? "") ||
    /^[a-z]{2,3}(?:-[a-z]+)?:\S/.test(tags.wikipedia ?? "");
  if (!identified) return null;
  const heritage = /^(?:[1-9]|10|yes)$/.test(tags.heritage ?? "");
  const designated =
    tags.building === "cathedral" ||
    tags["church:type"] === "cathedral" ||
    ["yes", "minor", "major"].includes(tags.basilica ?? "");
  if (!heritage && !designated) return null;
  return designated || /^[1-3]$/.test(tags.heritage ?? "") ? 14 : 15;
}
/**
 * Maps Overture confidence in [0.5, 1.0] into importance [0, 0.49] so Overture
 * gaps occupy sub-ranks 0..49 within each tier, strictly below OSM's 50..99.
 */
export function overtureRankImportance(confidence: number): number {
  if (!Number.isFinite(confidence)) return 0;
  return Math.min(0.49, Math.max(0, (confidence - 0.5) * 0.98));
}
function policy(
  category: string,
  importance: number,
  tenant: boolean,
  landmark: 14 | 15 | null = null,
) {
  const c = ambientCategory(category);
  const tier = essential.has(c)
    ? 3
    : landmark
      ? 2.5
      : everyday.has(c) || category.startsWith("shop/")
        ? 2
        : 1;
  return {
    rank:
      tier * 1000 +
      Math.round(Math.max(0, Math.min(1, Number.isFinite(importance) ? importance : 0)) * 99),
    minZoom: tenant ? 18 : tier === 3 ? 13 : (landmark ?? (tier === 2 ? 15 : 16)),
  };
}
export function ambientPlaceFromOsm(row: AmbientOsmRow): AmbientPlace | null {
  const name = label(row.name);
  if (
    !name ||
    !row.category?.trim() ||
    !point(row.lng, row.lat) ||
    (row.osm_type !== "node" && row.osm_type !== "way" && row.osm_type !== "relation") ||
    !/^\d+$/.test(row.osm_id)
  )
    return null;
  const rawTags: unknown = row.tags ?? {};
  if (!rawTags || typeof rawTags !== "object" || Array.isArray(rawTags)) return null;
  const tags = rawTags as Record<string, string>;
  if (tags.access === "private") return null;
  for (const key in tags) {
    if (!Object.hasOwn(tags, key)) continue;
    const value = tags[key];
    if (typeof value !== "string") return null;
    const c = key.charCodeAt(0);
    if (c === 100) {
      if (
        (value === "yes" && (key === "disused" || key === "demolished")) ||
        key.startsWith("disused:") ||
        key.startsWith("demolished:")
      )
        return null;
    } else if (c === 97) {
      if ((value === "yes" && key === "abandoned") || key.startsWith("abandoned:")) return null;
    } else if (c === 114) {
      if ((value === "yes" && key === "removed") || key.startsWith("removed:")) return null;
    } else if (c === 99) {
      if ((value === "yes" && key === "closed") || key.startsWith("closed:")) return null;
    }
  }
  const category = row.category ?? "place";
  const landmark = landmarkZoom(category, tags);
  // An explicitly mapped whole cultural building is a destination, not an
  // interior tenant. Its level is not a promise about ground-floor entrances.
  const wholeBuilding =
    landmark !== null &&
    row.osm_type !== "node" &&
    (tags.building === "cathedral" ||
      tags.building === "church" ||
      tags.building === "castle" ||
      tags.building === "museum") &&
    !tags.indoor &&
    !tags["building:part"];
  const tenant =
    !wholeBuilding &&
    ((tags.level !== undefined && tags.level !== "0" && tags.level !== "0.0") ||
      (tags.floor !== undefined && tags.floor !== "0" && tags.floor !== "0.0"));
  const names: Record<string, string> = {};
  const nameDe = label(tags["name:de"]);
  if (nameDe) names.de = nameDe;
  const nameEn = label(tags["name:en"]);
  if (nameEn) names.en = nameEn;
  const fieldContributors: Record<string, Attribution[]> = {
    name: OSM_RECEIPTS.slice(),
    ...(nameDe ? { "names.de": OSM_RECEIPTS.slice() } : {}),
    ...(nameEn ? { "names.en": OSM_RECEIPTS.slice() } : {}),
    coordinates: OSM_RECEIPTS.slice(),
    category: OSM_RECEIPTS.slice(),
    id: OSM_RECEIPTS.slice(),
  };
  return {
    id: `osm:${row.osm_type}/${row.osm_id}`,
    name,
    names,
    coordinates: [row.lng, row.lat],
    category: ambientCategory(category),
    ...policy(category, row.importance, tenant, landmark),
    tenant,
    sources: "osm",
    contributors: OSM_RECEIPTS.slice(),
    fieldContributors,
  };
}
export function ambientPlaceFromOverture(row: AmbientOvertureRow): AmbientPlace | null {
  const name = label(row.name);
  if (
    !name ||
    !row.gers_id ||
    !point(row.longitude, row.latitude) ||
    row.operating_status !== "open" ||
    row.confidence === null ||
    !Number.isFinite(row.confidence) ||
    row.confidence < 0.5
  )
    return null;
  const names: Record<string, string> = {};
  const nameDe = label(row.names?.common?.de);
  if (nameDe) names.de = nameDe;
  const nameEn = label(row.names?.common?.en);
  if (nameEn) names.en = nameEn;
  const categoryEvidence = overtureTaxonomyCategoryEvidence({
    basicCategory: row.basic_category,
    primary: row.taxonomy_primary,
    hierarchy: row.taxonomy_hierarchy,
    alternates: row.taxonomy_alternates,
  });
  const category = ambientCategory(categoryEvidence.category ?? row.basic_category ?? "place");
  const resolved = resolveOvertureCatalogue(row);
  const sourceLineage = { sources: cloneOvertureSources(row.sources), release: row.release };
  const fieldContributors: Record<string, Attribution[]> = {
    name: overtureFieldReceipts(row.sources, resolved, NAME_PRIMARY_POINTERS),
  };
  if (nameDe) {
    fieldContributors["names.de"] = overtureFieldReceipts(row.sources, resolved, NAME_DE_POINTERS);
  }
  if (nameEn) {
    fieldContributors["names.en"] = overtureFieldReceipts(row.sources, resolved, NAME_EN_POINTERS);
  }
  fieldContributors.coordinates = overtureFieldReceipts(row.sources, resolved, GEOMETRY_POINTERS);
  fieldContributors.category = overtureFieldReceipts(
    row.sources,
    resolved,
    categoryEvidence.category
      ? categoryEvidence.propertyPointers
      : row.basic_category
        ? BASIC_CATEGORY_POINTERS
        : EMPTY_POINTERS,
  );
  fieldContributors.gersId = resolved.overtureReceipts.slice();

  const contributors: Attribution[] = [];
  const seen = resolved.dedupedCatalogue.length > 16 ? new Set<Attribution>() : null;
  for (const field in fieldContributors) {
    if (!Object.hasOwn(fieldContributors, field)) continue;
    const group = fieldContributors[field];
    if (!group) continue;
    for (const receipt of group) {
      if (seen !== null) {
        if (seen.has(receipt)) continue;
        seen.add(receipt);
        contributors.push(receipt);
      } else if (!contributors.includes(receipt)) {
        contributors.push(receipt);
      }
    }
  }

  return {
    id: `overture:${row.gers_id}`,
    gersId: row.gers_id,
    name,
    names,
    coordinates: [row.longitude, row.latitude],
    category,
    ...policy(category, overtureRankImportance(row.confidence), false),
    tenant: false,
    sources: "overture",
    fieldContributors,
    contributors,
    sourceLineage,
  };
}
export function mergeAmbientPlaces(
  osm: AmbientPlace[],
  overture: AmbientPlace[],
  links: Map<string, string>,
  excludedOsm: ReadonlySet<string> = new Set(),
  identityEvidence: ReadonlyMap<string, AmbientOvertureIdentityEvidence> = new Map(),
): AmbientPlace[] {
  if (links.size === 0) {
    const result = osm.slice();
    for (const p of overture) {
      if (!p.gersId) continue;
      result.push(p);
    }
    return result.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id, "en"));
  }
  const byGers = new Map<string | undefined, AmbientPlace>();
  for (const p of overture) byGers.set(p.gersId, p);
  const consumed = new Set<string>();
  const result = new Array<AmbientPlace>(osm.length);
  for (let i = 0; i < osm.length; i++) {
    const p = osm[i];
    if (!p) continue;
    const gersId = links.get(p.id);
    if (!gersId) {
      result[i] = p;
      continue;
    }
    consumed.add(gersId);
    const o = byGers.get(gersId);
    const identity = o ?? identityEvidence.get(gersId);
    const gersContributors = identity?.fieldContributors?.gersId;
    // An accepted GERS alias must keep the Overture receipt that identifies it.
    if (gersContributors === undefined)
      throw new Error(`Linked Overture identity ${gersId} has no captured attribution`);
    let fieldContributors: Record<string, readonly Attribution[]> | undefined;
    if (p.fieldContributors !== undefined || o?.fieldContributors !== undefined) {
      fieldContributors = { ...p.fieldContributors };
      if (o?.names) {
        for (const lang in o.names) {
          if (!Object.hasOwn(o.names, lang) || p.names[lang]) continue;
          fieldContributors[`names.${lang}`] =
            o.fieldContributors?.[`names.${lang}`] ?? o.contributors ?? [];
        }
      }
      fieldContributors.gersId = gersContributors;
    }
    result[i] = {
      ...p,
      gersId,
      names: { ...o?.names, ...p.names },
      sources: o ? ("osm,overture" as const) : ("osm" as const),
      fieldContributors,
      contributors: fieldContributors
        ? contributorsForRecords(
            Object.values(fieldContributors).map((contributors) => ({ contributors })),
          )
        : snapshotContributors(p.contributors ?? [], gersContributors),
      sourceLineage: identity?.sourceLineage,
    };
  }
  const canonicalByGers = new Map<string, string>();
  for (const [id, gers] of links) canonicalByGers.set(gers, id);
  for (const p of overture) {
    if (!p.gersId || consumed.has(p.gersId)) continue;
    const canonicalId = canonicalByGers.get(p.gersId);
    if (canonicalId && excludedOsm.has(canonicalId)) continue;
    result.push(canonicalId ? { ...p, id: canonicalId } : p);
  }
  return result.sort((a, b) => b.rank - a.rank || a.id.localeCompare(b.id, "en"));
}
export type AmbientOvertureIdentityEvidence = Pick<
  AmbientPlace,
  "fieldContributors" | "sourceLineage"
>;
/** Accepted GERS identity does not depend on eligibility of display fields. */
export function ambientOvertureIdentityEvidence(
  row: Pick<AmbientOvertureRow, "gers_id" | "sources" | "sources_catalogue" | "release">,
): AmbientOvertureIdentityEvidence {
  const { overtureReceipts } = resolveOvertureCatalogue(row);
  return {
    fieldContributors: {
      gersId: overtureReceipts.slice(),
    },
    sourceLineage: { sources: cloneOvertureSources(row.sources), release: row.release },
  };
}
/** Every ingested Overture row carries its source catalogue; a row without one is refused. */
function resolveOvertureCatalogue(
  row: Pick<AmbientOvertureRow, "gers_id" | "sources_catalogue">,
): CachedOvertureCatalogue {
  const raw: unknown = row.sources_catalogue;
  if (Array.isArray(raw)) {
    const cached = cachedOvertureCatalogues.get(raw);
    if (cached !== undefined) return cached;
    const parsed = parseContributors(raw);
    if (parsed === undefined)
      throw new Error(
        `Overture place ${row.gers_id} has no valid sources catalogue; re-pull and re-ingest the Overture release`,
      );
    const dedupedCatalogue = snapshotContributors(parsed);
    const entry: CachedOvertureCatalogue = {
      dedupedCatalogue,
      overtureReceipts: dedupedCatalogue.filter((receipt) => receipt.sourceId === "overture"),
    };
    if (isDeeplyFrozenPlain(raw)) {
      cachedOvertureCatalogues.set(raw, entry);
    }
    return entry;
  }
  const parsed = parseContributors(raw);
  if (parsed === undefined)
    throw new Error(
      `Overture place ${row.gers_id} has no valid sources catalogue; re-pull and re-ingest the Overture release`,
    );
  const dedupedCatalogue = snapshotContributors(parsed);
  return {
    dedupedCatalogue,
    overtureReceipts: dedupedCatalogue.filter((receipt) => receipt.sourceId === "overture"),
  };
}
/** The language subtag of a locale such as `de-CH`. */
function localeLanguage(locale: string): string {
  return locale.split("-")[0] ?? locale;
}

export function ambientPlaceToCategoryPlace(place: AmbientPlace, locale: string): CategoryPlace {
  return {
    id: place.id,
    gersId: place.gersId,
    name: place.names[localeLanguage(locale)] || place.name,
    names: place.names,
    coordinates: place.coordinates,
    category: place.category,
    contributors: ambientPlaceContributors(place, locale),
    fieldContributors:
      place.fieldContributors === undefined
        ? undefined
        : {
            ...place.fieldContributors,
            name:
              place.fieldContributors[
                place.names[localeLanguage(locale)] ? `names.${localeLanguage(locale)}` : "name"
              ] ?? [],
          },
  };
}
/** Fields represented by the placed label, position, category and identity. */
export function ambientPlaceContributors(place: AmbientPlace, locale: string): Attribution[] {
  if (place.contributors !== undefined || place.fieldContributors !== undefined)
    return contributorsForRecordFields(place, [
      place.names[localeLanguage(locale)] ? `names.${localeLanguage(locale)}` : "name",
      "coordinates",
      "category",
      "id",
      "gersId",
    ]);
  return snapshotContributors(
    ...(place.sources.includes("osm") ? [[OPENSTREETMAP_ATTRIBUTION]] : []),
    ...(place.sources.includes("overture") ? [[AMBIENT_OVERTURE_ATTRIBUTION]] : []),
  );
}
export function ambientIdentityKeys(
  place: Pick<Place, "id" | "ids"> | Pick<CategoryPlace, "id" | "gersId">,
): string[] {
  const ids = "ids" in place ? place.ids : undefined;
  const gers = "gersId" in place ? place.gersId : (ids?.overture ?? ids?.gers);
  return [place.id, ...(gers ? [`overture:${gers}`] : []), ...(ids?.osm ? [`osm:${ids.osm}`] : [])];
}
export interface AmbientBasemapLabel {
  key: string;
  name: string;
  coordinates: [number, number];
  category?: string;
  osmId?: string;
}
export function matchAmbientBasemap(
  places: AmbientPlace[],
  labels: AmbientBasemapLabel[],
): Map<string, AmbientPlace> {
  const matches = new Map<string, AmbientPlace>();
  const normalize = (s: string) => s.trim().normalize("NFKC").toLocaleLowerCase("de");
  const byName = new Map<string, AmbientPlace[]>();
  const byId = new Map(places.map((p) => [p.id, p]));
  for (const p of places)
    if (!p.tenant)
      for (const name of new Set([p.name, ...Object.values(p.names)].map(normalize))) {
        const bucket = byName.get(name) ?? [];
        bucket.push(p);
        byName.set(name, bucket);
      }
  for (const l of labels) {
    if (l.osmId) {
      const exact = byId.get(l.osmId);
      if (exact) matches.set(l.key, exact);
      continue;
    }
    const candidates = (byName.get(normalize(l.name)) ?? []).filter(
      (p) =>
        l.category &&
        ambientCategory(l.category) === p.category &&
        // OSM outlines and vector-tile points can use slightly different representatives.
        haversineDistance(p.coordinates, l.coordinates) <= 10,
    );
    const [only] = candidates;
    if (candidates.length === 1 && only) matches.set(l.key, only);
  }
  return matches;
}
/** Only schema-versioned, public properties are read from a vector feature. */
export function ambientPlaceFromTile(
  properties: Record<string, unknown>,
  coordinates: number[],
): AmbientPlace | null {
  // MapLibre projects buffered seam features into the neighbouring world copy.
  // Normalize at this decoding boundary; source ingestion keeps strict bounds.
  let [longitude] = coordinates;
  const latitude = coordinates[1];
  if (longitude === undefined || latitude === undefined) return null;
  if (Number.isFinite(longitude) && (longitude < -180 || longitude > 180))
    longitude = ((((longitude + 180) % 360) + 360) % 360) - 180;
  if (
    typeof properties.id !== "string" ||
    !/^(osm:(node|way|relation)\/\d+|overture:.+)$/.test(properties.id) ||
    typeof properties.name !== "string" ||
    !point(longitude, latitude)
  )
    return null;
  return {
    id: properties.id,
    gersId:
      typeof properties.gers_id === "string" && properties.gers_id ? properties.gers_id : undefined,
    name: properties.name,
    names: {
      ...(properties.name_de ? { de: String(properties.name_de) } : {}),
      ...(properties.name_en ? { en: String(properties.name_en) } : {}),
    },
    coordinates: [longitude, latitude],
    category: String(properties.category ?? "place"),
    rank: Number(properties.rank),
    minZoom: Number(properties.min_zoom),
    tenant: properties.tenant === true || properties.tenant === 1,
    sources:
      properties.sources === "osm,overture"
        ? "osm,overture"
        : properties.sources === "overture"
          ? "overture"
          : "osm",
    ...(Number(properties.format_version) === AMBIENT_FORMAT_VERSION
      ? {
          contributors: readCapturedContributors(properties._mapAttributions) ?? [],
          fieldContributors: readCapturedFieldContributors(properties.field_contributors),
          sourceLineage: parseAmbientSourceLineage(properties.source_lineage),
        }
      : {}),
  };
}
function parseAmbientSourceLineage(value: unknown): AmbientPlace["sourceLineage"] {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (
    !value ||
    typeof value !== "object" ||
    !Array.isArray((value as { sources?: unknown }).sources)
  )
    return undefined;
  return structuredClone(value) as AmbientPlace["sourceLineage"];
}
