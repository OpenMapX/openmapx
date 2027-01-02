import { createHash, createHmac, randomBytes } from "node:crypto";
import { asksProvider, type LoadedIntegration } from "@openmapx/integration-framework";
import { getAllIntegrations } from "../integration-host";
import { hasOwnedService } from "../utils/integration-http-policy";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
import { asksWithCurrentSettings } from "./integration-recipients";
import { installProviderAccess, type ProviderSnapshot, providerServices } from "./provider-access";
import { resolveSettingValues, settingDefinition, settingFromEnvironment } from "./settings";

type PolicyOwner = LoadedIntegration & { hostedTransitousAllowed?: boolean };
type Source = NonNullable<PolicyOwner["manifest"]["dataSources"]>[number];
// Never expose a digest that would allow guessing credentials offline. As with
// the rate limiter, use a per-process secret when running outside a deployment.
const cacheSecret = process.env.BETTER_AUTH_SECRET || randomBytes(32);
const empty = new Set<string>();
let access: ProviderSnapshot = {
  revision: "closed:",
  ready: false,
  localOnly: true,
  denied: empty,
  blocked: empty,
  enabled: empty,
};
let registryCurrent: (() => Promise<boolean>) | undefined;
export function bindProviderAccess(checkRegistry?: () => Promise<boolean>) {
  registryCurrent = checkRegistry;
  const unbind = installProviderAccess(
    () =>
      cache?.authoritative && Date.now() - cache.at < CACHE_TTL_MS
        ? access
        : { ...access, ready: false, revision: "closed:" },
    refreshDataUsePolicy,
  );
  return () => {
    unbind();
    if (registryCurrent === checkRegistry) registryCurrent = undefined;
  };
}

export interface DataUsePolicy {
  /** Allow sources whose licence forbids commercial use (`commercialUse: "no"`). */
  allowNonCommercial: boolean;
  /** Allow sources with unclear/undocumented terms (`commercialUse: "unknown"`). */
  allowGreyArea: boolean;
}

const NON_COMMERCIAL_SETTING = "dataUse.allowNonCommercial";
const GREY_AREA_SETTING = "dataUse.allowGreyArea";
const LOCAL_ONLY_SETTING = "dataUse.localQueriesOnly";

interface PolicyCache {
  /** What the derived sets were computed from; see {@link policyInputs}. */
  inputs: readonly unknown[];
  localOnly: boolean;
  value: DataUsePolicy;
  authoritative: boolean;
  at: number;
  // Gated sets derived from the policy + the integration registry, recomputed
  // together on every refresh so the synchronous getters (used by the hot
  // per-response preSerialization hook) always have an answer without awaiting.
  gatedSources: Set<string>;
  providerExclusions: Set<string>;
  gatedIntegrations: Set<string>;
}

let cache: PolicyCache | null = null;
let generation = 0;
let inFlight: Promise<void> | null = null;
let refreshTimer: ReturnType<typeof setInterval> | null = null;
const CACHE_TTL_MS = 30_000;
const RETRY_MS = 1_000;

/**
 * Everything the derived sets and the revision are computed from, as one
 * flat list of primitives and object references. The policy is read again
 * before and after every provider request, and almost always finds the same
 * inputs, so equal lists reuse the last derivation instead of hashing every
 * manifest and configuration again. A field that changes more often than
 * needed only costs a recomputation.
 */
function policyInputs(
  values: Record<string, unknown>,
  integrations: readonly PolicyOwner[],
): unknown[] {
  const inputs: unknown[] = [
    values[NON_COMMERCIAL_SETTING],
    values[GREY_AREA_SETTING],
    values[LOCAL_ONLY_SETTING],
    providerServices(),
  ];
  for (const owner of integrations) {
    const { config, enabled, hostedTransitousAllowed, manifest, resolvedServices } = owner;
    inputs.push(owner, enabled, hostedTransitousAllowed, manifest);
    // Setup may publish sources or change values on the objects it was given.
    inputs.push(manifest.version, manifest.runtimeDataSources);
    for (const source of manifest.dataSources ?? []) inputs.push(source);
    for (const key in config) inputs.push(key, config[key]);
    for (const id in resolvedServices) {
      const service: object | undefined = resolvedServices[id];
      inputs.push(id, ...Object.values(service ?? {}));
    }
  }
  return inputs;
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
}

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
): Promise<Pick<PolicyCache, "value" | "authoritative" | "localOnly" | "inputs">> {
  const envNC = settingFromEnvironment(settingDefinition(NON_COMMERCIAL_SETTING)) as
    | boolean
    | undefined;
  const envGrey = settingFromEnvironment(settingDefinition(GREY_AREA_SETTING)) as
    | boolean
    | undefined;
  try {
    if (registryCurrent && !(await registryCurrent())) {
      return {
        value: { allowNonCommercial: false, allowGreyArea: false },
        localOnly: true,
        authoritative: false,
        inputs: [],
      };
    }
    const values = await resolveSettingValues([
      NON_COMMERCIAL_SETTING,
      GREY_AREA_SETTING,
      LOCAL_ONLY_SETTING,
    ]);
    const inputs = policyInputs(values, getAllIntegrations());
    if (previous?.authoritative && sameInputs(previous.inputs, inputs)) return previous;
    return {
      inputs,
      value: {
        allowNonCommercial: values[NON_COMMERCIAL_SETTING] as boolean,
        allowGreyArea: values[GREY_AREA_SETTING] as boolean,
      },
      localOnly: values[LOCAL_ONLY_SETTING] !== false,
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
      localOnly: true,
      authoritative: false,
      inputs: [],
    };
  }
}

