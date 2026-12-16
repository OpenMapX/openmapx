// Pure helpers for resolving per-service operator configuration. The renderer
// (core) stays free of DB/process-env knowledge by accepting a pre-resolved
// `Map<serviceId, Record<string, unknown>>` in `RenderContext`. This module
// provides the env-var + defaults side of that map — callers that don't
// talk to a database (the CLI `compose render` command, tests) can use it
// directly; callers that do (apps/api) layer DB + vault on top.
//
// Precedence shape that the final merger must implement (highest last):
//   default  →  database  →  vault  →  env
//
// Env pattern is `SERVICE_{ID}_{KEY}`: the id with dashes → underscores,
// uppercased, and the UPPER_SNAKE config key as is. For service `valhalla`
// with config key `BUILD_ELEVATION`, the operator sets
// `SERVICE_VALHALLA_BUILD_ELEVATION=false`.

import { serviceConfigEnvName, serviceConfigEnvPrefix } from "./config-env-names";
import {
  isRuntimeResourceKey,
  memoryHostVariable,
  runtimeResourceNumber,
} from "./runtime-resources";
import type { LoadedService, ServiceManifest } from "./types";

export function schemaProperties(
  schema: Record<string, unknown> | undefined,
): Record<string, Record<string, unknown>> {
  if (!schema) return {};
  const candidate = (schema.properties ?? schema) as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(candidate).filter(
      ([key, value]) =>
        key !== "type" &&
        key !== "properties" &&
        !!value &&
        typeof value === "object" &&
        !Array.isArray(value),
    ),
  ) as Record<string, Record<string, unknown>>;
}

export function serviceCredentialVariables(services: readonly LoadedService[]): string[] {
  return services.flatMap(({ manifest }) =>
    Object.entries(schemaProperties(manifest.configSchema))
      .filter(([, field]) => field["x-openmapx-secret"] === true)
      .map(([key]) => serviceConfigEnvName(manifest.id, key)),
  );
}

export { serviceConfigEnvName, serviceConfigEnvPrefix };

/** `extension`: a value an extension setting manages (`config[]` of its extension manifest). */
export type ConfigSource = "default" | "database" | "extension" | "vault" | "env";

export interface ConfigValueWithSource {
  value: unknown;
  source: ConfigSource;
  /** Legacy host resource ownership is displayed, but its original Compose expression is retained. */
  manifestExpression?: true;
}

/**
 * Extract the set of known config keys from a manifest's JSON `configSchema`.
 */
export function configSchemaKeys(
  configSchema: Record<string, unknown> | undefined,
): Array<{ key: string; default?: unknown }> {
  if (!configSchema) return [];
  const props = configSchema.properties as
    | Record<string, { default?: unknown; "x-openmapx-secret"?: unknown }>
    | undefined;
  if (!props || typeof props !== "object") return [];
  const out: Array<{ key: string; default?: unknown }> = [];
  for (const [key, def] of Object.entries(props)) {
    // Secret fields are delivered to the container as mounted files (Docker
    // `secrets:`), never through the env map this function feeds — so skip them
    // here to guarantee a secret value can't be baked into the rendered YAML.
    if (def && typeof def === "object" && def["x-openmapx-secret"] === true) continue;
    out.push({ key, default: def && typeof def === "object" ? def.default : undefined });
  }
  return out;
}

/**
 * Resolve service config from defaults and env vars only — no DB access. Used
 * by the CLI `compose render` command where no database is available, and by
 * the API to build the env-only fallback when the DB is unreachable.
 *
 * Returns a `{ key: { value, source } }` map. Keys without a default and
 * without an env override are omitted from the result (so the caller can tell
 * "nothing configured" from "configured to an empty string").
 *
 * When the caller passes `manifest.container.environment`, schema-default
 * entries whose key already exists there are suppressed. The manifest env
 * is itself a default (it's what the image runs with out of the box), so
 * overlaying a schema default on top would only cause drift — e.g., the
 * valhalla-scripted image expects capitalized "True"/"False", but a JSON
 * schema default of `true` would stringify to lowercase "true" and silently
 * replace the manifest value. Env and database overrides are still returned
 * unconditionally — those are operator intent.
 */
export function resolveServiceConfigFromEnv(
  manifest: Pick<ServiceManifest, "id" | "configSchema"> & {
    container?: Pick<ServiceManifest["container"], "environment" | "memory">;
  },
  env: NodeJS.ProcessEnv = process.env,
  provenance: { firstParty?: boolean } = {},
): Record<string, ConfigValueWithSource> {
  const keys = configSchemaKeys(manifest.configSchema);
  if (keys.length === 0) return {};

  const manifestEnvKeys = new Set(Object.keys(manifest.container?.environment ?? {}));
  const result: Record<string, ConfigValueWithSource> = {};

  for (const { key, default: defVal } of keys) {
    if (defVal === undefined) continue;
    if (manifestEnvKeys.has(key)) continue;
    result[key] = { value: defVal, source: "default" };
  }

  // A manifest-owned host interpolation remains authoritative over database values.
  for (const { key } of keys) {
    const variable = memoryHostVariable(manifest.container?.environment?.[key]);
    if (
      provenance.firstParty === true &&
      variable &&
      env[variable] !== undefined &&
      env[variable] !== ""
    )
      result[key] = { value: env[variable], source: "env", manifestExpression: true };
  }
  for (const { key: canonical } of keys) {
    const envVal = env[serviceConfigEnvName(manifest.id, canonical)];
    // Empty is unset: the API receives every setting as a `${VAR:-}` reference,
    // which an unset variable resolves to "".
    if (envVal === undefined || envVal === "") continue;
    const value = isRuntimeResourceKey(canonical)
      ? runtimeResourceNumber(
          canonical,
          /^[0-9]+(?:\.[0-9]+)?$/.test(envVal) ? Number(envVal) : NaN,
        )
      : manifest.id === "valhalla" && ["True", "False", "true", "false"].includes(envVal)
        ? envVal.toLowerCase() === "true"
        : envVal;
    result[canonical] = { value, source: "env" };
  }

  const hostMemory = memoryHostVariable(manifest.container?.memory);
  if (
    provenance.firstParty === true &&
    !result.OPENMAPX_MEMORY_MIB &&
    hostMemory &&
    env[hostMemory]
  )
    result.OPENMAPX_MEMORY_MIB = {
      value: env[hostMemory],
      source: "env",
      manifestExpression: true,
    };
  return result;
}

/**
 * Convenience: flatten a `{ key: { value, source } }` map to `{ key: value }`.
 * Callers that just need to hand values into `RenderContext.resolvedServiceConfigs`
 * use this to drop the source metadata.
 */
export function flattenResolvedConfig(
  resolved: Record<string, ConfigValueWithSource>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(resolved)) {
    if (!entry.manifestExpression) out[key] = entry.value;
  }
  return out;
}
