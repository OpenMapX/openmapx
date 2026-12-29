import {
  type ContributingRecord,
  contributorKey,
  contributorsForField,
  contributorsForFields,
  type FieldContributors,
  snapshotContributors,
} from "@openmapx/mobility-core/contributors";
import type { BrandKind, BrandSummary } from "../types/brand";
import type { DataSourceBranding } from "../types/dataSource";
import type { OverpassFilter } from "./overpassFilter";

type Receipt = NonNullable<BrandSummary["contributors"]>[number];
type ContributableRecord = ContributingRecord & { fieldContributors?: FieldContributors };

interface CachedCatalogueBranding {
  noLogoEntries: readonly (readonly [string, readonly Receipt[]])[];
  noLogoContributors: readonly Receipt[];
  withLogoEntries: readonly (readonly [string, readonly Receipt[]])[];
  withLogoContributors: readonly Receipt[];
}

const frozenCatalogueCache = new WeakMap<FieldContributors, CachedCatalogueBranding>();

function isDeeplyFrozen(value: unknown): boolean {
  if (typeof value === "function") return false;
  if (typeof value !== "object" || value === null) return true;
  if (!Object.isFrozen(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  if (
    Array.isArray(value)
      ? prototype !== Array.prototype
      : prototype !== Object.prototype && prototype !== null
  )
    return false;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !isDeeplyFrozen(descriptor.value)) return false;
  }
  return true;
}

function setField(target: Record<string, Receipt[]>, key: string, value: Receipt[]): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function anyDottedKey(keys: readonly string[]): boolean {
  for (const key of keys) {
    if (key.includes(".")) return true;
  }
  return false;
}

/**
 * Union receipt groups already validated and deduplicated by `snapshotContributors`,
 * preserving first-seen receipt order without re-validating every group copy.
 */
function unionValidatedGroups(groups: readonly (readonly Receipt[])[]): Receipt[] {
  let first: readonly Receipt[] | undefined;
  let hasDistinctSecond = false;
  for (const group of groups) {
    if (group.length === 0) continue;
    if (first === undefined) {
      first = group;
    } else if (group !== first) {
      hasDistinctSecond = true;
      break;
    }
  }
  if (first === undefined) return [];
  if (!hasDistinctSecond) return first.slice();

  const result: Receipt[] = first.slice();
  let keys: string[] | undefined;
  let seen: Set<string> | undefined;

  for (const group of groups) {
    if (group.length === 0 || group === first) continue;
    for (const receipt of group) {
      if (seen !== undefined) {
        const key = contributorKey(receipt);
        if (seen.has(key)) continue;
        seen.add(key);
        result.push(receipt);
        continue;
      }
      let duplicate = false;
      for (const existing of result) {
        if (existing === receipt) {
          duplicate = true;
          break;
        }
      }
      if (duplicate) continue;
      if (keys === undefined) {
        keys = new Array<string>(result.length);
        for (let i = 0; i < result.length; i++) {
          const existing = result[i];
          if (existing !== undefined) keys[i] = contributorKey(existing);
        }
      }
      const key = contributorKey(receipt);
      if (keys.includes(key)) continue;
      result.push(receipt);
      keys.push(key);
      if (result.length > 8) {
        seen = new Set(keys);
      }
    }
  }
  return result;
}

/**
 * Copies one field's receipt tree from `source` (whose `fieldContributors` is
 * defined) into `target`, matching `captureFieldContributors` semantics.
 * Returns true if any existing own key on `target` was overwritten.
 */
function copyCapturedFieldTree(
  target: Record<string, Receipt[]>,
  groups: Receipt[][],
  source: ContributableRecord,
  fc: FieldContributors,
  fcKeys: readonly string[],
  hasDottedKeys: boolean,
  field: string,
  targetField: string,
): boolean {
  let overwrote = Object.hasOwn(target, targetField);
  const direct = contributorsForField(source, field);
  setField(target, targetField, direct);
  if (direct.length > 0) groups.push(direct);

  if (hasDottedKeys) {
    const fieldLen = field.length;
    for (const key of fcKeys) {
      if (key.length > fieldLen && key.charCodeAt(fieldLen) === 46 && key.startsWith(field)) {
        const destKey = targetField + key.slice(fieldLen);
        if (Object.hasOwn(target, destKey)) overwrote = true;
        const child = snapshotContributors(fc[key] ?? []);
        setField(target, destKey, child);
        if (child.length > 0) groups.push(child);
      }
    }
  }
  return overwrote;
}

