import { OSM_QUERY_ENGINES_ENV, orderOsmQueryEngineIds } from "../utils/osm-query-state";
import { PLATFORM_ENDPOINTS } from "../utils/platform-endpoints";
import { serviceNetworkAlias } from "./core-service-ids";
import { readExternalProxyNetwork } from "./external-proxy";
import { isOsmQueryEngineCandidate } from "./osm-query-engines";
import { buildProducerIndex, selectProducer } from "./producer-index";
import type { LoadedService } from "./types";

export const SERVICE_SELECTION_ENV = "OPENMAPX_ENABLED_SERVICES";
const API_ENV_PASSTHROUGH_PREFIXES = ["INTEGRATION_", "SERVICE_"] as const;

export interface ExpandedServiceSelection {
  /** Operator-requested root service ids before dependency expansion. */
  requestedIds: string[];
  /** Effective enabled ids after adding required dependencies and producers. */
  enabledIds: Set<string>;
  /** Effective enabled ids in registry order, useful for stable env/config output. */
  enabledIdsOrdered: string[];
  /** Requested ids that were not installed. */
  missingIds: string[];
  /** Non-fatal dependency-resolution warnings. */
  warnings: string[];
}

export interface ExpandServiceSelectionOptions {
  /**
   * Default selections are allowed to reference services absent from a reduced
   * test/plugin checkout. Explicit user selections should keep this false.
   */
  allowMissingSelected?: boolean;
  /** Include the built-in proxy when selected services expose proxy routes. */
  includeProxyForProxiedServices?: boolean;
  /**
   * Docker network of an operator-run reverse proxy. While one is configured
   * the bundled `traefik` is never selected, not even as a requested root, so
   * it cannot claim the host's ports 80/443. `undefined` reads
   * `OPENMAPX_PROXY_NETWORK`; `null` ignores the environment.
   */
  externalProxyNetwork?: string | null;
}

