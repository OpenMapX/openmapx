import { createHash } from "node:crypto";
import { serviceNetworkAlias } from "./core-service-ids";
import { getProvidedCapabilityNames, type LoadedService } from "./types";

/** Which built-in service consumes which capability another service provides. */
export const PLATFORM_CAPABILITY_CONSUMERS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({ "data-manager": Object.freeze(["road-conditions-feed"]) });
/** The environment variable a consumer reads its endpoints from. */
export const CAPABILITY_ENDPOINTS_ENV = "OPENMAPX_CAPABILITY_ENDPOINTS";
/** The prefix of a consumer's secret that holds a provider's token. */
export const CAPABILITY_SECRET_PREFIX = "capability-";

/**
 * The consumer's secret key for the token one extension's provider of a
 * capability expects. It is derived, so neither name can reach the key's
 * spelling, and short enough for a Docker secret name.
 */
export function capabilitySecretKey(capability: string, extensionId: string): string {
  const digest = createHash("sha256").update(`${capability}\0${extensionId}`).digest("hex");
  return `${CAPABILITY_SECRET_PREFIX}${digest.slice(0, 32)}`;
}

export interface CapabilityEndpoint {
  capability: string;
  serviceId: string;
  url: string;
  /** The consumer's secret holding the provider's token, when the consumer holds it. */
  tokenKey?: string;
}

/**
 * Where a consumer reaches each provider of the capabilities it consumes: an
 * enabled service that provides it and exposes a port on the stack's
 * networks, built in or approved as reachable by the platform. The URL is the
 * platform's own, from the service id and its first exposed port, never one
 * the provider names. Sorted by capability, then service id. A service's
 * capabilities are read as the install review reads them, so the review names
 * exactly the providers a consumer is given.
 */
export function capabilityEndpoints(
  consumerId: string,
  services: readonly LoadedService[],
  serviceSecretKeys: ReadonlyMap<string, readonly string[]>,
): CapabilityEndpoint[] {
  const consumed = PLATFORM_CAPABILITY_CONSUMERS[consumerId] ?? [];
  const consumerKeys = new Set(serviceSecretKeys.get(consumerId) ?? []);
  const endpoints: CapabilityEndpoint[] = [];
  for (const capability of consumed) {
    for (const service of services) {
      const { manifest } = service;
      const port = manifest.container.expose?.[0];
      if (
        !service.enabled ||
        !getProvidedCapabilityNames(manifest.provides).includes(capability) ||
        port === undefined ||
        manifest.container.networkMode === "host" ||
        !(service.isBuiltIn || service.extension?.approvedGrants.includes("reachable-by-platform"))
      )
        continue;
      const tokenKey = service.extension
        ? capabilitySecretKey(capability, service.extension.id)
        : undefined;
      endpoints.push({
        capability,
        serviceId: manifest.id,
        url: `http://${serviceNetworkAlias(manifest.id)}:${port}`,
        ...(tokenKey && consumerKeys.has(tokenKey) ? { tokenKey } : {}),
      });
    }
  }
  const order = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);
  return endpoints.sort(
    (left, right) =>
      order(left.capability, right.capability) || order(left.serviceId, right.serviceId),
  );
}
