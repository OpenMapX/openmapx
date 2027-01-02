import { AsyncLocalStorage } from "node:async_hooks";
import { isDemoEngineUrl, providerHostname } from "@openmapx/core/utils/platform-endpoints";
import type { RequestFacts } from "../utils/integration-http-transport";
import {
  type ProviderSnapshot as Access,
  decideProvider,
  feedDefinition,
  matchFeed,
  reservedProviderDestination,
  reviewedQuery,
  reviewedRead,
  supportsOperation,
  transitPaths,
} from "./provider-operations";
import { localOrLink, paidOperation } from "./provider-policy";
import {
  bindingId,
  type RemoteBinding,
  type RemotePurpose,
  remoteOperation,
} from "./remote-service-binding";

// Installed by the application before discovery. Keep the transport independent
// of the registry which constructs it. Standalone clients own their own policy.
let current: (() => Access) | undefined;
const requestScope = new AsyncLocalStorage<string>();
// Managed service selection can change without restarting the API.
let serviceIdentity = "";
export function setProviderServices(ids: Iterable<string>) {
  serviceIdentity = [...ids].sort().join(",");
}
export function providerServices() {
  return serviceIdentity;
}
let refresh: (() => Promise<void>) | undefined;
export async function revalidateProviderAccess() {
  await refresh?.();
}
export function installProviderAccess(read: () => Access, validate?: () => Promise<void>) {
  refresh = validate;
  current = read;
  return () => {
    if (current === read) {
      current = undefined;
      refresh = undefined;
    }
  };
}
export function providerNamespace() {
  return requestScope.getStore() ?? current?.().revision ?? "";
}
export function enterProviderRequest(next: () => void) {
  requestScope.run(providerNamespace(), next);
}
export function inProviderRequest() {
  return requestScope.getStore() !== undefined;
}
export function policyChanged() {
  return !!current && current().revision !== providerNamespace();
}
export function integrationBlocked(id: string) {
  return current?.().blocked.has(id) ?? false;
}
export function providerActive(id: string) {
  if (!current) return true;
  const s = current();
  return s.ready && !s.localOnly && !policyChanged() && !s.blocked.has(id) && s.enabled.has(id);
}
export function hostedSourceAllowed(source: string, explicit = false) {
  if (!current) return true;
  const s = current();
  return (
    s.ready &&
    !s.localOnly &&
    !policyChanged() &&
    !s.denied.has(source) &&
    (!explicit || s.approved.has(source))
  );
}
/** A failed policy read must not look like a verified empty recipient list. */
export function providerPolicyReady() {
  return !current || (current().ready && !policyChanged());
}
export function providerPolicyInstalled() {
  return !!current;
}

type Source = { sourceId: string; url?: string; endUserExposure?: string };
const synced = new WeakMap<object, string>();
const completed = new WeakMap<object, string>();
export function remoteCatalogueIdentity(owner: object) {
  return synced.get(owner);
}
export function admitRemote(owner: object, url: URL, request: RequestFacts) {
  const snapshot = current?.();
  const binding = snapshot?.bindings?.get(owner);
  if (!binding || !snapshot) return undefined;
  const purpose = remoteOperation(binding, url, request);
  return !!purpose && remotePurposeAllowed(owner, snapshot, binding, purpose);
}

export function currentRemoteBinding(owner: object) {
  return current?.().bindings?.get(owner);
}

export function hasRemoteBinding(owner: object) {
  return current?.().bindings?.has(owner) ?? false;
}

/** Reuse dispatch's current grant and catalogue checks without exposing the configured URL. */
export function remoteQueryRecipient(owner: object) {
  const snapshot = current?.();
  const binding = snapshot?.bindings?.get(owner);
  if (
    !snapshot ||
    !binding?.spec.operations.some((op) => op.purpose === "query") ||
    !remotePurposeAllowed(owner, snapshot, binding, "query")
  )
    return undefined;
  return { sourceId: binding.sourceId };
}

function remotePurposeAllowed(
  owner: object,
  snapshot: Access,
  binding: RemoteBinding,
  purpose: RemotePurpose,
) {
  if (policyChanged() || (binding.spec.schemaVersion === 2 && !binding.generation)) return false;
  const integration = binding.spec.integrationId;
  if (binding.sourceId)
    return decideProvider(snapshot, {
      integration,
      source: binding.sourceId,
      approvalId: bindingId(binding, purpose),
      purpose,
    }).allowed;
  const allowed = (scope: typeof purpose) =>
    decideProvider(snapshot, { source: bindingId(binding, scope), integration, purpose: scope })
      .allowed;
  if (!allowed(purpose)) return false;
  if (purpose === "query" && snapshot.unusableCatalogues?.has(owner)) return false;
  if (
    purpose === "query" &&
    (!allowed("discover") || remoteCatalogueIdentity(owner) !== binding.identity)
  )
    return false;
  return true;
}
export function completeDiscovery(owner: object, url: URL) {
  const binding = current?.().bindings?.get(owner);
  if (
    binding &&
    remoteOperation(binding, url, { method: "GET" }) === "discover" &&
    admitRemote(owner, url, { method: "GET" })
  ) {
    completed.set(owner, binding.identity + providerNamespace());
  }
}
export function acceptRemoteCatalogue(owner: object) {
  const snapshot = current?.();
  const binding = snapshot?.bindings?.get(owner);
  if (!binding || !snapshot) return !completed.has(owner);
  const accepted =
    completed.get(owner) === binding.identity + snapshot.revision &&
    !policyChanged() &&
    decideProvider(snapshot, {
      source: bindingId(binding, "discover"),
      integration: binding.spec.integrationId,
      purpose: "discover",
    }).allowed;
  completed.delete(owner);
  if (accepted) synced.set(owner, binding.identity);
  return accepted;
}