export function normalizeServiceIds(ids: Iterable<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of ids) {
    for (const token of raw.split(/[,\s]+/)) {
      const id = token.trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

/** The ids a list names, or null when it names none: `${VAR:-}` passes an unset list as "". */
export function parseServiceIdList(raw: string | null | undefined): string[] | null {
  if (raw === null || raw === undefined) return null;
  const ids = normalizeServiceIds([raw]);
  return ids.length > 0 ? ids : null;
}

export function formatServiceIdList(ids: Iterable<string>): string {
  return [...ids].join(",");
}

/**
 * Self-hosted platform endpoints (`PLATFORM_ENDPOINTS`) whose operator URL the
 * API reads from the environment: when the service is co-deployed, render
 * points that variable at its Docker-internal address unless the operator's
 * env names one. Integrations resolve the self-hosted service first anyway
 * (`resolvePlatformEndpoint`); the variable covers clients that only read the
 * environment.
 */
const SERVICE_ENV_URL_MAP: Array<{ serviceId: string; envVar: string; internalPort: number }> = [
  { serviceId: "nominatim", envVar: PLATFORM_ENDPOINTS.nominatim.envVar, internalPort: 8080 },
  { serviceId: "motis", envVar: PLATFORM_ENDPOINTS.motis.envVar, internalPort: 8080 },
];

/**
 * The services a generation enabled, baked into the API's environment: it has no view
 * of the deployment files, and `OPENMAPX_ENABLED_SERVICES` stays the
 * operator's override.
 */
export const APPLIED_SERVICES_ENV = "OPENMAPX_APPLIED_SERVICES";

/**
 * The API's generated environment. It never holds a host env value: env
 * settings are Compose references, resolved from `infra/docker/.env` when the
 * stack starts, so the same render serves the CLI and the ops-agent.
 */
export function buildApiServiceEnv(
  enabledServices: LoadedService[],
  existingEnv: Record<string, unknown> = {},
  passthroughKeys: Iterable<string> = [],
): Record<string, unknown> {
  const next: Record<string, unknown> = {
    ...existingEnv,
    [APPLIED_SERVICES_ENV]: formatServiceIdList(
      enabledServices.map((service) => service.manifest.id),
    ),
  };

  const engines = enabledServices.filter(isOsmQueryEngineCandidate);
  const byId = new Map(engines.map((service) => [service.manifest.id, service]));
  const ordered = orderOsmQueryEngineIds([...byId.keys()], "auto");
  next[OSM_QUERY_ENGINES_ENV] = ordered
    .map((id) => `${id}:${byId.get(id)?.manifest.container.expose?.[0]}`)
    .join(",");
  const first = ordered[0];
  if (first) {
    const port = byId.get(first)?.manifest.container.expose?.[0];
    next[PLATFORM_ENDPOINTS.overpass.envVar] =
      `\${OVERPASS_URL:-http://${serviceNetworkAlias(first)}:${port}}`;
  }

  // For services that the API reaches via process.env rather than the live
  // service registry, default to the Docker-internal URL when the service is
  // co-deployed, so self-hosted instances are used instead of the public API.
  const enabledIds = new Set(enabledServices.map((s) => s.manifest.id));
  for (const { serviceId, envVar, internalPort } of SERVICE_ENV_URL_MAP) {
    if (enabledIds.has(serviceId)) {
      next[envVar] = `\${${envVar}:-http://${serviceNetworkAlias(serviceId)}:${internalPort}}`;
    }
  }

  // The schema-backed integration and service settings, as references: the
  // values stay in the operator's `.env` and never reach the rendered YAML.
  for (const key of passthroughKeys) {
    if (!API_ENV_PASSTHROUGH_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
    next[key] = `\${${key}:-}`;
  }

  return next;
}

export function expandServiceSelection(
  services: LoadedService[],
  requestedIds: Iterable<string>,
  opts: ExpandServiceSelectionOptions = {},
): ExpandedServiceSelection {
  const requested = normalizeServiceIds(requestedIds);
  const byId = new Map(services.map((svc) => [svc.manifest.id, svc]));
  const producerIndex = buildProducerIndex(services, { onDuplicate: "first" });
  const enabledIds = new Set<string>();
  const missingIds: string[] = [];
  const warnings: string[] = [];
  const queue: string[] = [];
  const externalProxy =
    opts.externalProxyNetwork === null
      ? undefined
      : (opts.externalProxyNetwork ?? readExternalProxyNetwork());

  function enqueue(id: string, reason: string): void {
    if (externalProxy && id === "traefik") return;
    const svc = byId.get(id);
    if (!svc) {
      warnings.push(`Service "${id}" referenced by ${reason} is not installed`);
      return;
    }
    if (enabledIds.has(id)) return;
    enabledIds.add(id);
    queue.push(id);
  }

  for (const id of requested) {
    if (byId.has(id)) {
      enqueue(id, "selection");
    } else if (!opts.allowMissingSelected) {
      missingIds.push(id);
    }
  }

  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    if (!id) continue;
    const svc = byId.get(id);
    if (!svc) continue;

    for (const dependency of svc.manifest.selectionDependencies ?? []) {
      enqueue(dependency, `selectionDependencies of "${id}"`);
    }

    for (const dep of svc.manifest.container.dependsOn ?? []) {
      enqueue(dep.service, `container.dependsOn of "${id}"`);
    }

    if (
      opts.includeProxyForProxiedServices !== false &&
      id !== "traefik" &&
      svc.manifest.exposure?.proxy?.enabled &&
      byId.has("traefik")
    ) {
      enqueue("traefik", `proxy exposure of "${id}"`);
    }

    for (const consumes of svc.manifest.consumes ?? []) {
      const selection = selectProducer(consumes, producerIndex);
      if (selection.kind === "found") {
        if (selection.entry.producerId !== id) {
          enqueue(selection.entry.producerId, `data dependency "${consumes.type}" of "${id}"`);
        }
      } else if (consumes.required !== false) {
        warnings.push(
          `Service "${id}" consumes required data type "${consumes.type}" but no unique producer is installed`,
        );
      }
    }
  }

  const enabledIdsOrdered = services
    .map((svc) => svc.manifest.id)
    .filter((id) => enabledIds.has(id));

  return {
    requestedIds: requested,
    enabledIds,
    enabledIdsOrdered,
    missingIds,
    warnings,
  };
}
