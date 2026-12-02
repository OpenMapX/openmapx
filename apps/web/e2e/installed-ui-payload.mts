import type {
  CapabilitiesResponse,
  IntegrationMetadata,
  IntegrationsResponse,
} from "@openmapx/core/api-contracts";

/**
 * The fixture server's `/api/integrations` answer with one installed
 * integration whose browser bundle is the hand-written one under
 * `fixtures/installed-ui/`. With `broken`, a second installed integration
 * joins whose map layer throws while rendering (`fixtures/installed-ui-broken/`).
 */
export function installedUiPayload(options?: { broken?: boolean }): IntegrationsResponse {
  const integrations: IntegrationMetadata[] = [
    {
      id: "proof",
      name: "Proof",
      enabled: true,
      isBuiltIn: false,
      domains: ["map-overlay"],
      frontend: {
        mapLayer: true,
        legend: true,
        mapControl: true,
        panel: {},
        overlay: {},
        layerSelector: { group: "map-details", labelKey: "title" },
      },
      files: { digest: "a".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: ["en"] },
    },
  ];
  if (options?.broken) {
    integrations.push({
      id: "proof-broken",
      name: "Proof broken",
      enabled: true,
      isBuiltIn: false,
      domains: ["map-overlay"],
      frontend: { mapLayer: true },
      files: { digest: "b".repeat(64), webEntry: "dist/web/index.mjs", messageLocales: [] },
    });
  }
  return {
    integrations,
    frameworkStrings: {},
    disclosures: [],
    safeMode: false,
    revision: "0".repeat(64),
  };
}

/**
 * The matching `/api/capabilities` answer. The API lists every integration
 * there, and the layer selector shows an entry only for an available one.
 */
export function installedUiCapabilities(options?: { broken?: boolean }): CapabilitiesResponse {
  const services: CapabilitiesResponse["services"] = {};
  for (const integration of installedUiPayload(options).integrations) {
    services[integration.id] = {
      enabled: true,
      healthy: true,
      available: true,
      domains: integration.domains,
    };
  }
  return { services, features: { osmContributions: false } };
}
