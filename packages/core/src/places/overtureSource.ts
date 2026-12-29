import type { Attribution } from "@openmapx/mobility-core/attribution";
import { parseContributors, snapshotContributors } from "@openmapx/mobility-core/contributors";
import type { PlaceProvenance } from "../types/place";

/**
 * Overture Places contributors represented by OpenMapX manifest data sources.
 *
 * Keep this list exact and deliberately closed: an upstream contributor must
 * not silently inherit the generic Overture attribution. Release activation
 * validates every observed `sources[].dataset` against this map.
 */
export const OVERTURE_PLACE_DATASET_SOURCE_IDS = {
  alltheplaces: "alltheplaces",
  brightquery: "brightquery",
  dac: "dac",
  foursquare: "foursquare",
  krick: "krick",
  meta: "meta-places",
  microsoft: "microsoft-places",
  overture: "overture",
  pinmeto: "pinmeto",
  renderseo: "renderseo",
} as const;

export type OverturePlaceDataset = keyof typeof OVERTURE_PLACE_DATASET_SOURCE_IDS;

const DATASET_SOURCE_ID_NORMALIZED = new Map<string, string>(
  Object.entries(OVERTURE_PLACE_DATASET_SOURCE_IDS),
);

const DATASET_SOURCE_ID_FAST_LOOKUP = new Map<string, string>([
  ...Object.entries(OVERTURE_PLACE_DATASET_SOURCE_IDS),
  ["AllThePlaces", "alltheplaces"],
  ["All The Places", "alltheplaces"],
  ["BrightQuery", "brightquery"],
  ["DAC", "dac"],
  ["Foursquare", "foursquare"],
  ["Krick", "krick"],
  ["Meta", "meta-places"],
  ["Microsoft", "microsoft-places"],
  ["Overture", "overture"],
  ["PinMeTo", "pinmeto"],
  ["RenderSEO", "renderseo"],
]);