function getCachedCatalogueBranding(
  catalogued: Pick<
    BrandSummary,
    "qid" | "name" | "logoFile" | "contributors" | "fieldContributors"
  >,
  fc: FieldContributors,
): CachedCatalogueBranding | undefined {
  const existing = frozenCatalogueCache.get(fc);
  if (existing !== undefined) return existing;
  if (!isDeeplyFrozen(fc)) return undefined;

  const fcKeys = Object.keys(fc);
  const hasDotted = anyDottedKey(fcKeys);

  const noLogoMap: Record<string, Receipt[]> = {};
  const noLogoGroups: Receipt[][] = [];
  const noLogoOverwrote = copyCapturedFieldTree(
    noLogoMap,
    noLogoGroups,
    catalogued,
    fc,
    fcKeys,
    hasDotted,
    "name",
    "name",
  );
  const noLogoEntries = Object.entries(noLogoMap);
  const noLogoContributors = noLogoOverwrote
    ? unionValidatedGroups(Object.values(noLogoMap))
    : unionValidatedGroups(noLogoGroups);

  const withLogoMap: Record<string, Receipt[]> = {};
  const withLogoGroups: Receipt[][] = [];
  let withLogoOverwrote = false;
  for (const [k, v] of noLogoEntries) {
    setField(withLogoMap, k, v);
    if (v.length > 0) withLogoGroups.push(v);
  }
  if (
    copyCapturedFieldTree(
      withLogoMap,
      withLogoGroups,
      catalogued,
      fc,
      fcKeys,
      hasDotted,
      "qid",
      "catalogueLogo.qid",
    )
  ) {
    withLogoOverwrote = true;
  }
  if (
    copyCapturedFieldTree(
      withLogoMap,
      withLogoGroups,
      catalogued,
      fc,
      fcKeys,
      hasDotted,
      "logoFile",
      "catalogueLogo.file",
    )
  ) {
    withLogoOverwrote = true;
  }
  const withLogoEntries = Object.entries(withLogoMap);
  const withLogoContributors = withLogoOverwrote
    ? unionValidatedGroups(Object.values(withLogoMap))
    : unionValidatedGroups(withLogoGroups);

  const cached: CachedCatalogueBranding = {
    noLogoEntries,
    noLogoContributors,
    withLogoEntries,
    withLogoContributors,
  };
  frozenCatalogueCache.set(fc, cached);
  return cached;
}

/** Every OSM key that can carry a brand identity, in precedence order. */
export const BRAND_QID_KEYS = ["brand:wikidata", "network:wikidata", "operator:wikidata"] as const;

const KIND_TO_KEY: Record<BrandKind, string> = {
  brand: "brand:wikidata",
  network: "network:wikidata",
  operator: "operator:wikidata",
};

const BRAND_QID_PATTERN = /^Q\d{1,12}$/;

// Each entry in BRAND_QID_KEYS is `${kind}:wikidata`: deriving the kind this
// way keeps it tied to the key without a second hand-maintained mapping.
function keyToBrandKind(key: string): BrandKind {
  return key.slice(0, key.indexOf(":")) as BrandKind;
}

/**
 * Finds a POI's brand identity by walking {@link BRAND_QID_KEYS} in
 * precedence order and returning the first present, well-formed QID and
 * which key carried it. The single definition of "which tag wins". Every
 * consumer that needs to answer "what brand is this place" (map markers,
 * facet chips, …) goes through this so they never disagree.
 */
export function firstBrandIdentity(
  osmTags: Record<string, string> | undefined,
): { qid: string; kind: BrandKind } | undefined {
  if (!osmTags) return undefined;
  for (const key of BRAND_QID_KEYS) {
    const value = osmTags[key];
    if (value && BRAND_QID_PATTERN.test(value)) return { qid: value, kind: keyToBrandKind(key) };
  }
  return undefined;
}

