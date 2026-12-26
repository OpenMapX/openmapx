import { createHash } from "node:crypto";
import { validatePublicUrl } from "@openmapx/core";
import {
  assertAllowedGitUrl,
  services as coreServices,
  safeFetchJson,
  safeFetchText,
} from "@openmapx/core/server";
import { semverSchema } from "@openmapx/extension-contracts";
import { reservedIdError } from "@openmapx/extension-contracts/identifiers";
import {
  platformVersionSchema,
  satisfiesWebPlatformVersion,
} from "@openmapx/extension-contracts/platform";
import { PLATFORM_VERSION, satisfiesPlatformVersion } from "@openmapx/integration-framework";
import z from "zod/v4";
import { db } from "../db";
import {
  type InstalledExtensionRow,
  installedExtension,
  installedExtensionComponent,
} from "../db/schema";
import { redis } from "../redis";
import { safeErrorClass, summarizeExternalUrl } from "../utils/safe-log-fields.js";
import { appLogger } from "./app-logger.js";
import {
  prereleaseOptIns,
  type SelectedCatalogEntry,
  selectCatalogEntries,
} from "./extension-catalog-select";
import {
  addOperatorSource,
  type CatalogSourceMode,
  type DefaultCatalogSource,
  defaultCatalogSource,
  LATEST_CATALOG_URL,
  listOperatorSources,
  removeOperatorSource,
  sourcesKey,
} from "./extension-catalog-sources";
import { mergeCriticalAdvisories } from "./extension-critical-advisory";
import { EXTENSION_FETCH_OPTIONS } from "./extension-fetch-options";
import { advisoryText, readRevocations } from "./extension-revocations";
import { publishExtensionCatalog, readExtensionSnapshot } from "./extension-store-cache";
import { ExtensionStoreError } from "./extension-store-error";

type ExtensionManifest = coreServices.ExtensionManifest;
type ExtensionTrust = "built-in" | "verified" | "community";

// The curated OpenMapX catalog (`defaultCatalogSource`). Verified trust is NOT
// granted by being this source: each entry has to pin its manifest by hash, and
// that manifest each service to a commit (see `resolveEntryTrust`,
// `assertCommitPinnedServices`).
const DEFAULT_SOURCE_LABEL = "OpenMapX Community";

const CATALOG_CACHE_KEY = "extstore:catalog";
const CATALOG_CACHE_TTL = 60 * 60 * 24; // 24h
// A catalogue read from the recorded commit because the default branch could
// not be used is kept for an hour, so the default branch is read again soon.
const FALLBACK_CATALOG_CACHE_TTL = 60 * 60;

export interface ExtensionCatalogEntry {
  id: string;
  name: string;
  summary?: string;
  description?: string;
  author?: string;
  homepage?: string;
  icon?: string;
  screenshots?: string[];
  categories?: string[];
  tags?: string[];
  /**
   * Developer-controlled, NOT authored in the catalog: resolved live from the
   * entry's `manifest` (see {@link applyLiveVersions}). Optional so the catalog
   * doesn't carry — and the catalog manager doesn't maintain — a version. Only
   * inline entries (no `manifest`) declare it directly. Undefined only when a
   * manifest entry's fetch fails with no declared fallback.
   */
  version?: string;
  /**
   * `version` was read from `manifest` and not declared by the catalogue, so it
   * binds nothing: the manifest may have moved on since. Assigned only by the store.
   */
  versionFromManifest?: true;
  /** Developer-controlled — resolved from the manifest's `platform` (fallback only if declared). */
  minPlatform?: string;
  /** The web protocol the extension's browser code needs, resolved like `minPlatform`. */
  minWebPlatform?: string;
  lastUpdated?: string;
  /** URL of the authoritative extension.json (the components to install). */
  manifest?: string;
  /** Canonical document that supplied the entry, assigned only by the store. */
  catalogUrl?: string;
  /** Inline components (alternative to a separate manifest file). */
  services?: ExtensionManifest["services"];
  integrations?: ExtensionManifest["integrations"];
  /** Editorial highlight, orthogonal to the trust tier. */
  featured?: boolean;
  /** A pre-release, offered only to an administrator who opted in for this extension. */
  prerelease?: boolean;
  /** Release notes, shown as a link; kept only when it is an https URL, dropped otherwise. */
  changelog?: string;
  /** Filled in by the resolver — never trusted from the document itself. */
  trust?: ExtensionTrust;
  /**
   * When present, resolution accepts only manifest bytes with this SHA-256; on
   * a verified entry it is required.
   */
  manifestSha256?: string;
}

