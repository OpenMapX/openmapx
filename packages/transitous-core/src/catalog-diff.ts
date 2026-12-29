/** One deterministic source review shared by CLI and remote catalog proposals. */
import { createHash } from "node:crypto";
import type { TransitousFeedFile } from "./feed-source";
import {
  compileGbfsCatalog,
  type ExistingGbfsSource,
  type GbfsQuarantineEntry,
  type MobilityDataGbfsRow,
} from "./gbfs-catalog";

export type CatalogChangeField =
  "endpoint" | "origin" | "license" | "attribution" | "eligibility" | "metadata";
export interface CatalogSourceChange {
  id: string;
  region: string;
  source: string;
  change: "added" | "removed" | "changed";
  fields: CatalogChangeField[];
  licenseStatus: "declared" | "unknown";
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
export interface CatalogFeedDiff {
  digest: string;
  total: number;
  changes: CatalogSourceChange[];
  addedRegions: string[];
  removedRegions: string[];
  modifiedRegions: string[];
  addedSources: number;
  removedSources: number;
  licenseChanges: Array<{ region: string; source: string }>;
  requiresLicenseAcknowledgment: boolean;
}
const SNAPSHOT_CONCURRENCY = 16;

function canonical(value: unknown, depth = 0): string {
  if (depth > 32) throw Error("Catalog metadata is too deeply nested");
  if (value === null || typeof value === "string" || typeof value === "boolean")
    return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value))
    return `[${value.map((entry) => canonical(entry, depth + 1)).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key], depth + 1)}`,
      )
      .join(",")}}`;
  throw Error("Catalog metadata must be JSON");
}
function validateJsonValue(value: unknown, depth = 0): void {
  if (depth > 32) throw Error("Catalog metadata is too deeply nested");
  if (value === null || typeof value === "string" || typeof value === "boolean") return;
  if (typeof value === "number" && Number.isFinite(value)) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) validateJsonValue(value[i], depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) validateJsonValue(record[key], depth + 1);
    return;
  }
  throw Error("Catalog metadata must be JSON");
}
function canonicalStringByteLength(value: string): number {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x22 || code === 0x5c || code >= 0x80) {
      return Buffer.byteLength(JSON.stringify(value), "utf8");
    }
  }
  return value.length + 2;
}
function validateAndMeasureCanonicalBytes(value: unknown, depth = 0): number {
  if (depth > 32) throw Error("Catalog metadata is too deeply nested");
  if (value === null) return 4;
  if (typeof value === "boolean") return value ? 4 : 5;
  if (typeof value === "string") return canonicalStringByteLength(value);
  if (typeof value === "number" && Number.isFinite(value)) return String(value).length;
  if (Array.isArray(value)) {
    let total = 2 + (value.length > 1 ? value.length - 1 : 0);
    for (let i = 0; i < value.length; i++) {
      total += validateAndMeasureCanonicalBytes(value[i], depth + 1);
    }
    return total;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    let total = 2 + (keys.length > 1 ? keys.length - 1 : 0);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (key === undefined) continue;
      total +=
        canonicalStringByteLength(key) +
        1 +
        validateAndMeasureCanonicalBytes(record[key], depth + 1);
    }
    return total;
  }
  throw Error("Catalog metadata must be JSON");
}
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (Array.isArray(b)) return false;
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (key === undefined) continue;
    if (!Object.prototype.propertyIsEnumerable.call(objB, key)) return false;
    if (!jsonEqual(objA[key], objB[key])) return false;
  }
  return true;
}
function cloneJsonValue<T>(value: T): T {
  if (typeof value === "number") return (value === 0 ? 0 : value) as T;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => cloneJsonValue(entry)) as T;
  const record = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    const cloned = cloneJsonValue(record[key]);
    if (key === "__proto__") {
      Object.defineProperty(copy, key, {
        value: cloned,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      copy[key] = cloned;
    }
  }
  return copy as T;
}
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
/** Unreadable/malformed catalog entries may never disappear from a review. */
export function parseCatalogFeedFile(raw: string): TransitousFeedFile {
  if (Buffer.byteLength(raw, "utf8") > 4 * 1024 * 1024)
    throw Error("Catalog feed file exceeds its byte limit");
  const value: unknown = JSON.parse(raw);
  if (!object(value) || (value.sources !== undefined && !Array.isArray(value.sources)))
    throw Error("Invalid catalog feed file");
  validateJsonValue(value);
  const names = new Set<string>();
  for (const source of value.sources ?? []) {
    if (
      !object(source) ||
      typeof source.name !== "string" ||
      !source.name ||
      source.name.length > 512 ||
      names.has(source.name)
    )
      throw Error("Invalid or duplicate catalog source identity");
    names.add(source.name);
  }
  return value as TransitousFeedFile;
}
function sources(feeds: ReadonlyMap<string, TransitousFeedFile>) {
  const entries = new Map<
    string,
    { region: string; source: string; data: Record<string, unknown> }
  >();
  let bytes = 0;
  for (const [region, feed] of feeds) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(region))
      throw Error("Invalid catalog region identity");
    const feedBytes = validateAndMeasureCanonicalBytes(feed);
    bytes += feedBytes;
    if (bytes > 128 * 1024 * 1024) throw Error("Catalog review exceeds its byte limit");
    if (feedBytes > 4 * 1024 * 1024) throw Error("Catalog feed file exceeds its byte limit");
    if (!object(feed) || (feed.sources !== undefined && !Array.isArray(feed.sources)))
      throw Error("Invalid catalog feed file");
    const names = new Set<string>();
    for (const source of feed.sources ?? []) {
      if (
        !object(source) ||
        typeof source.name !== "string" ||
        !source.name ||
        source.name.length > 512 ||
        names.has(source.name)
      )
        throw Error("Invalid or duplicate catalog source identity");
      names.add(source.name);
    }
    for (const source of feed.sources ?? []) {
      const { name } = source;
      if (name === undefined) throw Error("Invalid or duplicate catalog source identity");
      const id = `${region}/${name}`;
      if (entries.has(id) || entries.size >= 100000)
        throw Error("Catalog review identity/entry limit");
      entries.set(id, {
        region,
        source: name,
        data: source as unknown as Record<string, unknown>,
      });
    }
  }
  return entries;
}
const fieldKeys: Record<Exclude<CatalogChangeField, "metadata">, string[]> = {
  endpoint: ["url", "url-override", "spec", "type", "api-key"],
  origin: ["openmapx-origin", "origin", "transitland-atlas-id", "mdb-id"],
  license: ["license"],
  attribution: ["attribution", "attributions", "credit", "credits"],
  eligibility: ["skip", "skip-reason", "policy", "eligible"],
};
const fieldEntries = Object.entries(fieldKeys) as Array<
  [Exclude<CatalogChangeField, "metadata">, string[]]
>;
export function diffCatalogFeeds(
  previous: ReadonlyMap<string, TransitousFeedFile>,
  next: ReadonlyMap<string, TransitousFeedFile>,
): CatalogFeedDiff {
  const before = sources(previous),
    after = sources(next),
    changes: CatalogSourceChange[] = [];
  const ids = [...before.keys()];
  for (const id of after.keys()) {
    if (!before.has(id)) ids.push(id);
  }
  ids.sort();
  for (const id of ids) {
    const old = before.get(id),
      current = after.get(id),
      a = old?.data ?? null,
      b = current?.data ?? null;
    if (jsonEqual(a, b)) continue;
    const selected = current ?? old;
    if (!selected) continue;
    const fields: CatalogChangeField[] = [];
    for (const [field, keys] of fieldEntries) {
      if (keys.some((key) => !jsonEqual(a?.[key] ?? null, b?.[key] ?? null))) fields.push(field);
    }
    if (!fields.length) fields.push("metadata");
    const license = b?.license ?? a?.license;
    changes.push({
      id,
      region: selected.region,
      source: selected.source,
      change: !old ? "added" : !current ? "removed" : "changed",
      fields,
      licenseStatus: object(license) && Object.keys(license).length ? "declared" : "unknown",
      before: a ? cloneJsonValue(a) : null,
      after: b ? cloneJsonValue(b) : null,
    });
  }
  const addedRegions = [...next.keys()].filter((region) => !previous.has(region)).sort(),
    removedRegions = [...previous.keys()].filter((region) => !next.has(region)).sort();
  const licenseChanges = changes
    .filter(
      (row) =>
        row.change === "changed" &&
        (row.fields.includes("license") || row.fields.includes("attribution")),
    )
    .map(({ region, source }) => ({ region, source }));
  return {
    digest: createHash("sha256").update(canonical(changes)).digest("hex"),
    total: changes.length,
    changes,
    addedRegions,
    removedRegions,
    modifiedRegions: [
      ...new Set(
        changes
          .filter((row) => previous.has(row.region) && next.has(row.region))
          .map((row) => row.region),
      ),
    ].sort(),
    addedSources: changes.filter((row) => row.change === "added").length,
    removedSources: changes.filter((row) => row.change === "removed").length,
    licenseChanges,
    requiresLicenseAcknowledgment: changes.some(
      (row) =>
        row.fields.includes("license") ||
        row.fields.includes("attribution") ||
        (row.change === "added" && row.licenseStatus === "unknown"),
    ),
  };
}
export function catalogDiffPage(diff: CatalogFeedDiff, offset = 0) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > diff.total)
    throw Error("Invalid catalog review offset");
  const rows: CatalogSourceChange[] = [];
  let bytes = 4096;
  for (const row of diff.changes.slice(offset, offset + 100)) {
    const size = Buffer.byteLength(canonical(row), "utf8") + 1;
    if (size > 3 * 1024 * 1024 - 4096)
      throw Error("Catalog review row exceeds its full-metadata byte limit");
    if (bytes + size > 3 * 1024 * 1024) break;
    rows.push(row);
    bytes += size;
  }
  return {
    digest: diff.digest,
    total: diff.total,
    offset,
    rows,
    nextOffset: offset + rows.length < diff.total ? offset + rows.length : null,
  };
}
/** Read one exact Git object tree; never fall back to working-tree/remote HEAD. */
export async function readCatalogFeedSnapshot(
  commit: string,
  git: (args: string[]) => Promise<string>,
  options?: {
    signal?: AbortSignal;
    limit?: <T>(task: () => Promise<T>) => Promise<T>;
  },
): Promise<Map<string, TransitousFeedFile>> {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Catalog review requires an exact commit");
  const signal = options?.signal;
  const runLimited = options?.limit ?? (<T>(task: () => Promise<T>) => task());
  signal?.throwIfAborted();
  const listing = await runLimited(() => {
    signal?.throwIfAborted();
    return git(["ls-tree", "-z", "--name-only", `${commit}:feeds`]);
  });
  if (Buffer.byteLength(listing, "utf8") > 16 * 1024 * 1024)
    throw Error("Catalog listing exceeds its byte limit");
  const names = listing.split("\0").filter(Boolean);
  if (names.length > 50000) throw Error("Catalog listing exceeds its entry limit");
  const targets: Array<{ name: string; region: string }> = [];
  const seenRegions = new Set<string>();
  for (const name of names.sort()) {
    if (!name.endsWith(".json")) continue;
    const region = name.slice(0, -5);
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,255}$/.test(region) || seenRegions.has(region))
      throw Error("Invalid catalog feed filename");
    seenRegions.add(region);
    targets.push({ name, region });
  }
  const feeds = new Map<string, TransitousFeedFile>();
  let bytes = 0;
  for (let offset = 0; offset < targets.length; offset += SNAPSHOT_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = targets.slice(offset, offset + SNAPSHOT_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((target) =>
        runLimited(() => {
          signal?.throwIfAborted();
          return git(["show", `${commit}:feeds/${target.name}`]);
        }),
      ),
    );
    for (const [index, target] of batch.entries()) {
      const outcome = settled[index];
      if (!outcome) continue;
      if (outcome.status === "rejected") throw outcome.reason;
      const raw = outcome.value;
      bytes += Buffer.byteLength(raw, "utf8");
      if (bytes > 128 * 1024 * 1024) throw Error("Catalog snapshot exceeds its byte limit");
      feeds.set(target.region, parseCatalogFeedFile(raw));
    }
  }
  return feeds;
}

/** Read full feed-owned Atlas metadata at the exact gitlink, including license changes. */
export async function readAtlasFeedSnapshot(
  commit: string,
  git: (args: string[]) => Promise<string>,
  options?: {
    signal?: AbortSignal;
    limit?: <T>(task: () => Promise<T>) => Promise<T>;
  },
): Promise<Map<string, TransitousFeedFile>> {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Atlas review requires an exact commit");
  const signal = options?.signal;
  const runLimited = options?.limit ?? (<T>(task: () => Promise<T>) => task());
  signal?.throwIfAborted();
  const listing = await runLimited(() => {
    signal?.throwIfAborted();
    return git(["ls-tree", "-r", "-z", "--name-only", commit, "--", "feeds"]);
  });
  if (Buffer.byteLength(listing, "utf8") > 16 * 1024 * 1024)
    throw Error("Atlas listing exceeds its byte limit");
  const names = listing.split("\0").filter(Boolean);
  if (names.length > 50000) throw Error("Atlas listing exceeds its entry limit");
  const targets: string[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".dmfr.json")) continue;
    if (
      !name.startsWith("feeds/") ||
      name.length > 4096 ||
      name.split("/").some((part) => !part || part === "." || part === "..")
    )
      throw Error("Invalid Atlas feed filename");
    targets.push(name);
  }
  const result = new Map<string, TransitousFeedFile>(),
    ids = new Set<string>();
  let bytes = 0;
  for (let offset = 0; offset < targets.length; offset += SNAPSHOT_CONCURRENCY) {
    signal?.throwIfAborted();
    const batch = targets.slice(offset, offset + SNAPSHOT_CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((name) =>
        runLimited(() => {
          signal?.throwIfAborted();
          return git(["show", `${commit}:${name}`]);
        }),
      ),
    );
    for (const [index, name] of batch.entries()) {
      const outcome = settled[index];
      if (!outcome) continue;
      if (outcome.status === "rejected") throw outcome.reason;
      const raw = outcome.value;
      const rawBytes = Buffer.byteLength(raw, "utf8");
      bytes += rawBytes;
      if (rawBytes > 4 * 1024 * 1024 || bytes > 128 * 1024 * 1024)
        throw Error("Atlas review exceeds its byte limit");
      const document: unknown = JSON.parse(raw);
      validateJsonValue(document);
      if (!object(document) || !Array.isArray(document.feeds))
        throw Error("Malformed Atlas feed metadata");
      const sources = document.feeds.map((feed: unknown) => {
        if (
          !object(feed) ||
          typeof feed.id !== "string" ||
          !feed.id ||
          feed.id.length > 512 ||
          ids.has(feed.id) ||
          ids.size >= 100000
        )
          throw Error("Invalid or duplicate Atlas feed identity");
        ids.add(feed.id);
        return {
          name: feed.id,
          origin: "transitland-atlas",
          metadata: feed,
          ...(object(feed.license) ? { license: feed.license } : {}),
        };
      });
      result.set(`atlas.${createHash("sha256").update(name).digest("hex").slice(0, 32)}`, {
        sources,
      });
    }
  }
  return result;
}

/** Include every GBFS registry row, including exclusions/conflicts/quarantine. */
export function reviewCatalogPair(input: {
  previousFeeds: ReadonlyMap<string, TransitousFeedFile>;
  nextFeeds: ReadonlyMap<string, TransitousFeedFile>;
  previousAtlas?: ReadonlyMap<string, TransitousFeedFile>;
  nextAtlas?: ReadonlyMap<string, TransitousFeedFile>;
  previousGbfsRows: MobilityDataGbfsRow[];
  nextGbfsRows: MobilityDataGbfsRow[];
  countries: string[];
  quarantine: GbfsQuarantineEntry[];
  maxAdditions: number;
}): CatalogFeedDiff {
  const withGbfs = (
    feeds: ReadonlyMap<string, TransitousFeedFile>,
    rows: MobilityDataGbfsRow[],
  ) => {
    const existingSources: ExistingGbfsSource[] = [];
    for (const [region, feed] of feeds)
      for (const source of feed.sources ?? []) {
        if (source.spec === "gbfs" && source.url && source.name)
          existingSources.push({
            region,
            name: source.name,
            discoveryUrl: source.url,
            sourceId: source["openmapx-source-id"],
            provenance: "transitous",
          });
      }
    if (rows.length > 100000) throw Error("GBFS review exceeds its entry limit");
    const compiled = compileGbfsCatalog({
      rows,
      countries: input.countries,
      quarantine: input.quarantine,
      maxAdditions: input.maxAdditions,
      existingSources,
    });
    const grouped = new Map<string, typeof compiled.sourceIndex>();
    for (const entry of compiled.sourceIndex) {
      const group = grouped.get(entry.sourceId);
      if (group) group.push(entry);
      else grouped.set(entry.sourceId, [entry]);
    }
    const result = new Map(feeds);
    for (const [sourceId, entries] of grouped) {
      const [first] = entries;
      if (!first) continue;
      const region = `mobilitydata.${/^[a-z]{2,3}$/.test(first.country) ? first.country : "unknown"}`;
      if (feeds.has(region)) throw Error("Catalog/GBFS namespace collision");
      const previous = result.get(region)?.sources ?? [];
      const source = {
        name: sourceId,
        spec: "gbfs" as const,
        type: "url" as const,
        url: first.discoveryUrl,
        origin: "mobilitydata",
        eligibility: entries.map((row) => ({
          status: row.status,
          reason: row.exclusionReason ?? null,
          preferredSourceId: row.preferredSourceId ?? null,
        })),
        registry: (JSON.parse(JSON.stringify(entries)) as unknown[])
          .map((item) => ({ item, key: canonical(item) }))
          .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
          .map(({ item }) => item),
      };
      result.set(region, { sources: [...previous, source] });
    }
    return result;
  };
  const withAtlas = (
    feeds: ReadonlyMap<string, TransitousFeedFile>,
    atlas: ReadonlyMap<string, TransitousFeedFile> | undefined,
  ) => {
    const result = new Map(feeds);
    const referenced = new Set<string>();
    for (const feed of feeds.values()) {
      for (const source of feed.sources ?? []) {
        const atlasId = source["transitland-atlas-id"];
        if (typeof atlasId === "string") referenced.add(atlasId);
      }
    }
    for (const [region, metadata] of atlas ?? []) {
      const sources = (metadata.sources ?? []).filter(
        (source) => source.name && referenced.has(source.name),
      );
      if (!sources.length) continue;
      if (result.has(region)) throw Error("Catalog/Atlas namespace collision");
      result.set(region, { sources });
    }
    return result;
  };
  return diffCatalogFeeds(
    withGbfs(withAtlas(input.previousFeeds, input.previousAtlas), input.previousGbfsRows),
    withGbfs(withAtlas(input.nextFeeds, input.nextAtlas), input.nextGbfsRows),
  );
}

/** Policy and overlay metadata share one canonical encoding across DM and host. */
export function catalogCompilerSettings(
  env: Record<string, string | undefined>,
): Record<string, string> {
  const defaults = {
    MOTIS_GBFS_CATALOG_ENABLED: "false",
    MOTIS_GBFS_CATALOG_MAX_ADDITIONS: "50",
    MOTIS_GBFS_CATALOG_TIMEOUT_MS: "5000",
    MOTIS_GBFS_CATALOG_CONCURRENCY: "4",
    MOTIS_GBFS_CATALOG_MAX_FAILURE_RATIO: "0.35",
  };
  return Object.fromEntries(
    Object.entries(defaults).map(([key, fallback]) => [key, env[key] ?? fallback]),
  );
}
export function catalogReviewInputDigests(
  operationsProfile: object,
  overlay: { patches: unknown[]; quarantine: unknown[] } | null,
  compilerSettings = catalogCompilerSettings({}),
) {
  return {
    overlayDigest: createHash("sha256").update(canonical(overlay)).digest("hex"),
    sourcePolicyRevision: createHash("sha256")
      .update(
        canonical({
          compilerSettings,
          operationsProfile: JSON.parse(JSON.stringify(operationsProfile)),
          sourcePolicy: { patches: overlay?.patches ?? [], quarantine: overlay?.quarantine ?? [] },
        }),
      )
      .digest("hex"),
  };
}
