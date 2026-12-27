import type { Attribution } from "./attribution";
import { isSafeAttributionUrl, parseLicensing } from "./licensing";

/** A captured receipt for the fields/identity this record actually supplies. */
export interface ContributingRecord {
  /** Present, including [], is authoritative. Undefined denotes unavailable captured provenance. */
  contributors?: readonly Attribution[];
}

export type FieldContributors = Readonly<Record<string, readonly Attribution[]>>;

const STRING_FIELDS = ["url", "attributionText", "retrievedAt", "notes"] as const;

const creditUrl = (value: string) => (isSafeAttributionUrl(value) ? value : undefined);

interface ValidatedReceiptCache {
  key?: string;
  json?: string;
  singleJson?: string;
}

const MAX_PARSE_CACHE_ENTRIES = 256;
const MAX_PARSE_CACHE_STRING_LENGTH = 8_192;
const EMPTY_RECEIPTS: readonly Attribution[] = Object.freeze([]);

/**
 * Receipts validated here, each with its union key and serialized JSON once
 * needed. One receipt credits many records and is handed on many times. It is
 * frozen, so all of them can share it instead of validating and copying it
 * each time.
 */
const validated = new WeakMap<object, ValidatedReceiptCache>();

const parsedContributorsStringCache = new Map<string, readonly Attribution[]>();
let lastContributorsStringKey: string | undefined;
let lastContributorsStringValue: readonly Attribution[] | undefined;

const parsedFieldContributorsStringCache = new Map<
  string,
  readonly (readonly [string, readonly Attribution[]])[]
>();
let lastFieldContributorsStringKey: string | undefined;
let lastFieldContributorsStringValue:
  | readonly (readonly [string, readonly Attribution[]])[]
  | undefined;

