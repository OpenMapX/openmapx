import type { Grant } from "@openmapx/extension-contracts/service";
import type { ServiceManifest } from "./types";

// A deterministic, informational security rating for a *service* manifest,
// modeled on Home Assistant's add-on rating but adapted to OpenMapX. Everything
// a community service may have beyond the sandbox is a grant, so the score is
// computed from the grants passed in: the requested ones for a review, the
// approved ones for an installed service. Integrations get no rating — they run
// in-process with full access and instead carry an explicit disclosure.

export interface ServiceSecurityRating {
  /** 1 (least contained) to 8 (most contained). */
  score: number;
  /** Identifiers of the grants the score was computed from. */
  grants: string[];
  /** Number of host ports the service publishes (0 = inter-container only). */
  hostPorts: number;
  /** Number of credential fields the operator must supply. */
  secretCount: number;
  /** Distinct deployment environment variables referenced by the manifest. */
  deploymentVariables: string[];
  /** Human-readable score breakdown (each line is a + / - contribution). */
  factors: string[];
  factorDetails?: { delta: number; code: string; params: Record<string, string> }[];
}

const MIN_SCORE = 1;
const MAX_SCORE = 8;
const BASE_SCORE = 5;

function countSecretFields(configSchema: Record<string, unknown> | undefined): number {
  if (!configSchema) return 0;
  const props = (configSchema as { properties?: Record<string, unknown> }).properties;
  if (!props || typeof props !== "object") return 0;
  let n = 0;
  for (const value of Object.values(props)) {
    if (
      value &&
      typeof value === "object" &&
      (value as Record<string, unknown>)["x-openmapx-secret"]
    ) {
      n += 1;
    }
  }
  return n;
}

const COMPOSE_VARIABLE_REGEX =
  /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(?::[-+?]|[-+?])[^{}]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/g;

function collectDeploymentVariables(value: unknown, names: Set<string>): void {
  if (typeof value === "string") {
    for (const match of value.matchAll(COMPOSE_VARIABLE_REGEX)) {
      const name = match[1] ?? match[2];
      if (name) names.add(name);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectDeploymentVariables(item, names);
    return;
  }
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) collectDeploymentVariables(item, names);
  }
}

export function computeServiceSecurityRating(
  manifest: ServiceManifest,
  grants: readonly Grant[],
): ServiceSecurityRating {
  const factors: string[] = [];
  const factorDetails: NonNullable<ServiceSecurityRating["factorDetails"]> = [];
  let score = BASE_SCORE;

  const hostPorts = manifest.exposure?.hostPorts?.length ?? 0;
  const secretCount = countSecretFields(manifest.configSchema);
  const deploymentVariableNames = new Set<string>();
  collectDeploymentVariables(manifest, deploymentVariableNames);
  const deploymentVariables = [...deploymentVariableNames].sort();
  const hostLevel = grants.filter((grant) => grant.risk === "host").map((grant) => grant.id);
  const elevated = grants.filter((grant) => grant.risk === "elevated").map((grant) => grant.id);

  if (hostPorts === 0) {
    score += 1;
    factorDetails.push({ delta: 1, code: "noPorts", params: {} });
    factors.push("+1 no host ports published (inter-container only)");
  } else {
    score -= hostPorts;
    factorDetails.push({ delta: -hostPorts, code: "ports", params: { count: String(hostPorts) } });
    factors.push(`-${hostPorts} publishes ${hostPorts} host port(s)`);
  }

  if (hostLevel.length > 0) {
    score -= 2;
    factorDetails.push({ delta: -2, code: "hostGrants", params: { grants: hostLevel.join(", ") } });
    factors.push(`-2 host-level grants: ${hostLevel.join(", ")}`);
  }

  if (elevated.length > 0) {
    score -= 1;
    factorDetails.push({
      delta: -1,
      code: "additionalGrants",
      params: { grants: elevated.join(", ") },
    });
    factors.push(`Additional grants: ${elevated.join(", ")} (-1)`);
  }

  if (deploymentVariables.length > 0) {
    score -= 2;
    factorDetails.push({
      delta: -2,
      code: "variables",
      params: { names: deploymentVariables.join(", ") },
    });
    factors.push(
      `-2 reads ${deploymentVariables.length} deployment environment variable(s): ${deploymentVariables.join(", ")}`,
    );
  }

  score = Math.max(MIN_SCORE, Math.min(MAX_SCORE, score));

  return {
    score,
    grants: grants.map((grant) => grant.id),
    hostPorts,
    secretCount,
    deploymentVariables,
    factors,
    factorDetails,
  };
}