function normalizeDatasetName(dataset: string): string {
  return dataset
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

export interface OvertureSourceItem {
  property?: string | null;
  dataset?: string | null;
  license?: string | null;
  record_id?: string | null;
  update_time?: string | null;
}

/** Maps a current upstream dataset name to its manifest source id. */
export function overtureDatasetSourceId(dataset: string): string {
  const direct = DATASET_SOURCE_ID_FAST_LOOKUP.get(dataset);
  if (direct !== undefined) return direct;
  const fromLower = DATASET_SOURCE_ID_NORMALIZED.get(dataset.toLowerCase());
  if (fromLower !== undefined) return fromLower;
  const normalized = normalizeDatasetName(dataset);
  const sourceId = DATASET_SOURCE_ID_NORMALIZED.get(normalized);
  if (sourceId === undefined) {
    throw new Error(
      `Unsupported Overture Places contributor "${dataset}". ` +
        "Add its required attribution before activating this release.",
    );
  }
  return sourceId;
}

/**
 * A captured Overture source catalogue that every reader can credit: a receipt
 * array accepted by the shared contributor parser that names Overture itself,
 * which credits each place's GERS identity. Anything else is `undefined`.
 */
export function parseOvertureSourceCatalogue(value: unknown): Attribution[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const catalogue = parseContributors(value);
  return catalogue?.some((receipt) => receipt.sourceId === "overture") ? catalogue : undefined;
}

/** Fails closed when a release contains an unrepresented contributor. */
export function assertSupportedOvertureContributors(datasets: Iterable<string>): void {
  const unsupported = [...new Set(datasets)]
    .filter((dataset) => {
      try {
        overtureDatasetSourceId(dataset);
        return false;
      } catch {
        return true;
      }
    })
    .sort((a, b) => a.localeCompare(b));

  if (unsupported.length > 0) {
    throw new Error(
      `Overture Places release contains unsupported contributor dataset(s): ${unsupported.join(", ")}. ` +
        "Add manifest attribution and the dataset mapping before activation.",
    );
  }
}

export function normalizeOvertureProvenance(
  sources: OvertureSourceItem[] | null | undefined,
  release?: string | null,
): PlaceProvenance[] {
  const normalized: PlaceProvenance[] = [
    { sourceId: "overture", dataset: "Overture Maps", release: release ?? undefined },
  ];
  const seen = new Set(["overture|Overture Maps||"]);
  for (const source of sources ?? []) {
    const dataset = source.dataset?.trim();
    if (!dataset) continue;
    const sourceId = overtureDatasetSourceId(dataset);
    const property = source.property?.trim() || undefined;
    const recordId = source.record_id?.trim() || undefined;
    const key = `${sourceId}|${dataset}|${property ?? ""}|${recordId ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push({
      sourceId,
      dataset,
      property,
      recordId,
      updatedAt: source.update_time ?? undefined,
      license: source.license ?? undefined,
      release: release ?? undefined,
    });
  }
  return normalized;
}

function matchesOvertureProperty(pointer: string, property: string): boolean {
  const propLen = property.length;
  if (propLen === 0) return true;
  if (pointer.length === propLen) return pointer === property;
  return (
    pointer.length > propLen && pointer.charCodeAt(propLen) === 47 && pointer.startsWith(property)
  );
}

function hasNonWhitespace(value: string | null | undefined): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  const first = value.charCodeAt(0);
  if (first > 32 && first < 127) return true;
  return value.trim().length > 0;
}

function hasDuplicateSourceId(receipts: readonly Attribution[]): boolean {
  const len = receipts.length;
  if (len <= 1) return false;
  if (len <= 16) {
    for (let i = 1; i < len; i++) {
      const sid = receipts[i]?.sourceId;
      for (let j = 0; j < i; j++) {
        if (receipts[j]?.sourceId === sid) return true;
      }
    }
    return false;
  }
  const seen = new Set<string>();
  for (let i = 0; i < len; i++) {
    const sid = receipts[i]?.sourceId;
    if (sid === undefined) continue;
    if (seen.has(sid)) return true;
    seen.add(sid);
  }
  return false;
}

function matchPointersForContributors(
  validProps: readonly string[],
  validDatasets: readonly (string | null | undefined)[],
  resolvedIds: (string | undefined)[],
  propertyPointers: Iterable<string>,
  dedupedCatalogue: readonly Attribution[] | undefined,
  rawCatalogue: readonly Attribution[],
  rawValidatedCache?: (Attribution | null | undefined)[],
): Attribution[] {
  const sourceCount = validProps.length;
  let supplied = false;
  let id1: string | undefined;
  let id2: string | undefined;
  let extraIds: Set<string> | undefined;

  const isArray = Array.isArray(propertyPointers);
  const ptrCount = isArray ? propertyPointers.length : 0;
  if (isArray) {
    if (ptrCount === 0) return [];
    supplied = true;
  }

  if (sourceCount > 0) {
    if (isArray) {
      for (let p = 0; p < ptrCount; p++) {
        const pointer = propertyPointers[p] as string;
        let specificity = -1;
        let winnerIndex = -1;
        let multipleWinners = false;
        for (let i = 0; i < sourceCount; i++) {
          const prop = validProps[i];
          if (prop === undefined) continue;
          const propLen = prop.length;
          if (propLen < specificity) continue;
          if (!matchesOvertureProperty(pointer, prop)) continue;
          if (propLen > specificity) {
            specificity = propLen;
            winnerIndex = i;
            multipleWinners = false;
          } else {
            multipleWinners = true;
          }
        }
        if (specificity < 0) continue;
        const startIdx = winnerIndex;
        const endIdx = multipleWinners ? sourceCount : winnerIndex + 1;
        for (let i = startIdx; i < endIdx; i++) {
          if (multipleWinners) {
            const prop = validProps[i];
            if (
              prop === undefined ||
              prop.length !== specificity ||
              !matchesOvertureProperty(pointer, prop)
            ) {
              continue;
            }
          }
          const dataset = validDatasets[i];
          if (!hasNonWhitespace(dataset)) continue;
          let sourceId = resolvedIds[i];
          if (sourceId === undefined) {
            sourceId = overtureDatasetSourceId(dataset);
            resolvedIds[i] = sourceId;
          }
          if (sourceId === "overture" || sourceId === id1 || sourceId === id2) continue;
          if (extraIds !== undefined) {
            extraIds.add(sourceId);
          } else if (id1 === undefined) {
            id1 = sourceId;
          } else if (id2 === undefined) {
            id2 = sourceId;
          } else {
            extraIds = new Set<string>(["overture", id1, id2, sourceId]);
          }
        }
      }
    } else {
      for (const pointer of propertyPointers) {
        supplied = true;
        let specificity = -1;
        let winnerIndex = -1;
        let multipleWinners = false;
        for (let i = 0; i < sourceCount; i++) {
          const prop = validProps[i];
          if (prop === undefined) continue;
          const propLen = prop.length;
          if (propLen < specificity) continue;
          if (!matchesOvertureProperty(pointer, prop)) continue;
          if (propLen > specificity) {
            specificity = propLen;
            winnerIndex = i;
            multipleWinners = false;
          } else {
            multipleWinners = true;
          }
        }
        if (specificity < 0) continue;
        const startIdx = winnerIndex;
        const endIdx = multipleWinners ? sourceCount : winnerIndex + 1;
        for (let i = startIdx; i < endIdx; i++) {
          if (multipleWinners) {
            const prop = validProps[i];
            if (
              prop === undefined ||
              prop.length !== specificity ||
              !matchesOvertureProperty(pointer, prop)
            ) {
              continue;
            }
          }
          const dataset = validDatasets[i];
          if (!hasNonWhitespace(dataset)) continue;
          let sourceId = resolvedIds[i];
          if (sourceId === undefined) {
            sourceId = overtureDatasetSourceId(dataset);
            resolvedIds[i] = sourceId;
          }
          if (sourceId === "overture" || sourceId === id1 || sourceId === id2) continue;
          if (extraIds !== undefined) {
            extraIds.add(sourceId);
          } else if (id1 === undefined) {
            id1 = sourceId;
          } else if (id2 === undefined) {
            id2 = sourceId;
          } else {
            extraIds = new Set<string>(["overture", id1, id2, sourceId]);
          }
        }
      }
    }
  } else if (!isArray) {
    for (const _ of propertyPointers) {
      supplied = true;
    }
  }

  if (!supplied) return [];

  if (dedupedCatalogue !== undefined) {
    const out: Attribution[] = [];
    for (let i = 0; i < dedupedCatalogue.length; i++) {
      const receipt = dedupedCatalogue[i];
      if (receipt === undefined) continue;
      const sid = receipt.sourceId;
      if (typeof sid !== "string") continue;
      if (
        extraIds !== undefined
          ? extraIds.has(sid)
          : sid === "overture" ||
            (id1 !== undefined && sid === id1) ||
            (id2 !== undefined && sid === id2)
      ) {
        out.push(receipt);
      }
    }
    return out;
  }

  const matched: Attribution[] = [];
  for (let i = 0; i < rawCatalogue.length; i++) {
    const receipt = rawCatalogue[i];
    if (receipt === undefined) continue;
    const sid = receipt.sourceId;
    if (typeof sid !== "string") continue;
    if (
      extraIds !== undefined
        ? extraIds.has(sid)
        : sid === "overture" ||
          (id1 !== undefined && sid === id1) ||
          (id2 !== undefined && sid === id2)
    ) {
      if (rawValidatedCache !== undefined) {
        let cached = rawValidatedCache[i];
        if (cached === undefined) {
          const parsed = parseContributors([receipt]);
          cached = parsed?.[0] ?? null;
          rawValidatedCache[i] = cached;
        }
        if (cached === null) return [];
        matched.push(cached);
      } else {
        matched.push(receipt);
      }
    }
  }
  return snapshotContributors(matched);
}

/** Overture JSON Pointer inheritance: a dedicated property source overrides
 * ancestors, including the whole-feature root. Catalogue snapshots are captured
 * by the trusted acquisition adapter; they are never a list of display credits.
 * https://docs.overturemaps.org/schema/reference/common/source_item/
 */
export function overturePropertyContributors(
  sources: readonly OvertureSourceItem[] | null | undefined,
  catalogue: readonly Attribution[],
  propertyPointers: Iterable<string>,
): Attribution[] {
  const validProps: string[] = [];
  const validDatasets: (string | null | undefined)[] = [];
  if (sources) {
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (source !== undefined && typeof source.property === "string") {
        validProps.push(source.property);
        validDatasets.push(source.dataset);
      }
    }
  }
  return matchPointersForContributors(
    validProps,
    validDatasets,
    new Array<string | undefined>(validProps.length).fill(undefined),
    propertyPointers,
    undefined,
    catalogue,
  );
}

/** Normalize producer property receipts onto the fields actually retained. */
export function captureOvertureFieldContributors<T extends object>(
  record: T,
  sources: readonly OvertureSourceItem[] | null | undefined,
  catalogue: readonly Attribution[],
  fieldPointers: Readonly<Record<string, readonly string[]>>,
): T & { contributors: Attribution[]; fieldContributors: Record<string, Attribution[]> } {
  const fieldNames = Object.keys(fieldPointers);
  const fieldCount = fieldNames.length;
  const fieldContributors: Record<string, Attribution[]> = {};
  if (fieldCount === 0) {
    return { ...record, fieldContributors, contributors: [] };
  }

  const validProps: string[] = [];
  const validDatasets: (string | null | undefined)[] = [];
  if (sources) {
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (source !== undefined && typeof source.property === "string") {
        validProps.push(source.property);
        validDatasets.push(source.dataset);
      }
    }
  }
  const resolvedIds = new Array<string | undefined>(validProps.length).fill(undefined);
  const parsedCatalogue = parseContributors(catalogue);
  const dedupedCatalogue =
    parsedCatalogue === undefined
      ? undefined
      : hasDuplicateSourceId(parsedCatalogue)
        ? snapshotContributors(parsedCatalogue)
        : parsedCatalogue;

  if (dedupedCatalogue !== undefined) {
    let topR0: Attribution | undefined;
    let topR1: Attribution | undefined;
    let topSeen: Set<Attribution> | undefined;
    let topResult: Attribution[] | undefined;

    for (let f = 0; f < fieldCount; f++) {
      const field = fieldNames[f];
      if (field === undefined) continue;
      const pointers = fieldPointers[field];
      if (pointers === undefined) continue;
      const fieldReceipts = matchPointersForContributors(
        validProps,
        validDatasets,
        resolvedIds,
        pointers,
        dedupedCatalogue,
        catalogue,
      );
      if (field === "__proto__") {
        Object.defineProperty(fieldContributors, field, {
          value: fieldReceipts,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      } else {
        fieldContributors[field] = fieldReceipts;
      }

      for (let i = 0; i < fieldReceipts.length; i++) {
        const receipt = fieldReceipts[i];
        if (receipt === undefined) continue;
        if (topSeen !== undefined) {
          if (!topSeen.has(receipt)) {
            topSeen.add(receipt);
            topResult?.push(receipt);
          }
          continue;
        }
        if (topR0 === undefined) {
          topR0 = receipt;
          continue;
        }
        if (receipt === topR0 || receipt === topR1) continue;
        if (topR1 === undefined) {
          topR1 = receipt;
          continue;
        }
        topSeen = new Set<Attribution>([topR0, topR1, receipt]);
        topResult = [topR0, topR1, receipt];
      }
    }

    const contributors =
      topResult !== undefined
        ? topResult
        : topR0 === undefined
          ? []
          : topR1 === undefined
            ? [topR0]
            : [topR0, topR1];

    return {
      ...record,
      fieldContributors,
      contributors,
    };
  }

  const rawValidatedCache = new Array<Attribution | null | undefined>(catalogue.length).fill(
    undefined,
  );
  const fieldGroups: Attribution[][] = [];
  for (let f = 0; f < fieldCount; f++) {
    const field = fieldNames[f];
    if (field === undefined) continue;
    const pointers = fieldPointers[field];
    if (pointers === undefined) continue;
    const fieldReceipts = matchPointersForContributors(
      validProps,
      validDatasets,
      resolvedIds,
      pointers,
      undefined,
      catalogue,
      rawValidatedCache,
    );
    if (field === "__proto__") {
      Object.defineProperty(fieldContributors, field, {
        value: fieldReceipts,
        enumerable: true,
        configurable: true,
        writable: true,
      });
    } else {
      fieldContributors[field] = fieldReceipts;
    }
    fieldGroups.push(fieldReceipts);
  }

  return {
    ...record,
    fieldContributors,
    contributors: snapshotContributors(...fieldGroups),
  };
}

export interface OvertureAddressItem {
  freeform?: string | null;
  locality?: string | null;
  postcode?: string | null;
  region?: string | null;
  country?: string | null;
}

function isDroppedBidi(c: number): boolean {
  return (
    c === 0x061c ||
    c === 0x200e ||
    c === 0x200f ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069)
  );
}

function isNonAsciiWhitespace(c: number): boolean {
  return (
    c === 0xa0 ||
    c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c === 0x2028 ||
    c === 0x2029 ||
    c === 0x202f ||
    c === 0x205f ||
    c === 0x3000 ||
    c === 0xfeff
  );
}

/**
 * Cleans an upstream Overture string by converting line/tab separators to
 * spaces, dropping other C0/C1 control characters and Unicode bidi marks, and
 * collapsing surrounding/repeated whitespace. Returns undefined when blank.
 */
export function cleanOvertureString(value: string | null | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const len = value.length;
  if (len === 0) return undefined;

  // Fast path: clean ASCII with no leading, trailing, or consecutive spaces.
  let fastClean = value.charCodeAt(0) !== 0x20 && value.charCodeAt(len - 1) !== 0x20;
  if (fastClean) {
    let prevSpace = false;
    for (let i = 0; i < len; i++) {
      const c = value.charCodeAt(i);
      if (c < 0x20 || c > 0x7e) {
        fastClean = false;
        break;
      }
      if (c === 0x20) {
        if (prevSpace) {
          fastClean = false;
          break;
        }
        prevSpace = true;
      } else {
        prevSpace = false;
      }
    }
    if (fastClean) return value;
  }

  let out = "";
  let runStart = -1;
  let pendingSpace = false;
  let hasContent = false;

  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (c >= 0x21 && c <= 0x7e) {
      if (runStart === -1) runStart = i;
      hasContent = true;
      continue;
    }
    if (
      c === 0x20 ||
      c === 0x09 ||
      c === 0x0a ||
      c === 0x0d ||
      (c >= 0xa0 && isNonAsciiWhitespace(c))
    ) {
      if (runStart !== -1) {
        if (pendingSpace) out += " ";
        out += value.slice(runStart, i);
        runStart = -1;
      }
      if (hasContent) pendingSpace = true;
      continue;
    }
    if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || (c >= 0x061c && isDroppedBidi(c))) {
      if (runStart !== -1) {
        if (pendingSpace) {
          out += " ";
          pendingSpace = false;
        }
        out += value.slice(runStart, i);
        runStart = -1;
      }
      continue;
    }
    if (runStart === -1) runStart = i;
    hasContent = true;
  }

  if (runStart !== -1) {
    if (out.length === 0 && runStart === 0) return value;
    if (pendingSpace) out += " ";
    out += value.slice(runStart);
  }
  return out.length > 0 ? out : undefined;
}

/** Picks the first non-empty cleaned string alongside its original JSON Pointer. */
export function selectFirstOvertureString(
  values: readonly (string | null | undefined)[] | null | undefined,
  pointerPrefix: string,
): { value: string; pointer: string } | undefined {
  if (!values) return undefined;
  for (let index = 0; index < values.length; index++) {
    const cleaned = cleanOvertureString(values[index]);
    if (cleaned !== undefined) return { value: cleaned, pointer: `${pointerPrefix}/${index}` };
  }
  return undefined;
}

/** Cleans all non-empty entries while retaining each item's original JSON Pointer. */
export function selectOvertureStrings(
  values: readonly (string | null | undefined)[] | null | undefined,
  pointerPrefix: string,
): { values: string[]; pointers: string[] } | undefined {
  if (!values) return undefined;
  const cleanedValues: string[] = [];
  const pointers: string[] = [];
  for (let index = 0; index < values.length; index++) {
    const cleaned = cleanOvertureString(values[index]);
    if (cleaned === undefined) continue;
    cleanedValues.push(cleaned);
    pointers.push(`${pointerPrefix}/${index}`);
  }
  return cleanedValues.length > 0 ? { values: cleanedValues, pointers } : undefined;
}

/** Normalizes the primary Overture address and returns exact upstream JSON Pointers. */
export function selectOvertureAddress(
  addresses: readonly OvertureAddressItem[] | null | undefined,
): {
  address?: string;
  city?: string;
  countryCode?: string;
  pointers: { address?: string[]; city?: string[]; countryCode?: string[] };
} {
  const value = addresses?.[0];
  if (!value) return { pointers: {} };
  const freeform = cleanOvertureString(value.freeform);
  const locality = cleanOvertureString(value.locality);
  const postcode = cleanOvertureString(value.postcode);
  const country = cleanOvertureString(value.country);
  const localityLine = [postcode, locality].filter(Boolean).join(" ");
  const includeLocalityLine =
    localityLine.length > 0 &&
    !freeform?.toLocaleLowerCase().includes(localityLine.toLocaleLowerCase());
  const address =
    [freeform, includeLocalityLine ? localityLine : undefined].filter(Boolean).join(", ") ||
    undefined;
  const addressPointers: string[] = [];
  if (freeform) addressPointers.push("/addresses/0/freeform");
  if (includeLocalityLine) {
    if (postcode) addressPointers.push("/addresses/0/postcode");
    if (locality) addressPointers.push("/addresses/0/locality");
  }
  const countryCode = country?.toLowerCase() || undefined;
  return {
    address,
    city: locality,
    countryCode,
    pointers: {
      ...(address ? { address: addressPointers } : {}),
      ...(locality ? { city: ["/addresses/0/locality"] } : {}),
      ...(countryCode ? { countryCode: ["/addresses/0/country"] } : {}),
    },
  };
}

/** Choose the localized scalar and its exact upstream JSON Pointer together. */
export function selectOvertureName(
  names: { primary?: string; common?: Record<string, string> | null } | null,
  fallback: string,
  lang?: string,
): { name: string; variants?: Record<string, string>; property: string } {
  const cleanedEntries: Array<[string, string]> = [];
  for (const [tag, raw] of Object.entries(names?.common ?? {})) {
    const cleaned = cleanOvertureString(raw);
    if (cleaned !== undefined) cleanedEntries.push([tag, cleaned]);
  }
  const requested = lang?.toLowerCase();
  const base = requested?.split("-")[0];
  const selected = requested
    ? (cleanedEntries.find(([tag]) => tag.toLowerCase() === requested) ??
      cleanedEntries.find(([tag]) => tag.toLowerCase() === base) ??
      cleanedEntries.find(([tag]) => tag.toLowerCase().split("-")[0] === base))
    : undefined;
  const primary = cleanOvertureString(names?.primary);
  const name = selected?.[1] || primary || cleanOvertureString(fallback) || "";
  return {
    name,
    variants: cleanedEntries.length > 0 ? Object.fromEntries(cleanedEntries) : undefined,
    property: selected
      ? `/names/common/${selected[0].replace(/~/g, "~0").replace(/\//g, "~1")}`
      : "/names/primary",
  };
}
