import {
  type CapabilitiesResponse,
  capabilitiesResponseSchema,
} from "@openmapx/core/api-contracts";
import {
  asksProvider,
  type LoadedIntegration,
  photonSearchInfo,
  type RoutingProvider,
  sourceConfigured,
  toIntegrationMeta,
} from "@openmapx/integration-framework";
import type { FastifyPluginAsync } from "fastify";
import { configuredSignInProviders } from "../account/sign-in-providers.js";
import { getAllIntegrations, getProviderOrder } from "../integration-host.js";
import { hasUnprobedChecks, isIntegrationHealthy } from "../services/integration-health.js";
import {
  integrationBlocked,
  onlineAllowed,
  providerPolicyInstalled,
} from "../services/provider-access";
import { osmContributionsPubliclyEnabled } from "../utils/osm-config.js";
import { declareRouteAuth } from "../utils/route-auth.js";
import { valhallaEndpoint } from "../utils/valhalla-endpoint.js";
import { runtimeMetadataJsonSchema } from "./runtime-metadata-schemas";

/** The kinds of answers a client asks for and has to explain when nothing supplies them. */
const OFFERED_KINDS = ["geocoding", "poi-search", "routing", "transit"];

/**
 * What a client needs to decide, without knowing engine ids, which routing
 * integration can serve a request and whose traffic proofs it may verify.
 */
function routingCapability(
  providers: readonly unknown[] | undefined,
  included: boolean,
): Partial<CapabilitiesResponse["services"][string]> {
  const engines = (providers ?? []) as RoutingProvider[];
  if (engines.length === 0) return {};
  return {
    modes: [...new Set(engines.flatMap((engine) => engine.supportedModes ?? []))],
    trafficProof: engines.some((engine) => engine.supportsTrafficProof === true),
    timeAware: engines.some((engine) => engine.supportsTimeAware === true),
    exclusions: engines.some((engine) => engine.supportsExclusions === true),
    optimizationModes: [
      ...new Set(
        engines.flatMap((engine) =>
          included && engine.optimizeRoute ? engine.supportedModes : [],
        ),
      ),
    ],
  };
}

/**
 * Whether one of the integration's hosted sources has the account it needs.
 * The host never probes such a provider, so a failed check of a local engine
 * says nothing about it.
 */
function usesAccount(integration: LoadedIntegration): boolean {
  return (
    onlineAllowed() &&
    (integration.manifest.dataSources ?? []).some(
      (source) =>
        !!source.requiredConfigKeys &&
        asksProvider(source) &&
        sourceConfigured(source, integration.config ?? {}),
    )
  );
}

export const capabilitiesRoute: FastifyPluginAsync = async (fastify) => {
  declareRouteAuth(fastify, "public");
  fastify.addSchema(runtimeMetadataJsonSchema(capabilitiesResponseSchema, "CapabilitiesResponse"));

  fastify.get(
    "/capabilities",
    {
      schema: {
        operationId: "getApiCapabilities",
        tags: ["runtime-metadata"],
        response: { 200: { $ref: "CapabilitiesResponse#" } },
      },
    },
    async (_req, reply) => {
      const services: CapabilitiesResponse["services"] = {};

      let search: CapabilitiesResponse["features"]["search"];
      const integrations = getAllIntegrations();
      // The routing orchestrator excludes unlisted engines for an explicit order.
      const routing = integrations.find((integration) => integration.id === "routing");
      const order = Array.isArray(routing?.config?.providerOrder)
        ? getProviderOrder("routing")
        : undefined;
      for (const integration of integrations) {
        const meta = toIntegrationMeta(integration);
        if (
          integration.id === "geocoding-photon" &&
          integration.isBuiltIn &&
          meta.enabled &&
          !integrationBlocked(integration.id) &&
          getProviderOrder("geocoding")[0] === integration.id
        ) {
          const info = photonSearchInfo(integration.config);
          if (info)
            search = {
              tachyon: info.tachyon,
              ...(info.countries && { countries: info.countries, towns: info.towns }),
              ...(info.online && onlineAllowed() && { online: info.online }),
            };
        }
        const healthy = isIntegrationHealthy(integration.id, !!integration.manifest.healthCheck);
        const provides = OFFERED_KINDS.filter((kind) => integration.providers.has(kind));
        services[integration.id] = {
          enabled: meta.enabled,
          healthy,
          available:
            meta.enabled &&
            (!providerPolicyInstalled() || !integrationBlocked(integration.id)) &&
            (healthy || hasUnprobedChecks(integration) || usesAccount(integration)),
          domains: meta.domains,
          ...(provides.length > 0 && { provides }),
          ...routingCapability(
            integration.providers.get("routing"),
            !order || order.includes(integration.id),
          ),
        };
      }

      reply.header("Cache-Control", "private, no-store");
      const parsed = capabilitiesResponseSchema.safeParse({
        services,
        features: {
          // Only the master flag and OAuth configuration, never account state.
          ...(search && { search }),
          osmContributions: osmContributionsPubliclyEnabled(),
          elevationSampling: valhallaEndpoint("/height") !== null,
          signInProviders: configuredSignInProviders(),
        },
      });
      if (!parsed.success) throw new Error("Invalid capability metadata");
      return reply.send(parsed.data);
    },
  );
};
