import { createHash, createHmac, randomBytes } from "node:crypto";
import { getAllIntegrations } from "../integration-host";
import { safeErrorClass } from "../utils/safe-log-fields";
import { appLogger } from "./app-logger";
import { configuredBindings } from "./installed-remote";
import {
  installProviderAccess,
  providerServices,
  remoteCatalogueIdentity,
} from "./provider-access";
import {
  decideProvider,
  deliveringSource,
  missingAccounts,
  operationReceipt,
  publicReason,
  supportsOperation,
} from "./provider-operations";
import {
  approvalCode,
  cameraApprovalId,
  deniedByPolicy,
  localOrLink,
  sourceDecision,
} from "./provider-policy";
import { activateCredentials, credentialStates } from "./remote-binding-credentials";
import { bindingId, type RemoteBinding, sourceApprovalId } from "./remote-service-binding";
import { retireRemoteSessions } from "./remote-sessions";
import { resolveSettingValues, settingDefinition, settingFromEnvironment } from "./settings";

type Bindings = ReturnType<typeof configuredBindings>;
type PolicyOwner = ReturnType<typeof getAllIntegrations>[number] & {
  hostedTransitousAllowed?: boolean;
};
type Selection = { localOnly: boolean; approved: Set<string>; bindings?: Bindings };
// Never expose a digest that would allow guessing credentials offline. As with
// the rate limiter, use a per-process secret when running outside a deployment.
const cacheSecret = process.env.BETTER_AUTH_SECRET || randomBytes(32);
const closed: Selection = { localOnly: true, approved: new Set() };
const empty = new Set<string>();
let access: import("./provider-operations").ProviderSnapshot = {
  revision: "closed:",
  ready: false,
  localOnly: true,
  denied: empty,
  blocked: empty,
  approved: empty,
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

interface PolicyCache {
  /** What the derived sets were computed from; see {@link policyInputs}. */
  inputs: readonly unknown[];
  selection: Selection;
  value: DataUsePolicy;
  authoritative: boolean;
  at: number;
  // Gated sets derived from the policy + the integration registry, recomputed
  // together on every refresh so the synchronous getters (used by the hot
  // per-response preSerialization hook) always have an answer without awaiting.
  gatedSources: Set<string>;
  gatedRequests: Set<string>;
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
 * Everything the derived sets, approvals and revision are computed from, as one
 * flat list of primitives and object references. The policy is read again
 * before and after every provider request, and almost always finds the same
 * inputs, so equal lists reuse the last derivation instead of hashing every
 * manifest and account again. A field that changes more often than needed only
 * costs a recomputation.
 */
function policyInputs(
  values: Record<string, unknown>,
  bindings: Bindings,
  integrations: readonly PolicyOwner[],
): unknown[] {
  const inputs: unknown[] = [
    values[NON_COMMERCIAL_SETTING],
    values[GREY_AREA_SETTING],
    values["dataUse.localQueriesOnly"],
    values["dataUse.approvedSources"],
    providerServices(),
    process.env.MAPTILER_API_KEY,
    process.env.TOMTOM_TRAFFIC_KEY,
    process.env.TOMTOM_TRAFFIC_URL,
    process.env.TRANSITOUS_CONTACT,
  ];
  for (const [owner, binding] of bindings) inputs.push(owner, binding.identity);
  for (const owner of integrations) {
    const { config, enabled, hostedTransitousAllowed, manifest, resolvedServices } = owner;
    inputs.push(owner, enabled, hostedTransitousAllowed, manifest);
    // Setup may publish sources or change values on the objects it was given.
    inputs.push(manifest.version, manifest.runtimeDataSources);
    if (manifest.runtimeDataSources) inputs.push(remoteCatalogueIdentity(owner));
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
): Promise<Pick<PolicyCache, "value" | "authoritative" | "selection" | "inputs">> {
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
        selection: closed,
        authoritative: false,
        inputs: [],
      };
    }
    const values = await resolveSettingValues([
      NON_COMMERCIAL_SETTING,
      GREY_AREA_SETTING,
      "dataUse.localQueriesOnly",
      "dataUse.approvedSources",
      "dataUse.remoteBindings",
    ]);
    const integrations = getAllIntegrations();
    const bindings = configuredBindings(values["dataUse.remoteBindings"], integrations);
    activateCredentials(bindings, await credentialStates(bindings.values()));
    const inputs = policyInputs(values, bindings, integrations);
    if (previous?.authoritative && sameInputs(previous.inputs, inputs)) return previous;
    return {
      inputs,
      value: {
        allowNonCommercial: values[NON_COMMERCIAL_SETTING] as boolean,
        allowGreyArea: values[GREY_AREA_SETTING] as boolean,
      },
      selection: {
        localOnly: values["dataUse.localQueriesOnly"] !== false,
        approved: effectiveApprovals(values["dataUse.approvedSources"], undefined, bindings),
        bindings,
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
      inputs: [],
    };
  }
}

// A receipt covers all consumers sharing a grant. Changes to any consumer
// invalidate that grant, without invalidating unrelated provider accounts.
function reviewCatalog(needed?: Set<string>, bindings?: Bindings) {
  const facts = new Map<string, Map<string, unknown>>();
  for (const owner of getAllIntegrations()) {
    const add = (id: string, declaration: unknown) => {
      if (needed && !needed.has(id)) return;
      const entries = facts.get(id) ?? new Map<string, unknown>();
      const operation = operationReceipt(owner.id, id);
      entries.set(owner.id, [
        declaration,
        ...(operation ? [operation] : []),
        owner.config,
        owner.manifest.version,
        owner.enabled,
        id === "maptiler" ? process.env.MAPTILER_API_KEY : null,
        id === "tomtom" ? [process.env.TOMTOM_TRAFFIC_KEY, process.env.TOMTOM_TRAFFIC_URL] : null,
      ]);
      facts.set(id, entries);
    };
    const binding = bindings?.get(owner);
    if (binding && !binding.sourceId && (binding.spec.schemaVersion === 1 || binding.generation)) {
      for (const { purpose } of binding.spec.operations)
        add(bindingId(binding, purpose), [binding.identity, purpose]);
    }
    for (const ds of owner.manifest.dataSources ?? []) {
      if (!owner.isBuiltIn && owner.manifest.runtimeDataSources) {
        if (ds.domain === "cameras" && ds.mediaHosts?.length) {
          add(cameraApprovalId(ds.sourceId), [binding?.identity, ds]);
        }
      } else if (!localOrLink(owner, ds) && deliveringSource(ds.sourceId) === ds.sourceId) {
        const id = sourceApprovalId(binding, ds.sourceId);
        add(id, id === ds.sourceId ? ds : [binding?.identity, ds]);
      }
    }
    if (owner.id === "search-nlp") add("search-nlp-cloud", "queries");
  }
  return new Map(
    [...facts].map(([id, entries]) => [
      id,
      approvalCode(id, [
        Object.fromEntries(entries),
        id === "transitous" ? process.env.TRANSITOUS_CONTACT : null,
      ]),
    ]),
  );
}

function effectiveApprovals(raw: unknown, catalog?: Map<string, string>, bindings?: Bindings) {
  const codes = new Set(
    String(raw ?? "")
      .split(",")
      .map((id) => id.trim()),
  );
  if (!catalog) {
    const ids = new Set(
      [...codes]
        .filter((code) => /\.v1-[0-9a-f]{32}$/.test(code))
        .map((code) => code.slice(0, -36)),
    );
    if (!ids.size) return new Set<string>();
    catalog = reviewCatalog(ids, bindings);
  }
  return new Set([...catalog].filter(([, code]) => codes.has(code)).map(([id]) => id));
}

function staticSourceReview(binding: RemoteBinding) {
  const { integrationId, extensionId, version, operations } = binding.spec;
  const reads = operations.map(({ path, query }) => {
    const fields = Object.entries(query)
      .map(([key, type]) => `${key}=${type}`)
      .join("&");
    return fields ? `${path}?${fields}` : path;
  });
  return `${extensionId ?? integrationId} ${version}: ${binding.sourceId}, ${binding.base}, GET ${reads.join(", ")}`;
}

export function providerSettingsPreview(
  values: Record<string, unknown>,
  satelliteApproval?: `maptiler-satellite.v1-${string}`,
  states?: Awaited<ReturnType<typeof credentialStates>>,
) {
  const bindings = configuredBindings(values["dataUse.remoteBindings"], getAllIntegrations());
  if (states) activateCredentials(bindings, states);
  const catalog = reviewCatalog(undefined, bindings);
  if (satelliteApproval) catalog.set("maptiler-satellite", satelliteApproval);
  const approved = effectiveApprovals(values["dataUse.approvedSources"], catalog);
  const policy = {
    allowGreyArea: values[GREY_AREA_SETTING] === true,
    allowNonCommercial: values[NON_COMMERCIAL_SETTING] === true,
  };
  const selection = { approved, localOnly: false, bindings };
  const denied = computeGatedSources(policy, selection);
  const recipients = new Set<string>();
  const previewSnapshot = {
    revision: "preview",
    missingAccounts: missingAccounts(getAllIntegrations()),
    ready: true,
    denied,
    approved,
    blocked: new Set<string>(),
    localOnly: values["dataUse.localQueriesOnly"] === true,
    enabled: new Set(
      getAllIntegrations()
        .filter((owner) => owner.enabled)
        .map((owner) => owner.id),
    ),
  };
  const choices = new Map<
    string,
    {
      id: string;
      name: string;
      code: string;
      reason: string;
      mode: string;
      effective?: boolean;
      effectiveReason?: string;
    }
  >();
  for (const [owner, binding] of bindings) {
    if (binding.sourceId || (binding.spec.schemaVersion === 2 && !binding.generation)) continue;
    for (const purpose of new Set(binding.spec.operations.map((op) => op.purpose))) {
      const id = bindingId(binding, purpose);
      const effective = decideProvider(previewSnapshot, {
        integration: owner.id,
        source: id,
        purpose,
      });
      const awaiting =
        purpose === "query" &&
        (!owner.manifest.dataSources?.some((ds) => !denied.has(ds.sourceId)) ||
          !approved.has(bindingId(binding, "discover")) ||
          remoteCatalogueIdentity(owner) !== binding.identity);
      const paths = binding.spec.operations
        .filter((op) => op.purpose === purpose)
        .map((op) => op.path)
        .join(", ");
      choices.set(id, {
        id,
        code: catalog.get(id) ?? "",
        name: `${owner.id}: ${binding.base}, GET ${paths}`,
        reason: !owner.enabled ? "disabled" : approved.has(id) ? "permitted" : "approval",
        effective: effective.allowed && !awaiting,
        effectiveReason: effective.allowed && awaiting ? "catalogue" : publicReason(effective),
        mode: "",
      });
      if (owner.enabled && approved.has(id)) recipients.add(id);
    }
  }
  for (const owner of getAllIntegrations()) {
    const runtime = !owner.isBuiltIn && owner.manifest.runtimeDataSources;
    for (const ds of owner.manifest.dataSources ?? []) {
      if (runtime && !(ds.domain === "cameras" && ds.mediaHosts?.length)) continue;
      const binding = bindings.get(owner);
      const id = runtime ? cameraApprovalId(ds.sourceId) : sourceApprovalId(binding, ds.sourceId);
      const bound = binding?.sourceId === ds.sourceId;
      const code = catalog.get(id);
      // A supplier follows the service that delivers its data. There is nothing to approve.
      if (!code || localOrLink(owner, ds) || deliveringSource(ds.sourceId) !== ds.sourceId)
        continue;
      const result = sourceDecision(owner, ds, policy, selection, id);
      const operation = {
        integration: owner.id,
        source: ds.sourceId,
        approvalId: id,
        purpose: "query" as const,
        supported: runtime
          ? runtimeServiceAllowed(owner, selection)
          : owner.isBuiltIn === false
            ? bound
            : supportsOperation(owner.id, id),
      };
      const effective = decideProvider(previewSnapshot, operation);
      if (decideProvider({ ...previewSnapshot, localOnly: false }, operation).allowed)
        recipients.add(id);
      const reason = !owner.enabled
        ? "disabled"
        : result === "data"
          ? approved.has(id)
            ? "permitted"
            : "approval"
          : result;
      if (!choices.has(id) || (owner.enabled && !choices.get(id)?.effective))
        choices.set(id, {
          id,
          name: runtime
            ? `${ds.name} (GET ${ds.mediaHosts?.join(", ")})`
            : bound
              ? staticSourceReview(binding)
              : (ds.name ?? id),
          effective: effective.allowed,
          effectiveReason:
            effective.reason === "policy" || reason === "unqualified"
              ? reason
              : publicReason(effective),
          code,
          reason,
          mode: id.startsWith("overpass-ch-") ? String(owner.config?.overpassChMode ?? "off") : "",
        });
    }
    if (owner.id === "search-nlp") {
      const id = "search-nlp-cloud";
      if (owner.enabled && approved.has(id)) recipients.add(id);
      choices.set(id, {
        id,
        name: "Cloud NLP",
        effective: owner.enabled && approved.has(id) && !previewSnapshot.localOnly,
        code: catalog.get(id) ?? "",
        reason: !owner.enabled ? "disabled" : approved.has(id) ? "permitted" : "approval",
        mode: "",
      });
    }
  }
  if (values["basemap.onlineApproved"] === true && values["basemap.provider"] === "openfreemap")
    recipients.add("openfreemap");
  const sat = "maptiler-satellite";
  const code = catalog.get(sat);
  if (code) {
    const selected =
      values["basemap.imagery"] === "maptiler" &&
      values["maptiler.satelliteProxyApproved"] === true;
    if (selected && approved.has(sat)) recipients.add(sat);
    choices.set(sat, {
      id: sat,
      name: "MapTiler Satellite",
      effective: selected && approved.has(sat) && !previewSnapshot.localOnly,
      code,
      reason: !selected ? "agreement" : approved.has(sat) ? "permitted" : "approval",
      mode: "",
    });
  }
  return {
    approved: [...approved].sort(),
    choices: [...choices.values()].sort((a, b) => a.id.localeCompare(b.id)),
    sources: [...catalog.keys()].sort(),
    recipients: [...recipients].sort(),
  };
}

function computeGatedSources(policy: DataUsePolicy, selection: Selection) {
  const gated = new Set<string>();
  for (const owner of getAllIntegrations()) {
    for (const ds of owner.manifest.dataSources ?? []) {
      // Runtime publishers are data suppliers. Only the bound service receives the request.
      const id = sourceApprovalId(selection.bindings?.get(owner), ds.sourceId);
      const decision = sourceDecision(owner, ds, policy, selection, id);
      if (
        !owner.isBuiltIn &&
        owner.manifest.runtimeDataSources &&
        (decision === "localOnly" || decision === "approval")
      )
        continue;
      if (deniedByPolicy(decision)) gated.add(ds.sourceId);
    }
  }
  return gated;
}

function runtimeServiceAllowed(owner: PolicyOwner, selection: Selection) {
  const binding = selection.bindings?.get(owner);
  return (
    !!selection.bindings &&
    (binding
      ? !selection.localOnly &&
        remoteCatalogueIdentity(owner) === binding.identity &&
        selection.approved.has(bindingId(binding, "query")) &&
        selection.approved.has(bindingId(binding, "discover"))
      : !remoteCatalogueIdentity(owner) &&
        Object.values(owner.resolvedServices ?? {}).some((service) => service.enabled))
  );
}

// Attribution follows the data. A locally stored copy can remain displayable
// while an outbound query or a new acquisition requires explicit approval.
function requestRestrictions(
  gatedSources: Set<string>,
  selection: Selection,
  absent = missingAccounts(getAllIntegrations()),
) {
  // One owner without credentials cannot disable another's working account.
  const available = new Set<string>();
  const unavailable = new Set<string>();
  const providerExclusions = new Set(gatedSources);
  const publishers = new Set<string>();
  const gatedIntegrations = new Set<string>();
  for (const owner of getAllIntegrations()) {
    const sources = owner.manifest.dataSources ?? [];
    let usable = false;
    const runtime = !owner.isBuiltIn && owner.manifest.runtimeDataSources;
    const binding = selection.bindings?.get(owner);
    // A missing binding can mean settings failed or a remote grant was removed.
    // A coexisting local service cannot take over a remote catalogue.
    const serviceAllowed = runtime && runtimeServiceAllowed(owner, selection);
    for (const ds of sources) {
      if (gatedSources.has(ds.sourceId)) continue;
      if (runtime) {
        // A managed or approved service may return this publisher's data.
        // A camera grant is scoped to the image proxy, never to general requests.
        publishers.add(ds.sourceId);
        if (serviceAllowed) {
          usable = true;
        } else {
          providerExclusions.add(ds.sourceId);
        }
      } else if (localOrLink(owner, ds)) {
        // An attribution for a basemap underneath the nautical overlay
        // does not supply an independently usable nautical operation.
        if (owner.id !== "overlay-nautical") usable = true;
      } else if (
        selection.localOnly ||
        !selection.approved.has(sourceApprovalId(binding, ds.sourceId))
      ) {
        providerExclusions.add(ds.sourceId);
      } else if (
        absent.get(owner.id)?.has(deliveringSource(ds.sourceId)) ||
        (owner.isBuiltIn === false && binding?.sourceId !== ds.sourceId) ||
        (owner.isBuiltIn && !supportsOperation(owner.id, ds.sourceId))
      ) {
        unavailable.add(ds.sourceId);
      } else {
        usable = true;
        if (owner.enabled) available.add(ds.sourceId);
      }
    }
    if (sources.length && !usable && !(runtime && binding)) gatedIntegrations.add(owner.id);
  }
  for (const id of unavailable) if (!available.has(id)) providerExclusions.add(id);
  const gatedRequests = new Set([...providerExclusions, ...publishers]);
  return { gatedRequests, providerExclusions, gatedIntegrations };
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
      const { value, authoritative, selection, inputs } = loaded;
      const gatedSources = computeGatedSources(value, selection);
      const absent = missingAccounts(getAllIntegrations());
      const { gatedRequests, providerExclusions, gatedIntegrations } = requestRestrictions(
        gatedSources,
        selection,
        absent,
      );
      const enabled = new Set(
        getAllIntegrations()
          .filter((i) => i.enabled)
          .map((i) => i.id),
      );
      const revision = `${createHmac("sha256", cacheSecret)
        .update(
          JSON.stringify([
            value,
            selection.localOnly,
            [...selection.approved].sort(),
            [...(selection.bindings?.values() ?? [])].map((binding) => binding.identity).sort(),
            [...gatedSources].sort(),
            [...providerExclusions].sort(),
            [...gatedRequests].sort(),
            [...enabled].sort(),
            providerServices(),
            getAllIntegrations()
              .filter((i) => i.enabled)
              .map((i) => [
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
      if (access.revision !== revision) retireRemoteSessions(access.bindings);
      access = {
        ready: authoritative,
        missingAccounts: absent,
        bindings: selection.bindings,
        unusableCatalogues: new Set(
          [...(selection.bindings?.keys() ?? [])].filter(
            (owner) => !owner.manifest.dataSources?.some((ds) => !gatedSources.has(ds.sourceId)),
          ),
        ),
        revision,
        localOnly: selection.localOnly,
        approved: selection.approved,
        denied: gatedSources,
        blocked: gatedIntegrations,
        enabled,
      };
      cache = {
        inputs,
        value,
        selection,
        authoritative,
        at: Date.now(),
        gatedSources,
        gatedRequests,
        providerExclusions,
        gatedIntegrations,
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
 * background refresh on the same TTL; the interval is `unref`'d so it never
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
  retireRemoteSessions(access.bindings);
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
    inputs: [],
    selection,
    value,
    authoritative: false,
    at: 0,
    gatedSources,
    ...requestRestrictions(gatedSources, selection),
  };
}

export async function getDataUsePolicy(): Promise<DataUsePolicy> {
  return (await ensureFresh()).value;
}

export async function getGatedSourceIds(): Promise<Set<string>> {
  return (await ensureFresh()).gatedSources;
}

export async function getGatedRequestIds(): Promise<Set<string>> {
  return (await ensureFresh()).gatedRequests;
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
    cache?.gatedSources ??
    computeGatedSources({ allowGreyArea: false, allowNonCommercial: false }, closed)
  );
}

/** Synchronous companion to {@link getGatedIntegrationIds}. */
export function getGatedIntegrationIdsSync(): Set<string> {
  return (
    cache?.gatedIntegrations ??
    requestRestrictions(getGatedSourceIdsSync(), closed).gatedIntegrations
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
  const disallowedSourceIds = [...current.gatedRequests].sort();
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
