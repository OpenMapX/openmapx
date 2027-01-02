import { AsyncLocalStorage } from "node:async_hooks";
import { providerHostname } from "@openmapx/core/utils/platform-endpoints";

/**
 * What the administrator's settings allow right now. Switching an integration
 * on is the consent for its requests, so nothing here names a provider.
 */
export interface ProviderSnapshot {
  revision: string;
  /** False until the settings have been read, and again while they cannot be. */
  ready: boolean;
  /** **Local queries only** is on. */
  localOnly: boolean;
  /** Sources the licence settings leave out. */
  denied: ReadonlySet<string>;
  /** Integrations none of whose sources can answer. */
  blocked: ReadonlySet<string>;
  enabled: ReadonlySet<string>;
}

// Installed by the application before discovery. Keep the transport independent
// of the registry which constructs it. Standalone clients own their own policy.
let current: (() => ProviderSnapshot) | undefined;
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
export function installProviderAccess(
  read: () => ProviderSnapshot,
  validate?: () => Promise<void>,
) {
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
/** Whether this instance may contact others at all. */
export function onlineAllowed() {
  if (!current) return true;
  const s = current();
  return s.ready && !s.localOnly && !policyChanged();
}
/** Whether a source outside this instance may be asked. */
export function sourceAllowed(source: string) {
  return onlineAllowed() && !current?.().denied.has(source);
}
export function deniedSources(): ReadonlySet<string> {
  return current?.().denied ?? new Set();
}
/** A failed policy read must not look like a verified empty recipient list. */
export function providerPolicyReady() {
  return !current || (current().ready && !policyChanged());
}
export function providerPolicyInstalled() {
  return !!current;
}

type Source = { sourceId: string; url?: string; apiHosts?: readonly string[] };

function servesHost(source: Source, host: string): boolean {
  const declared = [providerHostname(source.url ? URL.parse(source.url) : null)];
  return [...declared, ...(source.apiHosts ?? [])].some((entry) => {
    const domain = entry.replace(/^www\./, "");
    return !!domain && (host === domain || host.endsWith(`.${domain}`));
  });
}

/**
 * Whether an enabled integration may send a request. `managed` destinations
 * belong to this instance: its services, and the engines and storage its
 * administrator entered. Everything else waits for the settings, stops with
 * **Local queries only** and leaves out the hosts of a source whose licence
 * the administrator excluded.
 *
 * This keeps the administrator's choices effective. It is no boundary against
 * the integration's own code, and private addresses are refused separately, by
 * the transport.
 */
export function allowProviderRequest(
  id: string,
  url: URL,
  sources: readonly Source[],
  managed: boolean,
) {
  if (!current) return true;
  const s = current();
  if (policyChanged()) return false;
  if (managed) return true;
  if (!s.ready || s.localOnly || s.blocked.has(id)) return false;
  const host = providerHostname(url);
  const serving = sources.filter((source) => servesHost(source, host));
  return serving.length === 0 || serving.some((source) => !s.denied.has(source.sourceId));
}