/** Kill-switch + delisting carried by a catalog document. */
interface CatalogControl {
  removed?: Array<{ id: string; reason?: string }>;
  critical?: Array<{ id: string; reason?: string; maxVersion?: string }>;
}

export interface ExtensionCatalogSource {
  url: string;
  label: string;
  isDefault: boolean;
}

export interface KillSwitch {
  removed: Map<string, string>; // id -> reason
  /** Read through `criticalAdvisoryFor`: `maxVersion` limits which versions are denied. */
  critical: Map<string, { reason: string; maxVersion?: string }>;
  /**
   * True when the moving revocation feed could not be refreshed and the last
   * known-good snapshot is being served instead. Administrators must be able to
   * tell "nothing is revoked" from "we could not check".
   */
  stale: boolean;
  /** When the stored feed copy was fetched; null when none was ever stored. */
  checkedAtMs: number | null;
  /**
   * Neither the stored feed copy nor the feed could be read, so the feed's
   * denials are unknown rather than absent. Admission refuses while it holds.
   */
  unverified?: boolean;
}

/** How old the stored feed copy may be for the store's lists; admission asks with 0. */
const KILL_SWITCH_MAX_AGE_MS = 60 * 60 * 1000;

/** The default catalogue as the store lists it, at the address it reads first. */
function normalizedDefaultSource(source: DefaultCatalogSource): ExtensionCatalogSource {
  let canonical: string;
  try {
    canonical = normalizeExtensionLocator(source.url);
    validatePublicUrl(canonical);
  } catch {
    throw new ExtensionStoreError("invalid_source_url");
  }
  return { url: canonical, label: DEFAULT_SOURCE_LABEL, isDefault: true };
}

/**
 * The operator's sources live in the database. A cached catalogue names the
 * sources it was built from (`sourcesKey`), so a change needs no invalidation.
 */
export async function addExtensionSource(url: string, label: string): Promise<void> {
  let canonical: string;
  try {
    canonical = normalizeExtensionLocator(url);
    validatePublicUrl(canonical);
  } catch {
    throw new ExtensionStoreError("invalid_source_url");
  }
  await addOperatorSource(canonical, label);
}

export async function removeExtensionSource(url: string): Promise<void> {
  await removeOperatorSource(url);
}

export async function listExtensionSources(): Promise<ExtensionCatalogSource[]> {
  return [normalizedDefaultSource(await defaultCatalogSource()), ...(await listOperatorSources())];
}

/**
 * Verified trust requires content pinned by hash, never the address it was
 * read from. An entry earns it only when it comes from the default catalog AND
 * pins exact manifest bytes by their SHA-256; the catalog may be read from a
 * branch. The manifest those bytes give must then pin every service to a
 * commit (`assertCommitPinnedServices`), or resolving it is refused. Everything
 * else — a custom source, or an entry without a manifest digest — is community
 * trust; nothing falls back to verified.
 */
export function resolveEntryTrust(
  source: ExtensionCatalogSource,
  entry: unknown,
): { trust: ExtensionTrust; verified?: coreServices.VerifiedCatalogEntry } {
  if (!source.isDefault) return { trust: "community" };
  const parsed = coreServices.verifiedCatalogEntrySchema.safeParse(
    pickVerifiedFields(entry as Record<string, unknown>),
  );
  return parsed.success ? { trust: "verified", verified: parsed.data } : { trust: "community" };
}

// The verified schema is strict so a feed cannot smuggle extra trust inputs.
// Editorial fields (name, icon, tags) are presentation only and are checked
// separately, so they are not part of the authorization decision.
function pickVerifiedFields(entry: Record<string, unknown>) {
  return {
    id: entry.id,
    version: entry.version,
    manifest: entry.manifest,
    manifestSha256: entry.manifestSha256,
    ...(entry.platform === undefined ? {} : { platform: entry.platform }),
    ...(entry.webPlatform === undefined ? {} : { webPlatform: entry.webPlatform }),
  };
}

const FULL_COMMIT = /^[a-f0-9]{40}$/;

/**
 * A verified manifest pins every service to a full commit. A tag or branch can
 * be moved by whoever controls the repository after the catalogue's review, so
 * the hash pin of the manifest would not cover what is installed.
 */
