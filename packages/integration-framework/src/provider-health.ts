import type { HealthCheckResult, HostIntegrationContext } from "./context";
import type { ProviderDomain } from "./contracts/provider-shapes";
import { collectOrderedProviders } from "./provider-order";

/**
 * The health of a layer that only shows what the providers of these domains
 * supply. Without any the operator has not set the layer up, which is a
 * configuration state rather than an outage; the app then does not offer it.
 */
export function providerHealth(
  ctx: Pick<HostIntegrationContext, "getProviderOrder" | "getIntegrationsByDomain">,
  ...domains: ProviderDomain[]
): HealthCheckResult {
  return domains.some((domain) => collectOrderedProviders(ctx, domain).length > 0)
    ? { status: "up" }
    : { status: "unconfigured", error: `No provider of ${domains.join(", ")} is installed` };
}
