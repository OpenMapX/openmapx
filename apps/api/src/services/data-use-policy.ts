import { createHash, createHmac, randomBytes } from "node:crypto";
import { getAllIntegrations } from "../integration-host";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
import { installProviderAccess, providerServices } from "./provider-access";
import { resolveSettingValues, settingDefinition, settingFromEnvironment } from "./settings";

type Selection = { localOnly: boolean; approved: Set<string> };
// Never expose a digest that would allow guessing credentials offline. As with
// the rate limiter, use a per-process secret when running outside a deployment.
const cacheSecret = process.env.BETTER_AUTH_SECRET || randomBytes(32);
const closed: Selection = { localOnly: true, approved: new Set() };
const empty = new Set<string>();
let access = {
  revision: "closed:",
  ready: false,
  localOnly: true,
  denied: empty,
  blocked: empty,
  approved: empty,
  enabled: empty,
};
export function bindProviderAccess() {
  return installProviderAccess(() =>
    cache?.authoritative && Date.now() - cache.at < CACHE_TTL_MS
      ? access
      : { ...access, ready: false, revision: "closed:" },
  );
}

export interface DataUsePolicy {
  /** Allow sources whose licence forbids commercial use (`commercialUse: "no"`). */
  allowNonCommercial: boolean;
  /** Allow sources with unclear/undocumented terms (`commercialUse: "unknown"`). */
  allowGreyArea: boolean;
}

const NON_COMMERCIAL_SETTING = "dataUse.allowNonCommercial";
const GREY_AREA_SETTING = "dataUse.allowGreyArea";

interface PolicyCache {
  selection: Selection;
  value: DataUsePolicy;
  authoritative: boolean;
  at: number;
  // Gated sets derived from the policy + the integration registry, recomputed
  // together on every refresh so the synchronous getters (used by the hot
  // per-response preSerialization hook) always have an answer without awaiting.
  gatedSources: Set<string>;
  gatedIntegrations: Set<string>;
}

let cache: PolicyCache | null = null;
let generation = 0;
let inFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
const CACHE_TTL_MS = 30_000;
const RETRY_MS = 1_000;

/**
 * Resolve the policy from env and the database. When the database cannot be
 * read, the previous policy's values stand in for the stored settings (an
 * environment pin still applies) and the result is not authoritative: a
 * database outage must not turn a stored exclusion into "allowed". With no
 * previous policy, on the very first load, nothing is known about the stored
 * settings, so both restricted classes are excluded until a load succeeds:
 * hiding data for one retry is better than showing data an operator excluded.
 */
async function loadPolicy(
  previous: PolicyCache | null,
): Promise<{ value: DataUsePolicy; authoritative: boolean; selection: Selection }> {
  const envNC = settingFromEnvironment(settingDefinition(NON_COMMERCIAL_SETTING)) as
    | boolean
    | undefined;
  const envGrey = settingFromEnvironment(settingDefinition(GREY_AREA_SETTING)) as
    | boolean
    | undefined;
  try {
    const values = await resolveSettingValues([
      NON_COMMERCIAL_SETTING,
      GREY_AREA_SETTING,
      "dataUse.localQueriesOnly",
      "dataUse.approvedSources",
    ]);
    return {
      value: {
        allowNonCommercial: values[NON_COMMERCIAL_SETTING] as boolean,
        allowGreyArea: values[GREY_AREA_SETTING] as boolean,
      },
      selection: {
        localOnly: values["dataUse.localQueriesOnly"] !== false,
        approved: new Set(
          String(values["dataUse.approvedSources"] ?? "")
            .split(",")
            .map((id) => id.trim())
            .filter(Boolean),
        ),
      },
      authoritative: true,
    };
  } catch (err) {
    // Writer authority is lost either way; what display falls back to
    // depends on whether there is a last good policy to keep.
    appLogger.add({
      level: "warn",
      source: "data-use-policy",
      message: previous
        ? "Data-use policy refresh failed; keeping the last good policy"
        : "Data-use policy could not be loaded; excluding both restricted classes until it can",
      time: Date.now(),
      metadata: { errorClass: safeErrorClass(err) },
    });
    return {
      value: {
        allowNonCommercial: envNC ?? previous?.value.allowNonCommercial ?? false,
        allowGreyArea: envGrey ?? previous?.value.allowGreyArea ?? false,
      },
      selection: closed,
      authoritative: false,
    };
  }
}