function cacheSet<V>(cache: Map<string, V>, key: string, value: V): void {
  if (cache.size >= MAX_PARSE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function receiptJson(receipt: Attribution, cache: ValidatedReceiptCache): string {
  if (cache.json === undefined) {
    cache.json = JSON.stringify(receipt);
  }
  return cache.json;
}

function singleReceiptJson(receipt: Attribution, cache: ValidatedReceiptCache): string {
  if (cache.singleJson === undefined) {
    cache.singleJson = `[${receiptJson(receipt, cache)}]`;
  }
  return cache.singleJson;
}

function freeze(value: object): void {
  for (const child of Object.values(value)) {
    if (typeof child === "object" && child !== null) freeze(child);
  }
  Object.freeze(value);
}

/**
 * Validate a portable receipt and copy it into one that never changes. Do not
 * carry unrelated provider fields. The returned array is the caller's own; the
 * receipts in it are frozen, so spread one to derive another.
 */
export function parseContributors(value: unknown): Attribution[] | undefined {
  let rawString: string | undefined;
  if (typeof value === "string") {
    rawString = value;
    if (rawString.length <= MAX_PARSE_CACHE_STRING_LENGTH) {
      if (rawString === lastContributorsStringKey && lastContributorsStringValue !== undefined) {
        return lastContributorsStringValue.slice();
      }
      const cached = parsedContributorsStringCache.get(rawString);
      if (cached !== undefined) {
        parsedContributorsStringCache.delete(rawString);
        parsedContributorsStringCache.set(rawString, cached);
        lastContributorsStringKey = rawString;
        lastContributorsStringValue = cached;
        return cached.slice();
      }
    }
    try {
      value = JSON.parse(rawString);
    } catch {
      return undefined;
    }
  }
  if (!Array.isArray(value)) return undefined;
  const len = value.length;
  const receipts: Attribution[] = [];
  for (let i = 0; i < len; i++) {
    const raw = value[i];
    if (validated.has(raw)) {
      receipts.push(raw);
      continue;
    }
    if (
      !raw ||
      typeof raw !== "object" ||
      typeof raw.sourceId !== "string" ||
      !raw.sourceId ||
      typeof raw.name !== "string" ||
      !raw.name
    )
      return undefined;
    // Unsupported display aliases must not masquerade as a canonical receipt.
    if (
      Object.hasOwn(raw, "spdxLicense") ||
      Object.hasOwn(raw, "licenseUrl") ||
      Object.hasOwn(raw, "license") ||
      Object.hasOwn(raw, "text")
    )
      return undefined;
    const receipt: Attribution = { sourceId: raw.sourceId, name: raw.name };
    for (const field of STRING_FIELDS) {
      if (raw[field] === undefined) continue;
      if (typeof raw[field] !== "string") return undefined;
      if (field === "url") {
        const url = creditUrl(raw[field]);
        if (url) receipt.url = url;
      } else receipt[field] = raw[field];
    }
    if (raw.modified !== undefined) {
      if (raw.modified !== true) return undefined;
      receipt.modified = true;
    }
    if (raw.licensing !== undefined) {
      const licensing = parseLicensing(raw.licensing);
      if (!licensing) return undefined;
      receipt.licensing = licensing;
    }
    if (raw.publisher !== undefined) {
      if (
        !raw.publisher ||
        typeof raw.publisher !== "object" ||
        typeof raw.publisher.name !== "string" ||
        (raw.publisher.url !== undefined && typeof raw.publisher.url !== "string")
      )
        return undefined;
      receipt.publisher = {
        name: raw.publisher.name,
        ...(raw.publisher.url !== undefined && creditUrl(raw.publisher.url)
          ? { url: raw.publisher.url }
          : {}),
      };
    }
    freeze(receipt);
    validated.set(receipt, {});
    receipts.push(receipt);
  }
  if (rawString !== undefined && rawString.length <= MAX_PARSE_CACHE_STRING_LENGTH) {
    const cachedCopy = receipts.slice();
    cacheSet(parsedContributorsStringCache, rawString, cachedCopy);
    lastContributorsStringKey = rawString;
    lastContributorsStringValue = cachedCopy;
  }
  return receipts;
}

/** Preserve absence separately from a present invalid capture; invalid never authorizes a fallback. */
export function readCapturedContributors(value: unknown): Attribution[] | undefined {
  return value === undefined ? undefined : (parseContributors(value) ?? []);
}

/** Distinct required wording from the same source must not disappear in a union. */
export function contributorKey(receipt: Attribution): string {
  const known = validated.get(receipt);
  if (known?.key !== undefined) return known.key;
  const key = JSON.stringify([
    receipt.sourceId,
    receipt.name,
    receipt.url,
    receipt.licensing,
    receipt.attributionText,
    receipt.publisher?.name,
    receipt.publisher?.url,
    receipt.notes,
    receipt.modified,
  ]);
  if (known) known.key = key;
  return key;
}

/**
 * Only bypasses `parseContributors` when `group` is an array whose every
 * element is already validated, preserving fail-closed drop-entire-group
 * semantics if any element is unvalidated or invalid.
 */
function resolveGroup(
  group: readonly Attribution[] | undefined,
): readonly Attribution[] | undefined {
  if (group === undefined) return undefined;
  if (Array.isArray(group)) {
    const len = group.length;
    if (len === 0) return EMPTY_RECEIPTS;
    if (len === 1) {
      const r0 = group[0];
      if (r0 && validated.has(r0)) return [r0];
    } else if (len === 2) {
      const r0 = group[0];
      const r1 = group[1];
      if (r0 && validated.has(r0) && r1 && validated.has(r1)) return [r0, r1];
    } else {
      const captured = new Array<Attribution>(len);
      let allValidated = true;
      for (let i = 0; i < len; i++) {
        const item = group[i];
        if (!item || !validated.has(item)) {
          allValidated = false;
          break;
        }
        captured[i] = item;
      }
      if (allValidated) return captured;
    }
  }
  return parseContributors(group);
}

/** Deduplicate a group whose every element is already validated, always returning a fresh array. */
function dedupeValidatedGroup(group: readonly Attribution[]): Attribution[] {
  const len = group.length;
  if (len === 0) return [];
  const r0 = group[0];
  if (r0 === undefined) return [];
  if (len === 1) return [r0];
  const r1 = group[1];
  if (len === 2 && r1 !== undefined) {
    if (r0 === r1 || contributorKey(r0) === contributorKey(r1)) return [r0];
    return [r0, r1];
  }
  let second: Attribution | undefined;
  let k0: string | undefined;
  let k1: string | undefined;
  let seen: Set<string> | undefined;
  let result: Attribution[] | undefined;
  for (let i = 1; i < len; i++) {
    const receipt = group[i];
    if (receipt === undefined) continue;
    if (seen !== undefined) {
      const key = contributorKey(receipt);
      if (!seen.has(key)) {
        seen.add(key);
        result?.push(receipt);
      }
      continue;
    }
    if (receipt === r0 || receipt === second) continue;
    if (k0 === undefined) k0 = contributorKey(r0);
    const key = contributorKey(receipt);
    if (key === k0) continue;
    if (second === undefined) {
      second = receipt;
      k1 = key;
      continue;
    }
    if (key === k1) continue;
    seen = new Set<string>([k0, k1 ?? contributorKey(second), key]);
    result = [r0, second, receipt];
  }
  if (result !== undefined) return result;
  return second === undefined ? [r0] : [r0, second];
}

class ContributorUnion {
  private r0: Attribution | undefined;
  private r1: Attribution | undefined;
  private k0: string | undefined;
  private k1: string | undefined;
  private seen: Set<string> | undefined;
  private result: Attribution[] | undefined;

  addGroup(group: readonly Attribution[] | undefined): void {
    const resolved = resolveGroup(group);
    if (resolved === undefined || resolved.length === 0) return;
    for (let i = 0; i < resolved.length; i++) {
      const receipt = resolved[i];
      if (receipt === undefined) continue;
      if (this.seen !== undefined) {
        const key = contributorKey(receipt);
        if (!this.seen.has(key)) {
          this.seen.add(key);
          this.result?.push(receipt);
        }
        continue;
      }
      if (this.r0 === undefined) {
        this.r0 = receipt;
        continue;
      }
      if (receipt === this.r0 || receipt === this.r1) continue;
      if (this.k0 === undefined) this.k0 = contributorKey(this.r0);
      const key = contributorKey(receipt);
      if (key === this.k0) continue;
      if (this.r1 === undefined) {
        this.r1 = receipt;
        this.k1 = key;
        continue;
      }
      if (key === this.k1) continue;
      this.seen = new Set<string>([this.k0, this.k1 ?? contributorKey(this.r1), key]);
      this.result = [this.r0, this.r1, receipt];
    }
  }

  finish(): Attribution[] {
    if (this.result !== undefined) return this.result;
    if (this.r0 === undefined) return [];
    if (this.r1 === undefined) return [this.r0];
    return [this.r0, this.r1];
  }
}

export function snapshotContributors(
  ...groups: readonly (readonly Attribution[])[]
): Attribution[] {
  const count = groups.length;
  if (count === 0) return [];
  if (count === 1) {
    const resolved = resolveGroup(groups[0]);
    return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
  }
  const union = new ContributorUnion();
  for (let i = 0; i < count; i++) {
    union.addGroup(groups[i]);
  }
  return union.finish();
}

/** Union the final displayed records, rather than the original query envelope. */
export function contributorsForRecords(
  records: Iterable<ContributingRecord | null | undefined>,
): Attribution[] {
  if (Array.isArray(records)) {
    const len = records.length;
    if (len === 0) return [];
    if (len === 1) {
      const contributors = records[0]?.contributors;
      if (contributors === undefined) return [];
      const resolved = resolveGroup(contributors);
      return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
    }
    const union = new ContributorUnion();
    for (let i = 0; i < len; i++) {
      const contributors = records[i]?.contributors;
      if (contributors !== undefined) union.addGroup(contributors);
    }
    return union.finish();
  }
  const union = new ContributorUnion();
  for (const record of records) {
    const contributors = record?.contributors;
    if (contributors !== undefined) union.addGroup(contributors);
  }
  return union.finish();
}

export function withContributors<T extends object>(
  record: T,
  receipts: readonly Attribution[],
): T & { contributors: Attribution[] } {
  const fields =
    "fieldContributors" in record && record.fieldContributors !== undefined
      ? (parseFieldContributors(record.fieldContributors) ?? {})
      : undefined;
  return {
    ...record,
    ...(fields === undefined ? {} : { fieldContributors: fields }),
    contributors: snapshotContributors(receipts),
  };
}

export function narrowContributors(
  receipts: readonly Attribution[],
  sourceIds: Iterable<string>,
): Attribution[] {
  const ids = new Set(sourceIds);
  if (ids.size === 0) return [];
  return snapshotContributors(receipts.filter((receipt) => ids.has(receipt.sourceId)));
}

/** Capture an item's exact receipt at a trusted result-envelope boundary.
 * A uniform envelope can establish one known supplier for untagged rows with a known uniform supplier;
 * a mixed envelope cannot establish which of its suppliers produced a row.
 */
export function captureResultContributors(
  record: ContributingRecord & { sourceIds?: Iterable<string> },
  envelope: readonly Attribution[],
): Attribution[] {
  const captured = readCapturedContributors(record.contributors);
  if (captured !== undefined) return snapshotContributors(captured);
  if (record.sourceIds !== undefined) return narrowContributors(envelope, record.sourceIds);
  if (envelope.length === 0) return [];
  const firstId = envelope[0]?.sourceId;
  for (let i = 1; i < envelope.length; i++) {
    if (envelope[i]?.sourceId !== firstId) return [];
  }
  return snapshotContributors(envelope);
}

export function serializeContributors(receipts: readonly Attribution[]): string {
  if (Array.isArray(receipts)) {
    const len = receipts.length;
    if (len === 0) return "[]";
    if (len === 1) {
      const r0 = receipts[0];
      if (r0) {
        const c0 = validated.get(r0);
        if (c0 !== undefined) return singleReceiptJson(r0, c0);
      }
    } else if (len === 2) {
      const r0 = receipts[0];
      const r1 = receipts[1];
      if (r0) {
        const c0 = validated.get(r0);
        if (c0 !== undefined) {
          if (r0 === r1) return singleReceiptJson(r0, c0);
          if (r1) {
            const c1 = validated.get(r1);
            if (c1 !== undefined) {
              if (contributorKey(r0) === contributorKey(r1)) return singleReceiptJson(r0, c0);
              return `[${receiptJson(r0, c0)},${receiptJson(r1, c1)}]`;
            }
          }
        }
      }
    }
  }
  const snapshot = snapshotContributors(receipts);
  const len = snapshot.length;
  if (len === 0) return "[]";
  if (len === 1) {
    const r0 = snapshot[0];
    if (r0 === undefined) return "[]";
    const c0 = validated.get(r0);
    return c0 !== undefined ? singleReceiptJson(r0, c0) : JSON.stringify(snapshot);
  }
  if (len === 2) {
    const r0 = snapshot[0];
    const r1 = snapshot[1];
    if (r0 !== undefined && r1 !== undefined) {
      const c0 = validated.get(r0);
      const c1 = validated.get(r1);
      if (c0 !== undefined && c1 !== undefined) {
        return `[${receiptJson(r0, c0)},${receiptJson(r1, c1)}]`;
      }
    }
    return JSON.stringify(snapshot);
  }
  const parts = new Array<string>(len);
  for (let i = 0; i < len; i++) {
    const receipt = snapshot[i];
    if (receipt === undefined) return JSON.stringify(snapshot);
    const cache = validated.get(receipt);
    parts[i] = cache !== undefined ? receiptJson(receipt, cache) : JSON.stringify(receipt);
  }
  return `[${parts.join(",")}]`;
}

export function withFeatureContributors<T extends { properties?: Record<string, unknown> | null }>(
  feature: T,
  receipts: readonly Attribution[],
): T & { properties: Record<string, unknown> & { _mapAttributions: string } } {
  return {
    ...feature,
    properties: { ...feature.properties, _mapAttributions: serializeContributors(receipts) },
  };
}

function materializeFieldContributors(
  entries: readonly (readonly [string, readonly Attribution[]])[],
): FieldContributors {
  const fields: Record<string, Attribution[]> = {};
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry === undefined) continue;
    Object.defineProperty(fields, entry[0], {
      value: entry[1].slice(),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return fields;
}

/** Capture valid field receipts from a JSON/GeoJSON/MVT metadata map. */
export function parseFieldContributors(value: unknown): FieldContributors | undefined {
  let rawString: string | undefined;
  if (typeof value === "string") {
    rawString = value;
    if (rawString.length <= MAX_PARSE_CACHE_STRING_LENGTH) {
      if (
        rawString === lastFieldContributorsStringKey &&
        lastFieldContributorsStringValue !== undefined
      ) {
        return materializeFieldContributors(lastFieldContributorsStringValue);
      }
      const cached = parsedFieldContributorsStringCache.get(rawString);
      if (cached !== undefined) {
        parsedFieldContributorsStringCache.delete(rawString);
        parsedFieldContributorsStringCache.set(rawString, cached);
        lastFieldContributorsStringKey = rawString;
        lastFieldContributorsStringValue = cached;
        return materializeFieldContributors(cached);
      }
    }
    try {
      value = JSON.parse(rawString);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const fields: Record<string, Attribution[]> = {};
  const shouldCache = rawString !== undefined && rawString.length <= MAX_PARSE_CACHE_STRING_LENGTH;
  const cacheEntries: [string, readonly Attribution[]][] | undefined = shouldCache ? [] : undefined;
  for (const [field, raw] of Object.entries(value)) {
    const receipts = parseContributors(raw);
    if (receipts === undefined) return undefined;
    const deduped = dedupeValidatedGroup(receipts);
    if (cacheEntries !== undefined) {
      cacheEntries.push([field, deduped.slice()]);
    }
    Object.defineProperty(fields, field, {
      value: deduped,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  if (cacheEntries !== undefined && rawString !== undefined) {
    cacheSet(parsedFieldContributorsStringCache, rawString, cacheEntries);
    lastFieldContributorsStringKey = rawString;
    lastFieldContributorsStringValue = cacheEntries;
  }
  return fields;
}

/** A present malformed field map blocks parent receipt inheritance. */
export function readCapturedFieldContributors(value: unknown): FieldContributors | undefined {
  return value === undefined ? undefined : (parseFieldContributors(value) ?? {});
}

/** Credits the selected display fields, without unioning hidden enrichment. */
export function contributorsForFields(
  fields: FieldContributors | undefined,
  displayedFields: Iterable<string>,
): Attribution[] {
  if (fields === undefined) {
    if (!Array.isArray(displayedFields)) {
      for (const _ of displayedFields) {
        // Consume arbitrary iterables so side effects and thrown exceptions propagate.
      }
    }
    return [];
  }
  if (Array.isArray(displayedFields)) {
    const len = displayedFields.length;
    if (len === 0) return [];
    if (len === 1) {
      const field = displayedFields[0];
      if (field === undefined) return [];
      const receipts = fields[field];
      if (receipts === undefined) return [];
      const resolved = resolveGroup(receipts);
      return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
    }
    const union = new ContributorUnion();
    for (let i = 0; i < len; i++) {
      const field = displayedFields[i];
      if (field === undefined) continue;
      const receipts = fields[field];
      if (receipts !== undefined) union.addGroup(receipts);
    }
    return union.finish();
  }
  const union = new ContributorUnion();
  for (const field of displayedFields) {
    const receipts = fields[field];
    if (receipts !== undefined) union.addGroup(receipts);
  }
  return union.finish();
}

function lookupFieldReceipts(
  fieldContributors: FieldContributors,
  field: string,
): readonly Attribution[] | undefined {
  let key = field;
  while (key) {
    const receipts = fieldContributors[key];
    if (receipts !== undefined) return receipts;
    const dot = key.lastIndexOf(".");
    if (dot < 0) break;
    key = key.slice(0, dot);
  }
  return undefined;
}

/** Project one displayed field; explicit container keys certify all of their children.
 * A field map's missing key stays unknown rather than borrowing a blended record.
 */
export function contributorsForField(
  record: ContributingRecord & { fieldContributors?: FieldContributors },
  field: string,
): Attribution[] {
  if (record.fieldContributors === undefined)
    return snapshotContributors(record.contributors ?? []);
  const receipts = lookupFieldReceipts(record.fieldContributors, field);
  if (receipts === undefined) return [];
  const resolved = resolveGroup(receipts);
  return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
}

/** Project only fields that contribute to the displayed row, geometry or marker. */
export function contributorsForRecordFields(
  record: ContributingRecord & { fieldContributors?: FieldContributors },
  displayedFields: Iterable<string>,
): Attribution[] {
  const fieldContributors = record.fieldContributors;
  if (fieldContributors === undefined) {
    if (Array.isArray(displayedFields)) {
      return displayedFields.length === 0 ? [] : snapshotContributors(record.contributors ?? []);
    }
    let sawAny = false;
    for (const _ of displayedFields) {
      sawAny = true;
    }
    return sawAny ? snapshotContributors(record.contributors ?? []) : [];
  }
  if (Array.isArray(displayedFields)) {
    const len = displayedFields.length;
    if (len === 0) return [];
    if (len === 1) {
      const field = displayedFields[0];
      if (field === undefined) return [];
      const receipts = lookupFieldReceipts(fieldContributors, field);
      if (receipts === undefined) return [];
      const resolved = resolveGroup(receipts);
      return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
    }
    const union = new ContributorUnion();
    for (let i = 0; i < len; i++) {
      const field = displayedFields[i];
      if (field === undefined) continue;
      const receipts = lookupFieldReceipts(fieldContributors, field);
      if (receipts !== undefined) union.addGroup(receipts);
    }
    return union.finish();
  }
  const union = new ContributorUnion();
  for (const field of displayedFields) {
    const receipts = lookupFieldReceipts(fieldContributors, field);
    if (receipts !== undefined) union.addGroup(receipts);
  }
  return union.finish();
}

/** Project displayed descendant fields using the nearest canonical record.
 * Untagged children inherit indexed parent paths; a child's [] or partial map
 * stops that inheritance, while a deeper native child may supply its own data.
 */
export function contributorsForNestedRecordFields(
  root: ContributingRecord & { fieldContributors?: FieldContributors },
  descendants: readonly {
    field: string;
    record: ContributingRecord & { fieldContributors?: FieldContributors };
  }[],
  displayedFields: readonly string[],
): Attribution[] {
  let owner = root;
  let prefix = "";
  for (let i = 0; i < descendants.length; i++) {
    const entry = descendants[i];
    if (entry === undefined) continue;
    prefix = prefix ? `${prefix}.${entry.field}` : entry.field;
    if (entry.record.contributors !== undefined || entry.record.fieldContributors !== undefined) {
      owner = entry.record;
      prefix = "";
    }
  }
  if (prefix === "") {
    return contributorsForRecordFields(owner, displayedFields);
  }
  const len = displayedFields.length;
  if (len === 0) return [];
  const fieldContributors = owner.fieldContributors;
  if (fieldContributors === undefined) {
    return snapshotContributors(owner.contributors ?? []);
  }
  if (len === 1) {
    const field = displayedFields[0];
    if (field === undefined) return [];
    const receipts = lookupFieldReceipts(fieldContributors, `${prefix}.${field}`);
    if (receipts === undefined) return [];
    const resolved = resolveGroup(receipts);
    return resolved === undefined || resolved.length === 0 ? [] : dedupeValidatedGroup(resolved);
  }
  const union = new ContributorUnion();
  for (let i = 0; i < len; i++) {
    const field = displayedFields[i];
    if (field === undefined) continue;
    const receipts = lookupFieldReceipts(fieldContributors, `${prefix}.${field}`);
    if (receipts !== undefined) union.addGroup(receipts);
  }
  return union.finish();
}

/** Copy one winner's complete field receipt tree, including explicit empty children. */
export function captureFieldContributors(
  record: ContributingRecord & { fieldContributors?: FieldContributors },
  field: string,
  targetField = field,
): Record<string, Attribution[]> {
  const captured: Record<string, Attribution[]> = {
    [targetField]: contributorsForField(record, field),
  };
  for (const [key, receipts] of Object.entries(record.fieldContributors ?? {})) {
    if (key.startsWith(`${field}.`))
      captured[targetField + key.slice(field.length)] = snapshotContributors(receipts);
  }
  return captured;
}

/** Minimal trusted static metadata shared by manifests and producer acquisitions. */
export interface SourceCreditMetadata {
  sourceId: string;
  name: string;
  url: string;
  licensing: unknown;
  attribution?: string;
  /** Operator/privacy context; required notices belong in attribution or licensing. */
  notes?: string;
}

export function dataSourceToAttribution<T extends SourceCreditMetadata>(ds: T): Attribution {
  const licensing = parseLicensing(ds.licensing);
  if (!licensing) throw new Error(`Invalid licensing for source ${ds.sourceId}`);
  return {
    sourceId: ds.sourceId,
    name: ds.name,
    url: ds.url,
    licensing,
    attributionText: ds.attribution,
  };
}