export function allowProviderRequest(
  id: string,
  url: URL,
  sources: readonly Source[],
  managed: boolean,
  request: RequestFacts = { method: "GET" },
) {
  if (!current) return true;
  const s = current();
  if (policyChanged()) return false;
  const decide = (source: string, purpose: "query" | "acquire" | "health" = "query") =>
    decideProvider(s, { integration: id, source, purpose, revision: providerNamespace() }).allowed;
  const host = providerHostname(url);
  const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (isDemoEngineUrl(url.href) || matches("tile.openstreetmap.org") || matches("stadiamaps.com"))
    return false;
  if (url.username || url.password || url.hash) return false;
  const read = request.method === "GET" && !request.hasBody;
  // A venue's website can be any public host, so the shared reader that bounds
  // such a request names it. Our providers keep their own rules and approvals.
  if (request.purpose === "venue-website")
    return (
      read &&
      url.protocol === "https:" &&
      !url.port &&
      url.hostname === host &&
      !reservedProviderDestination(url) &&
      supportsOperation(id, "venue-website") &&
      sources.some((ds) => ds.sourceId === "venue-website") &&
      decide("venue-website")
    );
  if (matches("transitous.org")) {
    // MOTIS looks an exact trip up by its legs, which it takes as a POST body.
    const exactTrip = request.method === "POST" && url.pathname === "/api/v6/refresh-itinerary";
    return (
      sources.some((ds) => ds.sourceId === "transitous") &&
      (read || exactTrip) &&
      decide("transitous") &&
      url.origin === "https://api.transitous.org" &&
      transitPaths[id]?.includes(url.pathname) === true
    );
  }
  if (matches("overpass.ch")) {
    const operation = paidOperation(id);
    return (
      !!operation &&
      operation.paths.some((path) => path === url.pathname) &&
      sources.some((ds) => ds.sourceId === operation.source) &&
      url.origin === "https://api.overpass.ch" &&
      (id === "geocoding-photon" ? read : request.method === "POST") &&
      decide(operation.source)
    );
  }
  if (matches("maptiler.com"))
    return (
      id === "geocoding-maptiler" &&
      url.origin === "https://api.maptiler.com" &&
      /^\/geocoding\/[^/]+\.json$/.test(url.pathname) &&
      sources.some((ds) => ds.sourceId === "maptiler") &&
      read &&
      decide("maptiler")
    );
  // The signed-in review attachment flow uses a separate multipart endpoint.
  // Neither approval for the signer nor a managed binding grants upload access.
  if (host === "upload.mangrove.reviews")
    return (
      id === "reviews-mangrove" &&
      url.href === "https://upload.mangrove.reviews/" &&
      providerActive(id) &&
      sources.some((ds) => ds.sourceId === "mangrove") &&
      request.method === "PUT" &&
      decide("mangrove")
    );
  if (managed) return true;
  if (!s.enabled.has(id)) return false;
  if (id === "reviews-mangrove" && url.origin === "https://signer.mangrove.reviews")
    return (
      request.method === "POST" &&
      ["/account", "/reviews/sign", "/auth/revoke"].includes(url.pathname) &&
      !url.search &&
      sources.some((ds) => ds.sourceId === "mangrove-signer") &&
      decide("mangrove-signer")
    );
  if (!s.ready || s.localOnly || s.blocked.has(id)) return false;
  if (url.protocol !== "https:" || url.port || url.hostname !== host) return false;
  // Link destinations, local data credits and unknown origins do not authorize
  // a server lookup. Shared API hosts need an explicit product mapping.
  const known = sources.filter((ds) => {
    if (localOrLink({ id }, ds)) return false;
    if (feedDefinition(ds.sourceId)) return !!matchFeed(id, ds.sourceId, url, request);
    if (ds.sourceId === "mangrove")
      return (
        id === "reviews-mangrove" &&
        host === "api.mangrove.reviews" &&
        ((read && url.pathname === "/reviews") ||
          (request.method === "PUT" && /^\/submit\/[^/]+$/.test(url.pathname)))
      );
    if (ds.sourceId === "liteapi")
      return (
        id === "hotels" &&
        host === "api.liteapi.travel" &&
        ((read && url.pathname === "/v3.0/data/hotels") ||
          (request.method === "POST" && url.pathname === "/v3.0/hotels/rates"))
      );
    if (read) return reviewedRead(id, ds.sourceId, url);
    return request.method === "POST" && reviewedQuery(id, ds.sourceId, url);
  });
  return (
    known.length > 0 &&
    known.every((ds) => decide(ds.sourceId, matchFeed(id, ds.sourceId, url, request) ?? "query"))
  );
}