// Data and link licences are independent of hosted service eligibility.
const managed = new Set(["osrm", "brouter", "motis-rt"]);
const links = new Set(["ride-deeplink", "flights", "food-delivery", "hotels"]);
export function providerSettingsPreview(values: Record<string, unknown>) {
  const sources = new Set<string>(["search-nlp-cloud"]);
  const recipients = new Set<string>();
  const approved = new Set(
    String(values["dataUse.approvedSources"] || "")
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  const denied = computeGatedSources(
    {
      allowGreyArea: values[GREY_AREA_SETTING] === true,
      allowNonCommercial: values[NON_COMMERCIAL_SETTING] === true,
    },
    { approved, localOnly: false },
  );
  for (const integration of getAllIntegrations()) {
    if (links.has(integration.id)) continue;
    for (const ds of integration.manifest.dataSources ?? []) {
      if (managed.has(ds.sourceId)) continue;
      sources.add(ds.sourceId);
      if (integration.enabled && !denied.has(ds.sourceId)) recipients.add(ds.sourceId);
    }
    if (integration.enabled && integration.id === "search-nlp" && approved.has("search-nlp-cloud"))
      recipients.add("search-nlp-cloud");
  }
  if (values["basemap.onlineApproved"] === true && values["basemap.provider"] === "openfreemap")
    recipients.add("openfreemap");
  if (
    values["basemap.imagery"] === "maptiler" &&
    values["maptiler.satelliteProxyApproved"] === true
  )
    recipients.add("maptiler-satellite");
  return { sources: [...sources].sort(), recipients: [...recipients].sort() };
}

function computeGatedSources(policy: DataUsePolicy, selection: Selection) {
  const gated = new Set<string>();
  for (const integration of getAllIntegrations()) {
    for (const ds of integration.manifest.dataSources ?? []) {
      const id = ds.sourceId;
      const approved = selection.approved.has(id);
      const config = integration.config ?? {};
      if (
        ["met-norway", "open-meteo", "open-meteo-air-quality", "open-meteo-marine"].includes(id)
      ) {
        // Freshness and aggregate product quotas are not established.
        gated.add(id);
      } else if (id === "openweathermap" || id === "bright-sky") {
        if (!approved || selection.localOnly) gated.add(id);
      } else if (id === "transitous") {
        if (
          selection.localOnly ||
          !approved ||
          !policy.allowNonCommercial ||
          !(
            "hostedTransitousAllowed" in integration && integration.hostedTransitousAllowed === true
          )
        )
          gated.add(id);
      } else if (id.startsWith("overpass-ch-")) {
        if (
          selection.localOnly ||
          config.overpassChPlan !== "paid-approved" ||
          !config.overpassChKey ||
          !config.overpassChMode ||
          config.overpassChMode === "off"
        )
          gated.add(id);
      } else if (id === "maptiler") {
        if (selection.localOnly || config.proxyAgreement !== true) gated.add(id);
      } else if (id === "opensnowmap" || id === "waymarked-trails" || id === "komoot") {
        gated.add(id);
      } else if (ds.commercialUse === "no" || ds.commercialUse === "unknown") {
        if (
          !approved ||
          selection.localOnly ||
          !(ds.commercialUse === "no" ? policy.allowNonCommercial : policy.allowGreyArea)
        )
          gated.add(id);
      } else if (
        ds.commercialUse === "conditional" &&
        !managed.has(id) &&
        !(links.has(integration.id) && ds.endUserExposure === "direct") &&
        (!approved || selection.localOnly)
      ) {
        gated.add(id);
      }
    }
  }
  return gated;
}

/**
 * Integration ids whose data sources are *entirely* gated by the current policy.
 * Used by orchestrators that key on the integration/provider rather than a
 * per-item `source` field — transit (`provider.id` ≠ `sourceId`), knowledge
 * (results merge into one untagged object), and the AQI route — where the
 * per-item response filter can't reach the data. An integration with at least
 * one still-allowed source is kept; its permitted data flows and any gated
 * per-item rows are handled by `filterGatedSources` downstream.
 */
function computeGatedIntegrations(gatedSources: Set<string>): Set<string> {
  const result = new Set<string>();
  if (gatedSources.size === 0) return result;
  for (const integration of getAllIntegrations()) {
    const sources = integration.manifest.dataSources ?? [];
    if (sources.length === 0) continue;
    if (sources.every((ds) => gatedSources.has(ds.sourceId))) result.add(integration.id);
  }
  return result;
}

/**
 * Reload the policy from env + DB and recompute the gated sets into the cache.
 * Side-effect-only so the lazy async path and the background timer can share it.
 * `loadPolicy` swallows DB errors (keeping the last good policy), so this
 * resolves even when the DB is down.
 */
export async function refreshDataUsePolicy(): Promise<void> {
  const started = generation;
  inFlight ??= loadPolicy(cache)
    .then(({ value, authoritative, selection }) => {
      if (started !== generation) return;
      const gatedSources = computeGatedSources(value, selection);
      const gatedIntegrations = computeGatedIntegrations(gatedSources);
      const enabled = new Set(
        getAllIntegrations()
          .filter((i) => i.enabled)
          .map((i) => i.id),
      );
      const revision =
        createHmac("sha256", cacheSecret)
          .update(
            JSON.stringify([
              value,
              selection.localOnly,
              [...selection.approved].sort(),
              [...gatedSources].sort(),
              [...enabled].sort(),
              providerServices(),
              getAllIntegrations()
                .filter((i) => i.enabled)
                .map((i) => [i.id, i.config, i.resolvedServices]),
              authoritative,
            ]),
          )
          .digest("hex")
          .slice(0, 20) + ":";
      access = {
        ready: authoritative,
        revision,
        localOnly: selection.localOnly,
        approved: selection.approved,
        denied: gatedSources,
        blocked: gatedIntegrations,
        enabled,
      };
      cache = { value, selection, authoritative, at: Date.now(), gatedSources, gatedIntegrations };
    })
    .finally(() => {
      if (started === generation) inFlight = null;
    });
  await inFlight;
  // A settings write must wait for a current read even if another invalidation intervened.
  if (started !== generation) await ensureFresh();
}

async function ensureFresh(): Promise<PolicyCache> {
  if (cache && Date.now() - cache.at < (cache.authoritative ? CACHE_TTL_MS : RETRY_MS))
    return cache;
  await refreshDataUsePolicy();
  return cache as PolicyCache;
}

/**
 * Warm the cache once (call before the server starts listening) and start a
 * background refresh on the same TTL; the interval is `unref`'d so it never
 * keeps the process alive on its own. The eagerly-warm cache is what lets the
 * preSerialization hook read the gated set *synchronously* — and a synchronous
 * hook cannot open the resolve-undefined-races-a-second-send window that an
 * async one does (see [[project-fastify-return-reply-contract]]).
 */
export async function startDataUsePolicyRefresh(): Promise<void> {
  await refreshDataUsePolicy();
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    void refreshDataUsePolicy().catch(() => {
      // Keep serving the last-good gated sets; the next tick retries.
    });
  }, CACHE_TTL_MS);
  refreshTimer.unref?.();
}