export function assertCommitPinnedServices(manifest: ExtensionManifest): void {
  for (const service of manifest.services ?? [])
    if (service.ref === undefined || !FULL_COMMIT.test(service.ref))
      throw new ExtensionStoreError("unpinned_service_ref");
}

type SourceEntry = ExtensionCatalogEntry & { platform?: string; webPlatform?: string };

interface FetchedCatalog {
  entries: SourceEntry[];
  control: CatalogControl;
}

function isCatalogRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The catalog and revocation-feed format this host reads. A document must name
 * it as `schemaVersion`; a later major version may change the rules for
 * entries this host would otherwise misread, so it is refused.
 */
const CATALOG_SCHEMA_VERSION = 1;

function hasSupportedSchemaVersion(document: Record<string, unknown>): boolean {
  return document.schemaVersion === CATALOG_SCHEMA_VERSION;
}

// A malformed requirement must remain incompatible, even on an older cache hit.
// Only an absent requirement permits any protocol.
const catalogProtocol = platformVersionSchema.optional().catch("");
const catalogEntry = z.looseObject({
  id: z.string(),
  name: z.string(),
  // Keep opaque strings for exact manifest binding. They never compare as updates.
  version: z.string().optional().catch(undefined),
  summary: z.string().optional().catch(undefined),
  author: z.string().optional().catch(undefined),
  tags: z.array(z.string()).optional().catch(undefined),
  categories: z.array(z.string()).optional().catch(undefined),
});
const sourceEntries = z.array(
  catalogEntry.extend({
    platform: catalogProtocol,
    webPlatform: catalogProtocol,
  }),
);
const cachedEntries = z.array(
  catalogEntry.extend({
    minPlatform: catalogProtocol,
    minWebPlatform: catalogProtocol,
    versionFromManifest: z.literal(true).optional().catch(undefined),
  }),
);

const MAX_CHANGELOG_LENGTH = 2048;

/**
 * The link in its normalised form when it follows the rule the manifest's own
 * `changelog` follows (https, no credentials, bounded length), else null.
 */
function normalizedHttpsLink(value: unknown): string | null {
  if (typeof value !== "string" || value.length > MAX_CHANGELOG_LENGTH) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return null;
    return url.href.length > MAX_CHANGELOG_LENGTH ? null : url.href;
  } catch {
    return null;
  }
}

function normalizeCatalogEntry(entry: SourceEntry): SourceEntry {
  const normalized: SourceEntry = { ...entry };
  delete normalized.catalogUrl;
  delete normalized.versionFromManifest;
  // A changelog is display data; a link the store would not render is dropped
  // rather than refusing the entry. Clients get the parsed form, never the raw text.
  const changelog = normalizedHttpsLink(entry.changelog);
  if (changelog === null) delete normalized.changelog;
  else normalized.changelog = changelog;
  // Any marker other than an explicit `false` hides the entry behind the
  // opt-in, so a malformed marker cannot offer a pre-release to everyone.
  if (entry.prerelease === undefined || entry.prerelease === false) delete normalized.prerelease;
  else normalized.prerelease = true;
  if (entry.manifest !== undefined) {
    if (typeof entry.manifest !== "string")
      throw new ExtensionStoreError("catalog_acquisition_failed");
    normalized.manifest = normalizeExtensionLocator(entry.manifest);
  }
  if (entry.services !== undefined) {
    if (!Array.isArray(entry.services)) throw new ExtensionStoreError("catalog_acquisition_failed");
    normalized.services = entry.services.map((service) => {
      const parsed = coreServices.extensionManifestSchema.shape.services
        .unwrap()
        .element.safeParse(service);
      if (!parsed.success || !isCatalogRecord(service)) {
        throw new ExtensionStoreError("catalog_acquisition_failed");
      }
      return { ...service, repo: assertAllowedGitUrl(parsed.data.repo).canonical };
    });
  }
  if (entry.integrations !== undefined) {
    if (!Array.isArray(entry.integrations)) {
      throw new ExtensionStoreError("catalog_acquisition_failed");
    }
    normalized.integrations = entry.integrations.map((integration) => {
      const parsed = coreServices.extensionManifestSchema.shape.integrations
        .unwrap()
        .element.safeParse(integration);
      if (!parsed.success || !isCatalogRecord(integration)) {
        throw new ExtensionStoreError("catalog_acquisition_failed");
      }
      return {
        ...integration,
        artifact: coreServices.canonicalExtensionLocator(parsed.data.artifact),
      };
    });
  }
  return normalized;
}