/** Sources whose licence class the administrator excluded. */
function computeGatedSources(policy: DataUsePolicy) {
  const gated = new Set<string>();
  for (const owner of getAllIntegrations()) {
    for (const { sourceId, commercialUse } of owner.manifest.dataSources ?? []) {
      if (
        (commercialUse === "no" && !policy.allowNonCommercial) ||
        (commercialUse === "unknown" && !policy.allowGreyArea)
      )
        gated.add(sourceId);
    }
  }
  return gated;
}

/** Whether `source` can answer for `owner`, and if so without leaving this instance. */
function sourceReach(owner: PolicyOwner, source: Source): "local" | "remote" | "unconfigured" {
  if (!asksProvider(source)) return "local";
  // An extension's own service answers for the sources it credits. What that
  // service contacts is up to it, as for every other service of the instance.
  if (!owner.isBuiltIn && hasOwnedService(owner)) return "local";
  return asksWithCurrentSettings(owner, source) ? "remote" : "unconfigured";
}

// Attribution follows the data. A locally stored copy can remain displayable
// while its provider may no longer be asked.
function requestRestrictions(gatedSources: Set<string>, localOnly: boolean) {
  // One owner without credentials cannot disable another's working account.
  const available = new Set<string>();
  const unavailable = new Set<string>();
  const gatedIntegrations = new Set<string>();
  for (const owner of getAllIntegrations()) {
    const sources = owner.manifest.dataSources ?? [];
    let usable = false;
    for (const source of sources) {
      if (gatedSources.has(source.sourceId)) continue;
      const reach = sourceReach(owner, source);
      if (reach === "local" || (reach === "remote" && !localOnly)) {
        usable = true;
        if (owner.enabled) available.add(source.sourceId);
      } else unavailable.add(source.sourceId);
    }
    if (sources.length && !usable) gatedIntegrations.add(owner.id);
  }
  const providerExclusions = new Set(gatedSources);
  for (const id of unavailable) if (!available.has(id)) providerExclusions.add(id);
  return { providerExclusions, gatedIntegrations };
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
    .then((loaded) => {
      if (started !== generation) return;
      if (loaded === cache) {
        cache.at = Date.now();
        return;
      }
      const { value, authoritative, localOnly, inputs } = loaded;
      const gatedSources = computeGatedSources(value);
      const restrictions = requestRestrictions(gatedSources, localOnly);
      const active = getAllIntegrations().filter((i) => i.enabled);
      const enabled = new Set(active.map((i) => i.id));
      const revision = `${createHmac("sha256", cacheSecret)
        .update(
          JSON.stringify([
            value,
            localOnly,
            [...gatedSources].sort(),
            [...restrictions.providerExclusions].sort(),
            [...enabled].sort(),
            providerServices(),
            active.map((i) => [
              i.id,
              i.config,
              i.resolvedServices,
              i.manifest.runtimeDataSources ? i.manifest.dataSources : undefined,
            ]),
            authoritative,
          ]),
        )
        .digest("hex")
        .slice(0, 20)}:`;
      access = {
        ready: authoritative,
        revision,
        localOnly,
        denied: gatedSources,
        blocked: restrictions.gatedIntegrations,
        enabled,
      };
      cache = {
        inputs,
        value,
        localOnly,
        authoritative,
        at: Date.now(),
        gatedSources,
        ...restrictions,
      };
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
 * background refresh at twice the pace of the TTL, so that a slow read ends
 * before the settings count as unreadable; the interval is `unref`'d so it never
 * keeps the process alive on its own. The eagerly-warm cache is what lets the
 * preSerialization hook read the gated set *synchronously*, and a synchronous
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
  }, CACHE_TTL_MS / 2);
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
  const gatedSources = computeGatedSources(value);
  cache = {
    inputs: [],
    localOnly: true,
    value,
    authoritative: false,
    at: 0,
    gatedSources,
    ...requestRestrictions(gatedSources, true),
  };
}

export async function getDataUsePolicy(): Promise<DataUsePolicy> {
  return (await ensureFresh()).value;
}

export async function getGatedSourceIds(): Promise<Set<string>> {
  return (await ensureFresh()).gatedSources;
}

export async function getProviderSourceExclusions(): Promise<Set<string>> {
  return (await ensureFresh()).providerExclusions;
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
    cache?.gatedSources ?? computeGatedSources({ allowGreyArea: false, allowNonCommercial: false })
  );
}

/** Synchronous companion to {@link getGatedIntegrationIds}. */
export function getGatedIntegrationIdsSync(): Set<string> {
  return (
    cache?.gatedIntegrations ?? requestRestrictions(getGatedSourceIdsSync(), true).gatedIntegrations
  );
}