export function stopDataUsePolicyRefresh(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

/** Apply committed restrictions immediately. Only a successful read may relax them. */
export function invalidateDataUsePolicy(
  committed: readonly { key: string; value: unknown }[] = [],
): void {
  generation++;
  inFlight = null;
  if (!cache) return;
  const value = { ...cache.value };
  for (const { key, value: allowed } of committed) {
    if (allowed !== false) continue;
    if (key === NON_COMMERCIAL_SETTING) value.allowNonCommercial = false;
    if (key === GREY_AREA_SETTING) value.allowGreyArea = false;
  }
  const selection = closed;
  const gatedSources = computeGatedSources(value, selection);
  cache = {
    selection,
    value,
    authoritative: false,
    at: 0,
    gatedSources,
    gatedIntegrations: computeGatedIntegrations(gatedSources),
  };
}

export async function getDataUsePolicy(): Promise<DataUsePolicy> {
  return (await ensureFresh()).value;
}

export async function getGatedSourceIds(): Promise<Set<string>> {
  return (await ensureFresh()).gatedSources;
}

export async function getGatedIntegrationIds(): Promise<Set<string>> {
  return (await ensureFresh()).gatedIntegrations;
}

/**
 * Synchronous view of the gated source ids for the per-response
 * preSerialization hook. Returns the last refreshed set (restricted until the first
 * refresh, which `startDataUsePolicyRefresh` runs before the server listens).
 */
export function getGatedSourceIdsSync(): Set<string> {
  return (
    cache?.gatedSources ??
    computeGatedSources({ allowGreyArea: false, allowNonCommercial: false }, closed)
  );
}

/** Synchronous companion to {@link getGatedIntegrationIds}. */
export function getGatedIntegrationIdsSync(): Set<string> {
  return cache?.gatedIntegrations ?? computeGatedIntegrations(getGatedSourceIdsSync());
}

/**
 * Does a single result item come *only* from gated sources? Provenance is read
 * from the item's own `source`/`sources`, or — for GeoJSON features, which carry
 * it one level down — from `properties.source`/`properties.sources`. Without the
 * `properties` fallback a gated feature would slip past the array filter and have
 * its `properties` nulled by the recursion below instead of being dropped.
 */
function itemFullyGated(item: unknown, gated: Set<string>): boolean {
  if (!item || typeof item !== "object") return false;
  const o = item as {
    source?: unknown;
    sources?: unknown;
    properties?: { source?: unknown; sources?: unknown } | null;
  };
  const source =
    typeof o.source === "string"
      ? o.source
      : typeof o.properties?.source === "string"
        ? o.properties.source
        : undefined;
  if (source !== undefined && gated.has(source)) return true;
  const sources = Array.isArray(o.sources)
    ? o.sources
    : Array.isArray(o.properties?.sources)
      ? o.properties.sources
      : undefined;
  if (sources && sources.length > 0) {
    return sources.some((s) => typeof s === "string" && gated.has(s));
  }
  return false;
}

/**
 * Recursively strip data with any gated contributor out of an API
 * response payload:
 *   - array items whose `source` / `sources` include a gated contributor are removed;
 *   - a structured single-source object (e.g. a weather `{ source: "open-meteo", … }`
 *     response) collapses to `null`.
 * Keys on `sourceId` (data-source metadata / attribution) are deliberately NOT
 * matched, so the integration registry and the /privacy + /terms disclosure
 * tables keep listing every source regardless of policy.
 *
 * Copy-on-write: subtrees that contain nothing gated are returned by the same
 * reference, so the common case (gated set non-empty but the payload clean)
 * costs a walk, not a deep clone of every response. Where something IS removed,
 * fresh objects are built along that path — the payload may be a reference the
 * handler still holds (or has cached), so it is never mutated in place.
 */
export function filterGatedSources<T>(value: T, gated: Set<string>): T {
  if (Array.isArray(value)) {
    let changed = false;
    const out: unknown[] = [];
    for (const item of value) {
      if (itemFullyGated(item, gated)) {
        changed = true;
        continue;
      }
      const filtered = filterGatedSources(item, gated);
      if (filtered !== item) changed = true;
      out.push(filtered);
    }
    return (changed ? out : value) as T;
  }
  if (value && typeof value === "object") {
    // Only recurse into plain objects. Anything with a prototype — Date,
    // Buffer, class instances — serializes via its own toJSON/serializer and
    // carries no source-tagged rows; rebuilding it via Object.keys would
    // corrupt it (a drizzle Date field would become `{}`).
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    // A standalone object with any gated contributor collapses to null —
    // e.g. a single-source weather `{ source: "open-meteo", … }` response. Uses
    // the same predicate as the array filter, so an object whose provenance is a
    // fully-gated `sources` array or a GeoJSON `properties.source` is caught too.
    if (itemFullyGated(value, gated)) return null as unknown as T;
    const obj = value as Record<string, unknown>;
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(obj)) {
      const filtered = filterGatedSources(obj[key], gated);
      if (filtered !== obj[key]) changed = true;
      out[key] = filtered;
    }
    return (changed ? out : value) as T;
  }
  return value;
}

/** Existing policy authority, leased for a shared road-event writer. */
export async function getRoadConditionsPolicySnapshot() {
  const current = await ensureFresh();
  const disallowedSourceIds = [...current.gatedSources].sort();
  const revision = createHash("sha256")
    .update(JSON.stringify({ policy: current.value, disallowedSourceIds }))
    .digest("hex");
  return {
    schemaVersion: 1 as const,
    authoritative: current.authoritative,
    evaluatedAt: new Date().toISOString(),
    validUntil: current.authoritative ? new Date(current.at + 150_000).toISOString() : null,
    revision,
    disallowedSourceIds,
    allowGreyArea: current.value.allowGreyArea,
    allowNonCommercial: current.value.allowNonCommercial,
  };
}