function isCatalogControlList(value: unknown, critical: boolean): boolean {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        isCatalogRecord(entry) &&
        typeof entry.id === "string" &&
        (!Object.hasOwn(entry, "reason") || typeof entry.reason === "string") &&
        (!critical ||
          !Object.hasOwn(entry, "maxVersion") ||
          coreServices.isSemver(entry.maxVersion)),
    )
  );
}

async function fetchCatalogFromUrl(url: string): Promise<FetchedCatalog> {
  let canonical: string;
  try {
    canonical = normalizeExtensionLocator(url);
    validatePublicUrl(canonical);
  } catch {
    throw new ExtensionStoreError("catalog_acquisition_failed");
  }
  const data = await safeFetchJson<unknown>(canonical, EXTENSION_FETCH_OPTIONS);
  // `{ schemaVersion, extensions, removed, critical }`. Validate the whole
  // document before consuming it: malformed acquisition is not evidence of an
  // empty catalog, and must not clear cached denials.
  if (
    !isCatalogRecord(data) ||
    !hasSupportedSchemaVersion(data) ||
    (Object.hasOwn(data, "removed") && !isCatalogControlList(data.removed, false)) ||
    (Object.hasOwn(data, "critical") && !isCatalogControlList(data.critical, true))
  ) {
    throw new ExtensionStoreError("catalog_acquisition_failed");
  }
  const parsed = sourceEntries.safeParse(Object.hasOwn(data, "extensions") ? data.extensions : []);
  if (!parsed.success) throw new ExtensionStoreError("catalog_acquisition_failed");
  const obj = data as CatalogControl;
  return {
    entries: parsed.data.map(normalizeCatalogEntry),
    control: { removed: obj.removed, critical: obj.critical },
  };
}

/**
 * Fetch the live `{ version, platform }` from an extension's manifest URL — the
 * source of truth for "what is currently published". Returns null on any failure
 * so the catalog build falls back to the entry's declared values.
 *
 * This is what lets a catalog entry whose `manifest` points at a MOVING url
 * (e.g. `…/releases/latest/download/extension.json`) track the source's latest
 * release without a catalog edit per release — see {@link applyLiveVersions}.
 */
export async function fetchManifestMeta(url: string): Promise<ManifestMeta | null> {
  try {
    const data = await safeFetchJson<{
      version?: unknown;
      platform?: unknown;
      webPlatform?: unknown;
    }>(url, EXTENSION_FETCH_OPTIONS);
    const webPlatform = catalogProtocol.parse(data.webPlatform);
    return {
      version: semverSchema.optional().catch(undefined).parse(data.version),
      platform: catalogProtocol.parse(data.platform),
      ...(webPlatform !== undefined ? { webPlatform } : {}),
    };
  } catch {
    return null;
  }
}

interface ManifestMeta {
  version?: string;
  platform?: string;
  webPlatform?: string;
}

/**
 * Override each catalog entry's `version`/`minPlatform` with the live values from
 * its `manifest` URL, so an entry pointing `manifest` at a moving "latest release"
 * url surfaces a new release as an available update with no catalog change.
 * Entries without a `manifest` url (inline components) keep their declared values;
 * a fetch failure also falls back to the declared values. Mutates `entries` in
 * place; runs the fetches concurrently. `fetchMeta` is injectable for tests.
 */
export async function applyLiveVersions(
  entries: ExtensionCatalogEntry[],
  fetchMeta: (url: string) => Promise<ManifestMeta | null> = fetchManifestMeta,
): Promise<void> {
  await Promise.all(
    entries.map(async (entry) => {
      if (!entry.manifest) return;
      // A verified entry is pinned to exact manifest bytes by the immutable
      // catalog. Letting a moving manifest URL choose its version would hand
      // version selection — and therefore what gets installed — back to a
      // source that can change at any time.
      if (entry.trust === "verified") return;
      const meta = await fetchMeta(entry.manifest);
      if (meta?.version) {
        entry.version = meta.version;
        entry.versionFromManifest = true;
      }
      if (meta?.platform !== undefined) entry.minPlatform = meta.platform;
      if (meta?.webPlatform !== undefined) entry.minWebPlatform = meta.webPlatform;
    }),
  );
}

