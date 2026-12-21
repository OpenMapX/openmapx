import { AsyncLocalStorage } from "node:async_hooks";
import { isDemoEngineUrl } from "@openmapx/core/utils/platform-endpoints";

interface Access {
  revision: string;
  ready: boolean;
  localOnly: boolean;
  denied: ReadonlySet<string>;
  approved: ReadonlySet<string>;
  blocked: ReadonlySet<string>;
  enabled: ReadonlySet<string>;
}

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
export function installProviderAccess(read: () => Access) {
  current = read;
  return () => {
    if (current === read) current = undefined;
  };
}
export function providerNamespace() {
  return requestScope.getStore() ?? current?.().revision ?? "";
}
export function enterProviderRequest(next: () => void) {
  requestScope.run(providerNamespace(), next);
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
export function providerPolicyInstalled() {
  return !!current;
}

type Source = { sourceId: string; url?: string };
export function allowProviderRequest(
  id: string,
  url: URL,
  sources: readonly Source[],
  managed: boolean,
) {
  if (!current) return true;
  const s = current();
  if (policyChanged()) return false;
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const matches = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (isDemoEngineUrl(url.href) || matches("tile.openstreetmap.org") || matches("stadiamaps.com"))
    return false;
  if (matches("transitous.org"))
    return (
      sources.some((ds) => ds.sourceId === "transitous") &&
      hostedSourceAllowed("transitous", true) &&
      url.origin === "https://api.transitous.org"
    );
  if (matches("overpass.ch")) {
    const operation = {
      "geocoding-photon": {
        source: "overpass-ch-geocoding",
        paths: ["/v1/geocode/api", "/v1/geocode/reverse"],
      },
      "routing-valhalla": { source: "overpass-ch-routing", paths: ["/v1/routing/route"] },
      "poi-overpass": { source: "overpass-ch-poi", paths: ["/v1/interpreter"] },
    }[id];
    return (
      !!operation &&
      operation.paths.includes(url.pathname) &&
      sources.some((ds) => ds.sourceId === operation.source) &&
      url.origin === "https://api.overpass.ch" &&
      hostedSourceAllowed(operation.source)
    );
  }
  if (matches("maptiler.com"))
    return (
      id === "geocoding-maptiler" &&
      url.origin === "https://api.maptiler.com" &&
      url.pathname.startsWith("/geocoding/") &&
      sources.some((ds) => ds.sourceId === "maptiler") &&
      hostedSourceAllowed("maptiler")
    );
  if (managed) return true;
  if (!s.ready || s.localOnly || s.blocked.has(id)) return false;
  if (matches("rainviewer.com")) return hostedSourceAllowed("rainviewer", true);
  if (matches("open-meteo.com"))
    return hostedSourceAllowed(
      host.startsWith("marine-api.")
        ? "open-meteo-marine"
        : host.startsWith("air-quality-api.")
          ? "open-meteo-air-quality"
          : "open-meteo",
      true,
    );
  if (matches("opensnowmap.org") || matches("waymarkedtrails.org") || matches("thunderforest.com"))
    return false;
  // A mixed adapter may still use independent permitted contributors. Do
  // not treat an unrecognized origin as proof of that independence.
  if (!sources.some((ds) => s.denied.has(ds.sourceId))) return true;
  const known = sources.filter((ds) => {
    const hostname = ds.url && URL.parse(ds.url)?.hostname;
    return hostname && matches(hostname.replace(/^www\./, ""));
  });
  return known.length > 0 && known.every((ds) => !s.denied.has(ds.sourceId));
}