/**
 * Compiles a brand to a POI filter.
 *
 * One selector per kind: selectors are ORed while the tags inside a selector are
 * ANDed, and a chain tagged `brand:wikidata` on its shops but `operator:wikidata`
 * on its fuel stations has to match either.
 */
export function brandToFilter(brand: Pick<BrandSummary, "qid" | "kind">): OverpassFilter {
  const keys = (brand.kind.length > 0 ? brand.kind : (["brand"] as BrandKind[]))
    .map((k) => KIND_TO_KEY[k])
    .sort();
  return {
    selectors: keys.map((key) => ({
      tags: [{ key, op: "=" as const, value: brand.qid }],
    })),
  };
}

/**
 * Gap-fills a data-source result/detail's branding from the brand catalog.
 *
 * Gap-fill only: an upstream feed's own mark is authoritative, so this never
 * overwrites an existing `logoUrl`. Catalog filenames are identity hints;
 * only an asynchronous per-file metadata acquisition may authorize logo bytes. `resolveBrand` is
 * passed in rather than imported here because `@openmapx/brands` depends on
 * this package (`@openmapx/core`); importing it back would be circular.
 *
 * Shared by the EV charging, fuel, and parking result/detail mappers so the
 * "look up the catalog and borrow its name" block isn't hand-duplicated
 * at each of the six call sites.
 */