interface CachedCatalog {
  entries: ExtensionCatalogEntry[];
  killSwitch: {
    removed: [string, string][];
    critical: [string, { reason: string; maxVersion?: string }][];
  };
  /** Entries the build left out, and why; absent in a snapshot cached before it had any. */
  warnings?: string[];
  /** The sources the catalogue was built from (`sourcesKey`); a cached one is used only for the same. */
  sourcesKey: string;
  /**
   * Which address of the default catalogue the entries came from;
   * `unavailable` when neither could be read and only other sources are listed.
   */
  defaultSourceRead: "latest" | "pinned" | "pinned-fallback" | "override" | "unavailable";
}

const DEFAULT_SOURCE_READS = new Set<CachedCatalog["defaultSourceRead"]>([
  "latest",
  "pinned",
  "pinned-fallback",
  "override",
  "unavailable",
]);

function logCatalogFailure(url: string, err: unknown): void {
  appLogger.add({
    level: "warn",
    source: "extension-store",
    message: "Extension catalog fetch failed",
    time: Date.now(),
    metadata: {
      catalogSource: summarizeExternalUrl(url),
      errorClass: safeErrorClass(err),
    },
  });
}

/**
 * The default catalogue, from its fallback address when the first cannot be
 * read or serves a document this host refuses (an error status, a later
 * `schemaVersion`, something that is not a catalogue). Null when neither can.
 */
async function fetchDefaultCatalog(source: DefaultCatalogSource): Promise<{
  fetched: FetchedCatalog;
  read: Exclude<CachedCatalog["defaultSourceRead"], "unavailable">;
} | null> {
  try {
    return { fetched: await fetchCatalogFromUrl(source.url), read: source.mode };
  } catch (err) {
    logCatalogFailure(source.url, err);
  }
  if (source.fallbackUrl === null) return null;
  try {
    return {
      fetched: await fetchCatalogFromUrl(source.fallbackUrl),
      read: "pinned-fallback",
    };
  } catch (err) {
    logCatalogFailure(source.fallbackUrl, err);
    return null;
  }
}

async function buildCatalog(
  defaultSource: DefaultCatalogSource,
  operator: readonly ExtensionCatalogSource[],
  key: string,
): Promise<CachedCatalog> {
  let acquisitionFailed = false;
  const entries: ExtensionCatalogEntry[] = [];
  // The first source to list an id owns it; it may list one stable and one
  // pre-release entry for it, and later sources' entries for it are ignored.
  const owners = new Map<string, ExtensionCatalogSource>();
  const seen = new Set<string>();
  const removed: [string, string][] = [];
  const critical: [string, { reason: string; maxVersion?: string }][] = [];
  const warnings: string[] = [];

  const add = (source: ExtensionCatalogSource, { entries: fetched, control }: FetchedCatalog) => {
    for (const entry of fetched) {
      const owner = owners.get(entry.id);
      if (owner !== undefined && owner !== source) continue;
      const slot = `${entry.prerelease === true ? "prerelease" : "stable"}:${entry.id}`;
      if (seen.has(slot)) continue;
      const reserved = [
        entry.id,
        ...(entry.services ?? []).map(({ service }) => service),
        ...(entry.integrations ?? []).map(({ id }) => id),
      ]
        .map(reservedIdError)
        .find(Boolean);
      if (reserved) {
        warnings.push(`Catalog entry "${entry.id}" from ${source.label} was skipped: ${reserved}`);
        continue;
      }
      owners.set(entry.id, source);
      seen.add(slot);
      const resolved = resolveEntryTrust(source, entry);
      const { platform, webPlatform, ...metadata } = entry;
      entries.push({
        ...metadata,
        minPlatform: platform,
        minWebPlatform: webPlatform,
        catalogUrl: normalizeExtensionLocator(source.url),
        trust: resolved.trust,
        // A verified entry's authorized version and digest come from the
        // catalog entry that pins the manifest, not from whatever the
        // manifest URL currently serves.
        ...(resolved.verified
          ? {
              version: resolved.verified.version,
              manifestSha256: resolved.verified.manifestSha256,
            }
          : {}),
      });
    }
    for (const r of control.removed ?? []) removed.push([r.id, r.reason ?? "delisted"]);
    for (const c of control.critical ?? []) {
      critical.push([c.id, { reason: c.reason ?? "security advisory", maxVersion: c.maxVersion }]);
    }
  };

  // The default catalogue first: for an id it lists, its entry is the one shown.
  const fromDefault = await fetchDefaultCatalog(defaultSource);
  if (fromDefault)
    add(
      {
        url: defaultSource.mode === "override" ? defaultSource.url : LATEST_CATALOG_URL,
        label: DEFAULT_SOURCE_LABEL,
        isDefault: true,
      },
      fromDefault.fetched,
    );
  else acquisitionFailed = true;
  for (const source of operator) {
    try {
      add(source, await fetchCatalogFromUrl(source.url));
    } catch (err) {
      acquisitionFailed = true;
      logCatalogFailure(source.url, err);
    }
  }

  // A failed acquisition is not evidence that a catalog is empty. Preserve the
  // existing nonempty partial-build behavior and independent revocation feed.
  if (acquisitionFailed && entries.length === 0) {
    throw new ExtensionStoreError("catalog_acquisition_failed");
  }

  // The catalog's declared `version` is only a fallback — the manifest URL is the
  // source of truth. An entry pointing `manifest` at a moving "latest release"
  // url therefore surfaces new releases without a catalog edit per release.
  await applyLiveVersions(entries);

  if (!fromDefault)
    warnings.push(
      `The ${DEFAULT_SOURCE_LABEL} catalog could not be read; only the other sources are listed`,
    );

  return {
    entries,
    killSwitch: { removed, critical },
    ...(warnings.length > 0 ? { warnings } : {}),
    sourcesKey: key,
    // With the default catalogue unreadable, the build is the other sources
    // only: no verified entry and none of the default catalogue's denials.
    defaultSourceRead: fromDefault?.read ?? "unavailable",
  };
}

