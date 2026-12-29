import type { Attribution } from "@openmapx/mobility-core/attribution";
import {
  contributorKey,
  type FieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { PoiSearchResult } from "../types/category";
import type { PlaceProvenance } from "../types/place";
import { parsePhones, websiteDomain } from "../utils/geo-server";
import { type ConflationPoint, type ConflationThresholds, conflate } from "./poiConflation";

/**
 * Derives the link-table key (`${osm_type}/${osm_id}`) from an OSM result id.
 * OSM results use the format `osm:${type}/${id}` (e.g. `osm:node/1234`).
 * Returns null when the id does not follow this pattern.
 */
function osmResultLinkKey(id: string): string | null {
  if (!id.startsWith("osm:")) return null;
  const rest = id.slice(4);
  if (!rest.includes("/")) return null;
  return rest;
}

const GAP_FILLED_FIELDS = [
  "name",
  "openingHours",
  "openingHoursSource",
  "countryCode",
  "phone",
  "email",
  "website",
  "socials",
  "address",
  "brand",
  "names",
  "category",
] as const;

interface OwnerContributorResolver {
  readonly base: Attribution[] | undefined;
  readonly fc: FieldContributors | undefined;
  readonly resolved: Map<string, Attribution[]> | undefined;
  readonly dottedEntries: readonly [string, Attribution[]][] | undefined;
}

function prepareOwnerContributors(owner: PoiSearchResult): OwnerContributorResolver {
  const fc = owner.fieldContributors;
  if (fc === undefined) {
    return {
      base: snapshotContributors(owner.contributors ?? []),
      fc: undefined,
      resolved: undefined,
      dottedEntries: undefined,
    };
  }
  const resolved = new Map<string, Attribution[]>();
  let dottedEntries: [string, Attribution[]][] | undefined;
  for (const key of Object.keys(fc)) {
    if (key.includes(".")) {
      const receipts = fc[key];
      if (receipts !== undefined) {
        const snap = snapshotContributors(receipts);
        resolved.set(key, snap);
        dottedEntries ??= [];
        dottedEntries.push([key, snap]);
      }
    }
  }
  return { base: undefined, fc, resolved, dottedEntries };
}

function resolveFieldReceipts(owner: OwnerContributorResolver, field: string): Attribution[] {
  if (owner.base !== undefined) return owner.base.slice();
  const fc = owner.fc;
  const resolved = owner.resolved;
  if (!fc || !resolved) return [];
  let key = field;
  while (key) {
    const cached = resolved.get(key);
    if (cached !== undefined) return cached.slice();
    const raw = fc[key];
    if (raw !== undefined) {
      const snap = snapshotContributors(raw);
      resolved.set(key, snap);
      return snap.slice();
    }
    const dot = key.lastIndexOf(".");
    if (dot < 0) break;
    key = key.slice(0, dot);
  }
  return [];
}

function captureFieldInto(
  fields: Record<string, Attribution[]>,
  targetField: string,
  owner: OwnerContributorResolver,
  sourceField = targetField,
): void {
  fields[targetField] = resolveFieldReceipts(owner, sourceField);
  const dotted = owner.dottedEntries;
  if (!dotted) return;
  const prefix = `${sourceField}.`;
  for (let i = 0; i < dotted.length; i++) {
    const entry = dotted[i];
    if (!entry) continue;
    const key = entry[0];
    if (key.startsWith(prefix)) {
      fields[targetField + key.slice(sourceField.length)] = entry[1].slice();
    }
  }
}

/**
 * Union lists of already-validated (frozen) contributor receipts in exact
 * first-appearance order, matching `contributorsForRecords`.
 */
function unionValidatedReceipts(
  lists: readonly (readonly Attribution[] | undefined)[],
): Attribution[] {
  const result: Attribution[] = [];
  let first: Attribution | undefined;
  let second: Attribution | undefined;
  let seenKeys: Set<string> | undefined;
  for (let i = 0; i < lists.length; i++) {
    const list = lists[i];
    if (!list || list.length === 0) continue;
    for (let j = 0; j < list.length; j++) {
      const receipt = list[j];
      if (!receipt) continue;
      if (first === undefined) {
        first = receipt;
        result.push(receipt);
        continue;
      }
      if (receipt === first) continue;
      if (second === undefined) {
        const firstKey = contributorKey(first);
        const rKey = contributorKey(receipt);
        if (rKey === firstKey) continue;
        second = receipt;
        result.push(receipt);
        continue;
      }
      if (receipt === second) continue;
      if (seenKeys === undefined) {
        seenKeys = new Set<string>([contributorKey(first), contributorKey(second)]);
      }
      const rKey = contributorKey(receipt);
      if (seenKeys.has(rKey)) continue;
      seenKeys.add(rKey);
      result.push(receipt);
    }
  }
  return result;
}

/**
 * Applies the same fusion rules as the union-find path: OSM wins core fields,
 * Overture gap-fills brand/category, carries gersId. Extracted so both the
 * identity and link passes and the union-find path produce identical output for a matched
 * OSM/Overture pair.
 */
function fuseOsmOverturePair(osmR: PoiSearchResult, overtR: PoiSearchResult): PoiSearchResult {
  const overtBrand = overtR.osmTags?.brand;
  const overtBrandWikidata = overtR.osmTags?.["brand:wikidata"];
  const mergedOsmTags: Record<string, string> = osmR.osmTags ? { ...osmR.osmTags } : {};
  if (overtBrand) mergedOsmTags.brand = overtBrand;
  if (overtBrandWikidata) mergedOsmTags["brand:wikidata"] = overtBrandWikidata;

  const result: PoiSearchResult = {
    ...osmR,
    gersId: overtR.gersId ?? overtR.id,
    name: osmR.name || overtR.name,
    coordinates: osmR.coordinates,
    openingHours: osmR.openingHours ?? overtR.openingHours,
    openingHoursSource: osmR.openingHours ? osmR.openingHoursSource : overtR.openingHoursSource,
    countryCode: osmR.countryCode ?? overtR.countryCode,
    phone: osmR.phone ?? overtR.phone,
    email: osmR.email ?? overtR.email,
    website: osmR.website ?? overtR.website,
    socials: osmR.socials ?? overtR.socials,
    address: osmR.address ?? overtR.address,
    brand: osmR.brand ?? overtR.brand,
    names: osmR.names ?? overtR.names,
    provenance: mergeProvenance(osmR.provenance, overtR.provenance),
    category: osmR.category ?? overtR.category,
    categoryLabel: osmR.category ? osmR.categoryLabel : overtR.categoryLabel,
    osmTags: mergedOsmTags,
  };

  const osmOwner = prepareOwnerContributors(osmR);
  const overtOwner = prepareOwnerContributors(overtR);
  const fields: Record<string, Attribution[]> = {};

  for (const field of Object.keys(osmR)) {
    if (
      field === "contributors" ||
      field === "fieldContributors" ||
      field === "provenance" ||
      (osmR as unknown as Record<string, unknown>)[field] === undefined
    ) {
      continue;
    }
    captureFieldInto(fields, field, osmOwner);
  }
  captureFieldInto(fields, "gersId", overtOwner, overtR.gersId === undefined ? "id" : "gersId");
  for (let i = 0; i < GAP_FILLED_FIELDS.length; i++) {
    const field = GAP_FILLED_FIELDS[i];
    if (!field) continue;
    if (result[field] !== undefined) {
      captureFieldInto(fields, field, (osmR[field] ?? "") === "" ? overtOwner : osmOwner);
    }
  }

  const tagKeys = Object.keys(mergedOsmTags);
  const tagReceiptLists: (readonly Attribution[] | undefined)[] = [];
  for (let i = 0; i < tagKeys.length; i++) {
    const key = tagKeys[i];
    if (!key) continue;
    const isOvertTag =
      (key === "brand" && Boolean(overtBrand)) ||
      (key === "brand:wikidata" && Boolean(overtBrandWikidata));
    const fieldKey = `osmTags.${key}`;
    captureFieldInto(fields, fieldKey, isOvertTag ? overtOwner : osmOwner);
    tagReceiptLists.push(fields[fieldKey]);
  }
  fields.osmTags = unionValidatedReceipts(tagReceiptLists);
  result.fieldContributors = fields;
  result.contributors = unionValidatedReceipts(Object.values(fields));
  return result;
}

function sameProvenance(a: PlaceProvenance, b: PlaceProvenance): boolean {
  return (
    a.sourceId === b.sourceId &&
    a.dataset === b.dataset &&
    (a.property ?? "") === (b.property ?? "") &&
    (a.recordId ?? "") === (b.recordId ?? "")
  );
}

function mergeProvenance(
  first: PoiSearchResult["provenance"],
  second: PoiSearchResult["provenance"],
): PoiSearchResult["provenance"] {
  const len1 = first?.length ?? 0;
  const len2 = second?.length ?? 0;
  const total = len1 + len2;
  if (total === 0) return undefined;
  if (total === 1) {
    const only = len1 === 1 ? first?.[0] : second?.[0];
    return only ? [only] : undefined;
  }
  if (total === 2) {
    const a = len1 > 0 ? first?.[0] : second?.[0];
    const b = len1 === 2 ? first?.[1] : len1 === 1 ? second?.[0] : second?.[1];
    if (!a) return b ? [b] : undefined;
    if (!b) return [a];
    return sameProvenance(a, b) ? [a] : [a, b];
  }
  const seen = new Set<string>();
  const out: PlaceProvenance[] = [];
  const append = (list: readonly PlaceProvenance[] | undefined): void => {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const value = list[i];
      if (!value) continue;
      const key = `${value.sourceId}|${value.dataset}|${value.property ?? ""}|${value.recordId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(value);
    }
  };
  append(first);
  append(second);
  return out;
}

/**
 * Fuses OSM and Overture POI results.
 *
 * An accepted canonical OSM id on an Overture result is authoritative: equal ids
 * fuse directly, and a different OSM entity cannot acquire that result's GERS id.
 *
 * When a precomputed `link` map is supplied (keyed `${osm_type}/${osm_id}` ->
 * `gers_id`), each OSM result is first checked against the link. A hit fuses
 * the OSM result with the Overture entry whose `gersId` matches immediately,
 * marking both as consumed. Links cannot override an accepted canonical id.
 * The union-find spatial+name cascade then runs over unconsumed results without
 * an accepted OSM identity on the Overture side.
 *
 * Absent or empty `link` (undefined or `new Map()`) produces output deep-equal
 * to the 3-arg form.
 *
 * Matched pairs keep the OSM id, carry gersId from Overture, and merge attributes
 * (OSM wins presence; Overture fills gaps + always supplies brand fields).
 * Overture-only results are appended as gap-fill. OSM-only results pass through.
 */
export function fusePoiResults(
  osm: PoiSearchResult[],
  overture: PoiSearchResult[],
  thresholds: ConflationThresholds,
  link?: Map<string, string>,
): PoiSearchResult[] {
  if (overture.length === 0) return osm;

  const osmById = new Map<string, PoiSearchResult>();
  for (const r of osm) osmById.set(r.id, r);
  const overtureByGers = new Map<string, PoiSearchResult>();
  for (const r of overture) {
    if (r.gersId) overtureByGers.set(r.gersId, r);
  }

  const identityFused: PoiSearchResult[] = [];
  const consumedOsmIds = new Set<string>();
  const consumedOvertureIds = new Set<string>();

  for (const overtR of overture) {
    if (!osmResultLinkKey(overtR.id)) continue;
    const osmR = osmById.get(overtR.id);
    if (!osmR) continue;
    identityFused.push(fuseOsmOverturePair(osmR, overtR));
    consumedOsmIds.add(osmR.id);
    consumedOvertureIds.add(overtR.id);
  }

  if (link && link.size > 0) {
    for (const osmR of osm) {
      if (consumedOsmIds.has(osmR.id)) continue;
      const key = osmResultLinkKey(osmR.id);
      if (!key) continue;
      const gersId = link.get(key);
      if (!gersId) continue;
      const overtR = overtureByGers.get(gersId);
      if (!overtR || consumedOvertureIds.has(overtR.id)) continue;
      if (osmResultLinkKey(overtR.id) && overtR.id !== osmR.id) continue;
      identityFused.push(fuseOsmOverturePair(osmR, overtR));
      consumedOsmIds.add(osmR.id);
      consumedOvertureIds.add(overtR.id);
    }
  }

  const remainingOsm: PoiSearchResult[] = [];
  for (const r of osm) {
    if (!consumedOsmIds.has(r.id)) remainingOsm.push(r);
  }
  const canonicalOnly: PoiSearchResult[] = [];
  const remainingOverture: PoiSearchResult[] = [];
  for (const r of overture) {
    if (consumedOvertureIds.has(r.id)) continue;
    if (osmResultLinkKey(r.id)) canonicalOnly.push(r);
    else remainingOverture.push(r);
  }

  if (remainingOverture.length === 0) {
    return [...identityFused, ...remainingOsm, ...canonicalOnly];
  }

  // Carry phone/website so the query-time residual conflation uses the same
  // corroboration signals as the precomputed batch link table; otherwise the two
  // paths would disagree on a pair depending on whether the link table covered it.
  const osmPts: ConflationPoint[] = remainingOsm.map((r) => ({
    id: r.id,
    name: r.name ?? "",
    lat: r.coordinates[1],
    lng: r.coordinates[0],
    category: r.category,
    phones: parsePhones(r.phone),
    website: websiteDomain(r.website) ?? undefined,
  }));
  const overturePts: ConflationPoint[] = remainingOverture.map((r) => ({
    id: r.id,
    name: r.name ?? "",
    lat: r.coordinates[1],
    lng: r.coordinates[0],
    category: r.category,
    phones: parsePhones(r.phone),
    website: websiteDomain(r.website) ?? undefined,
  }));

  const conflateResult = conflate(osmPts, overturePts, thresholds);

  const remainingOvertureById = new Map<string, PoiSearchResult>();
  for (const r of remainingOverture) remainingOvertureById.set(r.id, r);

  const unionFused: PoiSearchResult[] = [];
  for (const { a: osmPt, b: overturePt } of conflateResult.matched) {
    const osmR = osmById.get(osmPt.id);
    const overtR = remainingOvertureById.get(overturePt.id);
    if (osmR && overtR) unionFused.push(fuseOsmOverturePair(osmR, overtR));
  }

  const osmOnly: PoiSearchResult[] = [];
  for (const pt of conflateResult.unmatchedA) {
    const r = osmById.get(pt.id);
    if (r) osmOnly.push(r);
  }
  const overtureOnly: PoiSearchResult[] = [];
  for (const pt of conflateResult.unmatchedB) {
    const r = remainingOvertureById.get(pt.id);
    if (r) overtureOnly.push(r);
  }

  return [...identityFused, ...unionFused, ...osmOnly, ...canonicalOnly, ...overtureOnly];
}