export function gapFillBranding(
  existing: DataSourceBranding | undefined,
  osmTags: Record<string, string> | undefined,
  resolveBrand: (
    osmTags: Record<string, string> | undefined,
  ) =>
    | Pick<BrandSummary, "qid" | "name" | "logoFile" | "contributors" | "fieldContributors">
    | undefined,
): DataSourceBranding | undefined {
  // A feed's supplied image remains authoritative. Never borrow a different
  // catalogue image when it fails, or relabel its ownership.
  if (existing?.logoUrl || existing?.imageUrl || existing?.catalogueLogo) return existing;
  const catalogued = resolveBrand(osmTags);
  if (!catalogued) return existing;

  const logoFile = catalogued.logoFile;
  if (existing === undefined) {
    const fc = catalogued.fieldContributors;
    if (fc === undefined) {
      const credits = snapshotContributors(catalogued.contributors ?? []);
      const fieldContributors: Record<string, Receipt[]> = { name: credits.slice() };
      if (logoFile) {
        fieldContributors["catalogueLogo.qid"] = credits.slice();
        fieldContributors["catalogueLogo.file"] = credits.slice();
      }
      return {
        name: catalogued.name,
        ...(logoFile ? { catalogueLogo: { qid: catalogued.qid, file: logoFile } } : {}),
        fieldContributors,
        contributors: credits.slice(),
      };
    }

    const cached = getCachedCatalogueBranding(catalogued, fc);
    if (cached !== undefined) {
      const entries = logoFile ? cached.withLogoEntries : cached.noLogoEntries;
      const contributors = logoFile ? cached.withLogoContributors : cached.noLogoContributors;
      const fieldContributors: Record<string, Receipt[]> = {};
      for (const [key, receipts] of entries) {
        setField(fieldContributors, key, receipts.slice());
      }
      return {
        name: catalogued.name,
        ...(logoFile ? { catalogueLogo: { qid: catalogued.qid, file: logoFile } } : {}),
        fieldContributors,
        contributors: contributors.slice(),
      };
    }

    const fcKeys = Object.keys(fc);
    const hasDotted = anyDottedKey(fcKeys);
    const fieldContributors: Record<string, Receipt[]> = {};
    const groups: Receipt[][] = [];
    let overwrote = copyCapturedFieldTree(
      fieldContributors,
      groups,
      catalogued,
      fc,
      fcKeys,
      hasDotted,
      "name",
      "name",
    );
    if (logoFile) {
      if (
        copyCapturedFieldTree(
          fieldContributors,
          groups,
          catalogued,
          fc,
          fcKeys,
          hasDotted,
          "qid",
          "catalogueLogo.qid",
        )
      ) {
        overwrote = true;
      }
      if (
        copyCapturedFieldTree(
          fieldContributors,
          groups,
          catalogued,
          fc,
          fcKeys,
          hasDotted,
          "logoFile",
          "catalogueLogo.file",
        )
      ) {
        overwrote = true;
      }
    }
    return {
      name: catalogued.name,
      ...(logoFile ? { catalogueLogo: { qid: catalogued.qid, file: logoFile } } : {}),
      fieldContributors,
      contributors: overwrote
        ? unionValidatedGroups(Object.values(fieldContributors))
        : unionValidatedGroups(groups),
    };
  }

  const fieldContributors: Record<string, Receipt[]> = {};
  const groups: Receipt[][] = [];
  let overwrote = false;

  const existingKeys = Object.keys(existing);
  const existingFc = existing.fieldContributors;
  if (existingFc === undefined) {
    const existingCredits = snapshotContributors(existing.contributors ?? []);
    let addedExisting = false;
    for (const field of existingKeys) {
      if (field === "contributors" || field === "fieldContributors") continue;
      setField(fieldContributors, field, existingCredits.slice());
      addedExisting = true;
    }
    if (addedExisting && existingCredits.length > 0) groups.push(existingCredits);
  } else {
    const existingFcKeys = Object.keys(existingFc);
    const existingHasDotted = anyDottedKey(existingFcKeys);
    for (const field of existingKeys) {
      if (field === "contributors" || field === "fieldContributors") continue;
      if (
        copyCapturedFieldTree(
          fieldContributors,
          groups,
          existing,
          existingFc,
          existingFcKeys,
          existingHasDotted,
          field,
          field,
        )
      ) {
        overwrote = true;
      }
    }
  }

  const needName = existing.name === undefined;
  if (needName || logoFile) {
    const catFc = catalogued.fieldContributors;
    if (catFc === undefined) {
      const catCredits = snapshotContributors(catalogued.contributors ?? []);
      if (needName) {
        if (Object.hasOwn(fieldContributors, "name")) overwrote = true;
        fieldContributors.name = catCredits.slice();
      }
      if (logoFile) {
        if (Object.hasOwn(fieldContributors, "catalogueLogo.qid")) overwrote = true;
        fieldContributors["catalogueLogo.qid"] = catCredits.slice();
        if (Object.hasOwn(fieldContributors, "catalogueLogo.file")) overwrote = true;
        fieldContributors["catalogueLogo.file"] = catCredits.slice();
      }
      if (catCredits.length > 0) groups.push(catCredits);
    } else {
      const catFcKeys = Object.keys(catFc);
      const catHasDotted = anyDottedKey(catFcKeys);
      if (needName) {
        if (
          copyCapturedFieldTree(
            fieldContributors,
            groups,
            catalogued,
            catFc,
            catFcKeys,
            catHasDotted,
            "name",
            "name",
          )
        ) {
          overwrote = true;
        }
      }
      if (logoFile) {
        if (
          copyCapturedFieldTree(
            fieldContributors,
            groups,
            catalogued,
            catFc,
            catFcKeys,
            catHasDotted,
            "qid",
            "catalogueLogo.qid",
          )
        ) {
          overwrote = true;
        }
        if (
          copyCapturedFieldTree(
            fieldContributors,
            groups,
            catalogued,
            catFc,
            catFcKeys,
            catHasDotted,
            "logoFile",
            "catalogueLogo.file",
          )
        ) {
          overwrote = true;
        }
      }
    }
  }

  return {
    ...existing,
    name: existing.name ?? catalogued.name,
    ...(logoFile ? { catalogueLogo: { qid: catalogued.qid, file: logoFile } } : {}),
    fieldContributors,
    contributors: overwrote
      ? unionValidatedGroups(Object.values(fieldContributors))
      : unionValidatedGroups(groups),
  };
}