/**
 * One entry per extension, as the administrator's pre-release choices select
 * it. The cache holds every entry, so changing a choice needs no refetch.
 */
export async function getExtensionCatalog(forceRefresh = false): Promise<SelectedCatalogEntry[]> {
  const catalog = await getCatalogCached(forceRefresh);
  return selectCatalogEntries(catalog.entries, await prereleaseOptIns());
}

/** The catalog with the warnings of the build that produced it, for a refresh to report. */
export async function getExtensionCatalogWithWarnings(
  forceRefresh = false,
): Promise<{ entries: SelectedCatalogEntry[]; warnings: string[] }> {
  const catalog = await getCatalogCached(forceRefresh);
  return {
    entries: selectCatalogEntries(catalog.entries, await prereleaseOptIns()),
    warnings: Array.isArray(catalog.warnings)
      ? catalog.warnings.filter((warning) => typeof warning === "string")
      : [],
  };
}

/**
 * The denials admission and the store's lists apply. The feed's part comes
 * from its durable copy, fresh or stale, so a revoked extension stays refused
 * while the feed cannot be read and without Redis. With no copy ever stored
 * and the feed unreadable, only the catalogues' own blocks deny, and `stale`
 * says the feed was not checked. When the database holding the copy cannot
 * be read and the feed cannot be read either, `unverified` says so.
 */
export async function getKillSwitch(options: { maxAgeMs?: number } = {}): Promise<KillSwitch> {
  return killSwitchOf(await getCatalogCached(false), options);
}

/**
 * The catalogue list's inputs from one build: the entries, the denials and
 * the status agree, and the catalogue is read once.
 */
export async function getCatalogListing(): Promise<{
  entries: SelectedCatalogEntry[];
  kill: KillSwitch;
  catalogSource: { mode: CatalogSourceMode; read: CachedCatalog["defaultSourceRead"] };
}> {
  const { catalog, mode } = await getCatalogAndMode(false);
  return {
    entries: selectCatalogEntries(catalog.entries, await prereleaseOptIns()),
    kill: await killSwitchOf(catalog),
    catalogSource: { mode, read: catalog.defaultSourceRead },
  };
}