/**
 * Does a single result item come *only* from gated sources? Provenance is read
 * from the item's own `source`/`sources`, or (for GeoJSON features, which carry
 * it one level down) from `properties.source`/`properties.sources`. Without the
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
  const ownSource = o.source;
  if (typeof ownSource === "string") {
    if (gated.has(ownSource)) return true;
  } else {
    const propSource = o.properties?.source;
    if (typeof propSource === "string" && gated.has(propSource)) return true;
  }
  const ownSources = o.sources;
  const sources = Array.isArray(ownSources)
    ? ownSources
    : Array.isArray(o.properties?.sources)
      ? o.properties.sources
      : undefined;
  if (sources !== undefined) {
    for (let i = 0; i < sources.length; i += 1) {
      const s = sources[i];
      if (typeof s === "string" && gated.has(s)) return true;
    }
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
 * matched, so registry metadata and attribution remain complete. The privacy
 * page selects eligible recipients separately.
 *
 * Copy-on-write: subtrees that contain nothing gated are returned by the same
 * reference, so the common case (gated set non-empty but the payload clean)
 * costs a walk that allocates nothing. Where something IS removed,
 * fresh objects are built along that path: the payload may be a reference the
 * handler still holds (or has cached), so it is never mutated in place.
 */
export function filterGatedSources<T>(value: T, gated: Set<string>): T {
  if (gated.size === 0 || !value || typeof value !== "object") return value;
  if (Array.isArray(value)) return filterArray(value, gated) as unknown as T;
  if (!isPlainObject(value)) return value;
  // A standalone object with any gated contributor collapses to null:
  // e.g. a single-source weather `{ source: "open-meteo", … }` response. Uses
  // the same predicate as the array filter, so an object whose provenance is a
  // fully-gated `sources` array or a GeoJSON `properties.source` is caught too.
  if (itemFullyGated(value, gated)) return null as unknown as T;
  return filterPlainObject(value as Record<string, unknown>, gated) as unknown as T;
}

/**
 * Only plain objects are searched. Anything with a prototype (Date, Buffer,
 * class instances) serializes via its own toJSON/serializer and carries no
 * source-tagged rows; rebuilding it via Object.keys would corrupt it (a drizzle
 * Date field would become `{}`).
 */
function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function filterArray(value: unknown[], gated: Set<string>): unknown[] {
  let out: unknown[] | undefined;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!item || typeof item !== "object") {
      if (out) out.push(item);
      continue;
    }
    if (Array.isArray(item)) {
      const tagged = item as unknown[] & {
        source?: unknown;
        sources?: unknown;
        properties?: unknown;
      };
      if (
        (tagged.source !== undefined ||
          tagged.sources !== undefined ||
          tagged.properties !== undefined) &&
        itemFullyGated(item, gated)
      ) {
        out ??= value.slice(0, i);
        continue;
      }
      // Fast scan for arrays of primitives (e.g. GeoJSON coordinate tuples) without recursing.
      let hasObject = false;
      for (let j = 0; j < item.length; j += 1) {
        const el = item[j];
        if (el && typeof el === "object") {
          hasObject = true;
          break;
        }
      }
      if (!hasObject) {
        if (out) out.push(item);
        continue;
      }
      const filtered = filterArray(item, gated);
      if (filtered !== item) out ??= value.slice(0, i);
      if (out) out.push(filtered);
      continue;
    }
    if (itemFullyGated(item, gated)) {
      out ??= value.slice(0, i);
      continue;
    }
    const filtered = isPlainObject(item)
      ? filterPlainObject(item as Record<string, unknown>, gated)
      : item;
    if (filtered !== item) out ??= value.slice(0, i);
    if (out) out.push(filtered);
  }
  return out ?? value;
}

function filterPlainObject(
  obj: Record<string, unknown>,
  gated: Set<string>,
): Record<string, unknown> {
  let out: Record<string, unknown> | undefined;
  for (const key in obj) {
    if (!Object.hasOwn(obj, key)) continue;
    const child = obj[key];
    if (!child || typeof child !== "object") continue;
    let filtered: unknown;
    if (Array.isArray(child)) {
      filtered = filterArray(child, gated);
    } else if (isPlainObject(child)) {
      filtered = itemFullyGated(child, gated)
        ? null
        : filterPlainObject(child as Record<string, unknown>, gated);
    } else {
      continue;
    }
    if (filtered !== child) {
      out ??= { ...obj };
      out[key] = filtered;
    }
  }
  return out ?? obj;
}

/** Existing policy authority, leased for a shared road-event writer. */
export async function getRoadConditionsPolicySnapshot(includeDisplay = false) {
  const current = await ensureFresh();
  const disallowedSourceIds = [...current.providerExclusions].sort();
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
    // Keep the writer wire contract and lease identity independent of host display caches.
    ...(includeDisplay
      ? {
          disallowedDataSourceIds: [...current.gatedSources].sort(),
          displayRevision: access.revision,
        }
      : {}),
    allowGreyArea: current.value.allowGreyArea,
    allowNonCommercial: current.value.allowNonCommercial,
  };
}