/** Trusted mapper boundary: catalogue branding cannot broaden every station field's source. */
export function withBrandingContributors<
  T extends {
    contributors?: BrandSummary["contributors"];
    fieldContributors?: BrandSummary["fieldContributors"];
    branding?: DataSourceBranding;
  },
>(record: T): T {
  const branding = record.branding;
  if (!branding?.contributors && !branding?.fieldContributors) return record;

  const fieldContributors: Record<string, Receipt[]> = {};
  const groups: Receipt[][] = [];
  let overwrote = false;

  const recordFc = record.fieldContributors;
  if (recordFc === undefined) {
    const baseCredits = snapshotContributors(record.contributors ?? []);
    let addedBase = false;
    for (const field in record) {
      if (!Object.hasOwn(record, field)) continue;
      if (field === "contributors" || field === "fieldContributors" || field === "branding") {
        continue;
      }
      setField(fieldContributors, field, baseCredits.slice());
      addedBase = true;
    }
    if (addedBase && baseCredits.length > 0) groups.push(baseCredits);
  } else {
    const recordFcKeys = Object.keys(recordFc);
    const recordHasDotted = anyDottedKey(recordFcKeys);
    for (const field in record) {
      if (!Object.hasOwn(record, field)) continue;
      if (field === "contributors" || field === "fieldContributors" || field === "branding") {
        continue;
      }
      if (
        copyCapturedFieldTree(
          fieldContributors,
          groups,
          record,
          recordFc,
          recordFcKeys,
          recordHasDotted,
          field,
          field,
        )
      ) {
        overwrote = true;
      }
    }
  }

  const brandingCredits = snapshotContributors(branding.contributors ?? []);
  if (Object.hasOwn(fieldContributors, "branding")) overwrote = true;
  fieldContributors.branding = brandingCredits.slice();
  if (brandingCredits.length > 0) groups.push(brandingCredits);

  const brandingFc = branding.fieldContributors;
  if (brandingFc === undefined) {
    for (const field in branding) {
      if (!Object.hasOwn(branding, field)) continue;
      if (field === "contributors" || field === "fieldContributors") continue;
      const destKey = `branding.${field}`;
      if (Object.hasOwn(fieldContributors, destKey)) overwrote = true;
      setField(fieldContributors, destKey, brandingCredits.slice());
    }
  } else {
    const brandingFcKeys = Object.keys(brandingFc);
    const brandingHasDotted = anyDottedKey(brandingFcKeys);
    for (const field in branding) {
      if (!Object.hasOwn(branding, field)) continue;
      if (field === "contributors" || field === "fieldContributors") continue;
      if (
        copyCapturedFieldTree(
          fieldContributors,
          groups,
          branding,
          brandingFc,
          brandingFcKeys,
          brandingHasDotted,
          field,
          `branding.${field}`,
        )
      ) {
        overwrote = true;
      }
    }
  }

  return {
    ...record,
    fieldContributors,
    contributors: overwrote
      ? unionValidatedGroups(Object.values(fieldContributors))
      : unionValidatedGroups(groups),
  };
}

/** A place supplies its label/identity; the catalogue supplies only the selected file hint. */
export function brandForPlaceLogo(
  place: {
    name: string;
    brand?: { name?: string; wikidata?: string };
    contributors?: BrandSummary["contributors"];
    fieldContributors?: BrandSummary["fieldContributors"];
  },
  catalogue: BrandSummary | undefined,
  qid: string,
  kind: BrandKind,
): BrandSummary {
  const identityField =
    place.brand?.wikidata === qid ? "brand.wikidata" : `osmTags.${kind}:wikidata`;
  const nameField = place.brand?.name !== undefined ? "brand.name" : "name";
  const fieldContributors = {
    qid: contributorsForField(place, identityField),
    kind: contributorsForField(place, identityField),
    name: contributorsForField(place, nameField),
    logoFile: contributorsForField(catalogue ?? {}, "logoFile"),
  };
  return {
    qid,
    name: place.brand?.name ?? place.name,
    kind: [kind],
    logoFile: catalogue?.logoFile,
    fieldContributors,
    contributors: contributorsForFields(fieldContributors, Object.keys(fieldContributors)),
  };
}