async function killSwitchOf(
  cached: CachedCatalog,
  options: { maxAgeMs?: number } = {},
): Promise<KillSwitch> {
  const revocations = await readRevocations({
    maxAgeMs: options.maxAgeMs ?? KILL_SWITCH_MAX_AGE_MS,
  });
  // Union of the catalog's own control block and the moving deny-only feed.
  // Both can only add denials: for one id the widest critical advisory wins,
  // whichever document or entry carries it.
  const removed = new Map(cached.killSwitch.removed);
  for (const [id, reason] of revocations.document.removed) removed.set(id, reason);
  const critical = mergeCriticalAdvisories([
    ...cached.killSwitch.critical,
    ...revocations.document.critical,
  ]);
  // Keep display text bounded. The original feed text determines the
  // identity of a notice.
  for (const [id, reason] of removed) removed.set(id, advisoryText(reason));
  for (const [id, advisory] of critical)
    critical.set(id, { ...advisory, reason: advisoryText(advisory.reason) });
  return {
    removed,
    critical,
    stale: revocations.stale,
    checkedAtMs: revocations.fetchedAtMs,
    unverified: revocations.unverified,
  };
}

/**
 * The cached catalogue when it was built from the sources named by `key`, null
 * when it was built from others or names none (written before catalogues named
 * their sources). A catalogue of these sources that is malformed is refused,
 * not taken as empty.
 */
function cachedCatalogFor(observed: string, key: string): CachedCatalog | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(observed);
  } catch {
    throw new ExtensionStoreError("invalid_catalog_snapshot");
  }
  if (!isCatalogRecord(parsed) || parsed.sourcesKey !== key) return null;
  try {
    const cached = parsed as unknown as CachedCatalog;
    const entries = cachedEntries.safeParse(cached.entries);
    if (
      !DEFAULT_SOURCE_READS.has(cached.defaultSourceRead) ||
      !entries.success ||
      !Array.isArray(cached.killSwitch.removed) ||
      !cached.killSwitch.removed.every(
        (item) =>
          Array.isArray(item) &&
          item.length === 2 &&
          typeof item[0] === "string" &&
          typeof item[1] === "string",
      ) ||
      !Array.isArray(cached.killSwitch.critical) ||
      !cached.killSwitch.critical.every(
        (item) =>
          Array.isArray(item) &&
          item.length === 2 &&
          typeof item[0] === "string" &&
          item[1] &&
          typeof item[1].reason === "string" &&
          (item[1].maxVersion === undefined || typeof item[1].maxVersion === "string"),
      )
    ) {
      throw new Error();
    }
    return { ...cached, entries: entries.data };
  } catch {
    throw new ExtensionStoreError("invalid_catalog_snapshot");
  }
}

async function getCatalogCached(forceRefresh: boolean): Promise<CachedCatalog> {
  return (await getCatalogAndMode(forceRefresh)).catalog;
}

async function getCatalogAndMode(
  forceRefresh: boolean,
): Promise<{ catalog: CachedCatalog; mode: CatalogSourceMode }> {
  if (forceRefresh && !redis) throw new ExtensionStoreError("source_storage_unavailable");
  const defaultSource = await defaultCatalogSource();
  const mode = defaultSource.mode;
  const operator = await listOperatorSources();
  const key = sourcesKey(defaultSource, operator);
  // Redis only caches: without it every read builds the catalogue.
  const observedCatalog = redis ? await readExtensionSnapshot(redis, CATALOG_CACHE_KEY) : null;
  if (!forceRefresh && observedCatalog !== null) {
    const cached = cachedCatalogFor(observedCatalog, key);
    if (cached) return { catalog: cached, mode };
  }
  const built = await buildCatalog(defaultSource, operator, key);
  if (redis) {
    // Await acknowledgement, including valid empty builds. A rejected publish
    // never returns the obsolete build as current; callers may deliberately read again.
    await publishExtensionCatalog(
      redis,
      CATALOG_CACHE_KEY,
      observedCatalog,
      JSON.stringify(built),
      // A degraded build is retried within the hour, not kept for a day.
      built.defaultSourceRead === "pinned-fallback" || built.defaultSourceRead === "unavailable"
        ? FALLBACK_CATALOG_CACHE_TTL
        : CATALOG_CACHE_TTL,
    );
  }
  return { catalog: built, mode };
}

/** Which default catalogue the store reads, and which address its entries came from. */
export async function getCatalogStatus(): Promise<{
  mode: CatalogSourceMode;
  read: CachedCatalog["defaultSourceRead"];
}> {
  const { catalog, mode } = await getCatalogAndMode(false);
  return { mode, read: catalog.defaultSourceRead };
}

export async function getExtensionCatalogEntry(id: string): Promise<SelectedCatalogEntry | null> {
  return (await getExtensionCatalog()).find((e) => e.id === id) ?? null;
}

/**
 * Resolve a catalog entry to a concrete, validated `extension.json` manifest:
 * fetch the linked manifest file, or assemble one from the entry's inline
 * service/integration components.
 */
