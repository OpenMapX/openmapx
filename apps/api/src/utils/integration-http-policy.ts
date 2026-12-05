import { services as coreServices } from "@openmapx/core/server";
import type { IntegrationHttpPolicy } from "./integration-http-transport";

interface HttpIntegration {
  id: string;
  isBuiltIn: boolean;
  config: Record<string, unknown>;
}

const coreServiceIds: ReadonlySet<string> = new Set(Object.values(coreServices.CORE_SERVICE_ID));

interface HttpServiceOwnership {
  extensionId?: string | null;
  serviceExtensionId?: (serviceId: string) => string | undefined;
}

/** Only these built-ins accept operator-selected HTTP backends outside resolved services. */
const CONFIGURED_ENDPOINTS: Readonly<Record<string, readonly string[]>> = {
  "routing-valhalla": ["endpoint"],
  "routing-brouter": ["endpoint"],
  "transit-otp": ["endpoint"],
  "transit-motis": ["endpoint", "transitousUrl"],
  "geocoding-entur": ["endpoint"],
  "transit-entur": [
    "journeyPlannerEndpoint",
    "vehiclesEndpoint",
    "geocoderEndpoint",
    "nsrEndpoint",
  ],
  "live-transit-entur": ["journeyPlannerEndpoint", "vehiclesEndpoint"],
  "transit-opentransportdata-ch": [
    "ojpEndpoint",
    "ojpFareEndpoint",
    "fallbackEndpoint",
    "gtfsSaEndpoint",
    "gtfsRtEndpoint",
    "siriSxEndpoint",
    "siriSxUnplannedEndpoint",
    "formationEndpoint",
  ],
  "overlay-nautical": [
    "seamarkTileBase",
    "depthWmsUrl",
    "gebcoWmsUrl",
    "noaaWmsUrl",
    "kartverketWmsUrl",
    "harbourApiUrl",
  ],
};

const OPERATOR_ENDPOINTS: Readonly<Record<string, readonly (readonly [string, string?])[]>> = {
  "routing-valhalla": [["VALHALLA_URL"]],
  "transit-motis": [["MOTIS_URL"], ["TRANSITOUS_URL"]],
  "bike-sharing": [["MOTIS_URL"], ["TRANSITOUS_URL"]],
  "car-sharing": [["MOTIS_URL"], ["TRANSITOUS_URL"]],
  "scooter-sharing": [["MOTIS_URL"], ["TRANSITOUS_URL"]],
  routing: [["DATA_MANAGER_URL", "http://localhost:4000"]],
  openconditions: [["OPENCONDITIONS_URL"]],
  "crowd-reports": [["OPENCONDITIONS_CONTRIBUTIONS_URL", "http://localhost:4200"]],
};

/** A generation's exact hosts, never wildcard patterns or an extension-supplied request bypass. */
export function integrationHttpPolicy(
  integration: HttpIntegration,
  services: ReadonlyMap<string, { serviceId: string; url: string; enabled: boolean }>,
  env: Record<string, string | undefined> = process.env,
  ownership: HttpServiceOwnership = {},
): IntegrationHttpPolicy {
  const hosts = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value !== "string" || !value.trim()) return;
    try {
      const url = new URL(value.trim());
      if (
        (url.protocol === "http:" || url.protocol === "https:") &&
        !url.username &&
        !url.password &&
        !url.hostname.includes("*")
      ) {
        hosts.add(url.hostname);
      }
    } catch {
      /* Invalid settings cannot authorize a destination. */
    }
  };
  for (const service of services.values()) {
    if (!service.enabled) continue;
    const ownService =
      !coreServiceIds.has(service.serviceId) &&
      !!ownership.extensionId &&
      ownership.serviceExtensionId?.(service.serviceId) === ownership.extensionId;
    if (integration.isBuiltIn || ownService) add(service.url);
  }
  if (integration.isBuiltIn) {
    for (const key of CONFIGURED_ENDPOINTS[integration.id] ?? []) add(integration.config[key]);
    for (const [key, fallback] of OPERATOR_ENDPOINTS[integration.id] ?? []) {
      add(env[key]?.trim() || fallback);
    }
    if (integration.id === "transit-otp" && typeof integration.config.endpoint !== "string") {
      add("http://localhost:8090");
    }
  }
  return { allowPrivateHosts: [...hosts] };
}