export async function resolveExtensionManifest(
  entry: ExtensionCatalogEntry,
): Promise<ExtensionManifest> {
  let raw: unknown;
  if (entry.manifest && entry.manifestSha256) {
    // Verify the digest over the exact received bytes BEFORE they are parsed or
    // cached. Parsing first would expose the parser to unverified content and
    // would let a cache hold bytes that were never authorized.
    const text = await safeFetchText(
      normalizeExtensionLocator(entry.manifest),
      EXTENSION_FETCH_OPTIONS,
    );
    const digest = createHash("sha256").update(text, "utf8").digest("hex");
    if (digest !== entry.manifestSha256.toLowerCase()) {
      throw new ExtensionStoreError("digest_mismatch");
    }
    raw = JSON.parse(text) as unknown;
  } else if (entry.manifest) {
    if (entry.trust === "verified") {
      throw new ExtensionStoreError("missing_digest");
    }
    raw = await safeFetchJson<unknown>(
      normalizeExtensionLocator(entry.manifest),
      EXTENSION_FETCH_OPTIONS,
    );
  } else {
    raw = {
      id: entry.id,
      name: entry.name,
      version: entry.version,
      platform: entry.minPlatform,
      webPlatform: entry.minWebPlatform,
      services: entry.services,
      integrations: entry.integrations,
    };
  }
  const manifest = validatedManifest(raw);
  if (entry.trust === "verified") assertCommitPinnedServices(manifest);
  // The catalog entry and the manifest must describe the same thing. Without
  // this, an entry could authorize one id/version and install another. A version
  // the store read from this manifest URL itself authorizes nothing.
  if (manifest.id !== entry.id) {
    throw new ExtensionStoreError("id_mismatch");
  }
  if (entry.version && !entry.versionFromManifest && manifest.version !== entry.version) {
    throw new ExtensionStoreError("version_mismatch");
  }
  return manifest;
}

function validatedManifest(raw: unknown): ExtensionManifest {
  const parsed = coreServices.extensionManifestSchema.safeParse(raw);
  if (!parsed.success) throw new ExtensionStoreError("invalid_manifest");
  try {
    return {
      ...parsed.data,
      services: parsed.data.services?.map((service) => ({
        ...service,
        repo: assertAllowedGitUrl(service.repo).canonical,
      })),
      integrations: parsed.data.integrations?.map((integration) => ({
        ...integration,
        artifact: coreServices.canonicalExtensionLocator(integration.artifact),
      })),
    };
  } catch {
    throw new ExtensionStoreError("invalid_manifest");
  }
}

export function normalizeExtensionLocator(url: string): string {
  try {
    return coreServices.canonicalExtensionLocator(url);
  } catch {
    throw new ExtensionStoreError("invalid_manifest");
  }
}

/** Direct content has no catalog authorization to bind against or trust to inherit. */
export async function resolveDirectExtensionManifest(url: string): Promise<ExtensionManifest> {
  const raw = await safeFetchJson<unknown>(normalizeExtensionLocator(url), EXTENSION_FETCH_OPTIONS);
  return validatedManifest(raw);
}

export function isExtensionCompatible(entry: ExtensionCatalogEntry): boolean {
  if (
    entry.minPlatform !== undefined &&
    (typeof entry.minPlatform !== "string" || !satisfiesPlatformVersion(entry.minPlatform))
  )
    return false;
  if (
    entry.minWebPlatform !== undefined &&
    (typeof entry.minWebPlatform !== "string" || !satisfiesWebPlatformVersion(entry.minWebPlatform))
  )
    return false;
  return true;
}

export interface InstalledExtensionView extends InstalledExtensionRow {
  components: Array<{ kind: string; componentId: string }>;
}

export async function listInstalledExtensions(): Promise<InstalledExtensionView[]> {
  const rows = await db.select().from(installedExtension);
  const comps = await db.select().from(installedExtensionComponent);
  const byExt = new Map<string, Array<{ kind: string; componentId: string }>>();
  for (const c of comps) {
    const arr = byExt.get(c.extensionId) ?? [];
    arr.push({ kind: c.kind, componentId: c.componentId });
    byExt.set(c.extensionId, arr);
  }
  return rows.map((r) => ({ ...r, components: byExt.get(r.id) ?? [] }));
}

export { PLATFORM_VERSION };
