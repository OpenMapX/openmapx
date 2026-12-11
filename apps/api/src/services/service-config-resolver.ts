// Full-cascade resolver for per-service operator configuration. Layers DB
// values on top of the core env/defaults resolver so the admin panel can
// surface exactly where each configured value is coming from — and so the
// compose renderer gets the effective values for every knob the operator can
// tweak.
//
// Precedence (highest wins):
//
//     default  <  database  <  env
//
// There is no `config.json` or vault layer for services today. The integration
// system has both; services will grow a vault layer the moment a service
// manifest declares an `x-openmapx-secret` field (none do yet). The layering
// is parallel to `resolveConfigWithSources` in `integration-host.ts` — the two
// functions share the core helpers in `@openmapx/core` (`configSchemaKeys`,
// `serviceConfigEnvName`) so the env-var pattern and default extraction stay
// in lockstep.
//
// The env name is `SERVICE_{ID}_{KEY}`: the id with dashes → underscores,
// uppercased, and the UPPER_SNAKE key as is. Example:
// `SERVICE_VALHALLA_BUILD_ELEVATION=false` overrides whatever is saved in
// `service_config.config.BUILD_ELEVATION` for the `valhalla` service.

import { services as coreServices } from "@openmapx/core/server";
import { eq } from "drizzle-orm";
import { db } from "../db";
import { serviceConfig } from "../db/schema";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
  warnIgnoredConfiguration,
} from "./administrative-configuration-context";
import { managedComponentValues } from "./extension-settings";

const { configSchemaKeys, resolveServiceConfigFromEnv, materializeServiceConfigKey } = coreServices;

// Re-export the core types so callers (route handlers, tests) don't need to
// reach into `@openmapx/core` directly. Services can in principle land on any
// of the sources the core helper tracks; today only `default`, `database`,
// and `env` actually occur — there's no `vault` or `config.json` layer for
// services yet.
export type ConfigSource = coreServices.ConfigSource;
export type ConfigValueWithSource = coreServices.ConfigValueWithSource;

export interface ResolveServiceConfigInput {
  id: string;
  configSchema?: Record<string, unknown>;
  /**
   * Manifest's `container.environment` baseline. Threading this through to
   * `resolveServiceConfigFromEnv` keeps schema defaults from overlaying keys
   * the manifest already provides a value for — otherwise a boolean default of
   * `true` would stringify to "true" and silently replace a carefully chosen
   * "True" in the manifest. Optional because tests can still exercise the
   * env/default cascade without constructing a full manifest.
   */
  containerEnv?: Record<string, string>;
  containerMemory?: string;
  /** Registry provenance, never the manifest quality label. */
  isBuiltIn?: boolean;
  /**
   * The config key naming the service's proxy host (`exposure.proxy.host.configKey`).
   * The host is routed by Traefik labels, which a Compose env reference
   * cannot fill, so its env value is carried like a database value.
   */
  proxyHostConfigKey?: string;
}

/**
 * Resolve the full config cascade for a single service. Returns a
 * `{ key: { value, source } }` map; keys with neither a default, DB value, nor
 * env override are omitted.
 *
 * DB errors (e.g. the pg server is unreachable) are swallowed — the resolver
 * falls back to env+defaults so a broken DB never blocks `compose render`.
 * The `source` field lets callers (admin UI) tell "from DB" from "default"
 * explicitly instead of guessing.
 */
export async function resolveServiceConfigWithSources(
  manifest: ResolveServiceConfigInput,
): Promise<Record<string, ConfigValueWithSource>> {
  const keys = configSchemaKeys(manifest.configSchema);
  if (keys.length === 0) return {};

  const known = new Set(keys.map((k) => k.key));

  // Start from defaults + env via the core helper. Env is highest priority, so
  // we'll re-apply it after the DB layer below to preserve that precedence.
  // `containerEnv` suppresses schema defaults for keys the manifest already
  // fills — see the doc comment on `ResolveServiceConfigInput.containerEnv`.
  const envLayer = resolveServiceConfigFromEnv(
    {
      id: manifest.id,
      configSchema: manifest.configSchema,
      container: { environment: manifest.containerEnv, memory: manifest.containerMemory },
    },
    process.env,
    { firstParty: manifest.isBuiltIn === true },
  );

  const result: Record<string, ConfigValueWithSource> = {};

  // 1. Defaults (from envLayer; env entries are overlaid at step 3).
  for (const [key, entry] of Object.entries(envLayer)) {
    if (entry.source === "default") result[key] = entry;
  }

  // 2. Database.
  try {
    const [row] = await db
      .select({ config: serviceConfig.config })
      .from(serviceConfig)
      .where(eq(serviceConfig.serviceId, manifest.id))
      .limit(1);
    if (row?.config && typeof row.config === "object") {
      for (const [key, value] of Object.entries(row.config as Record<string, unknown>)) {
        if (known.has(key)) result[key] = { value, source: "database" };
      }
    }
  } catch {
    // DB unavailable — env + defaults only.
  }

  // 3. Env vars (highest priority — overwrites anything from steps 1-2).
  for (const [key, entry] of Object.entries(envLayer)) {
    if (entry.source === "env") result[key] = entry;
  }

  return result;
}

/**
 * Resolve the same env > database > default cascade as Compose and return only
 * effective values. Readiness callers use this internally for exact equality
 * checks; they must never serialize the returned values because env overrides
 * may contain operator-controlled or secret material.
 */
export async function resolveEffectiveServiceConfig(
  manifest: ResolveServiceConfigInput,
): Promise<Record<string, unknown>> {
  const resolved = await resolveServiceConfigWithSources(manifest);
  return Object.fromEntries(Object.entries(resolved).map(([key, entry]) => [key, entry.value]));
}

/** What the compose render needs from the config cascade, per service id. */
export interface ResolvedServiceConfigs {
  /**
   * Values saved in the database. The render adds the schema defaults itself,
   * from the manifests it renders.
   */
  values: Map<string, Record<string, unknown>>;
  /**
   * Keys whose effective value comes from the host env. Their value is never
   * carried: the renderer writes a `${SERVICE_<ID>_<KEY>:-}` reference
   * instead, so operator env values stay in `infra/docker/.env`.
   */
  envKeys: Map<string, string[]>;
}

/**
 * Batch version: resolve configs for many services in parallel, for a render.
 * Database values are carried verbatim (secrets live in the vault, not here);
 * env-sourced keys are reported out of band in `envKeys`, except the proxy
 * host key, whose env value is carried: the rendered labels route it.
 */
export async function resolveAllServiceConfigs(
  manifests: ResolveServiceConfigInput[],
): Promise<ResolvedServiceConfigs> {
  const entries = await Promise.all(
    manifests.map(async (m) => {
      const resolved = await resolveServiceConfigWithSources(m);
      const flat: Record<string, unknown> = {};
      const fromEnv: string[] = [];
      for (const [key, entry] of Object.entries(resolved)) {
        if (entry.manifestExpression && key !== m.proxyHostConfigKey) continue;
        if (
          entry.source === "env" &&
          key !== m.proxyHostConfigKey &&
          !materializeServiceConfigKey(m.id, key)
        )
          fromEnv.push(key);
        else if (entry.source !== "default") flat[key] = entry.value;
      }
      return { id: m.id, flat, fromEnv };
    }),
  );
  return {
    values: new Map(entries.map(({ id, flat }) => [id, flat])),
    envKeys: new Map(
      entries.filter(({ fromEnv }) => fromEnv.length > 0).map(({ id, fromEnv }) => [id, fromEnv]),
    ),
  };
}

/** Authoritative producer variant. Failed acquisition never becomes absence. */
export async function resolveServiceConfigWithSourcesStrict(
  manifest: ResolveServiceConfigInput,
  context: AdministrativeConfigurationReadContext,
): Promise<Record<string, ConfigValueWithSource>> {
  assertAdministrativeConfigurationRead(context);
  const rows = context.serviceRows.filter((row) => row.serviceId === manifest.id);
  if (rows.length > 1) throw new Error("Configuration acquisition unavailable");
  const known = new Set(configSchemaKeys(manifest.configSchema).map((field) => field.key));
  const config = rows[0]?.config ?? {};
  if (!config || typeof config !== "object" || Array.isArray(config))
    throw new Error("Configuration acquisition unavailable");
  const envLayer = resolveServiceConfigFromEnv(
    {
      id: manifest.id,
      configSchema: manifest.configSchema,
      container: { environment: manifest.containerEnv, memory: manifest.containerMemory },
    },
    context.env,
    { firstParty: manifest.isBuiltIn === true },
  );
  const result: Record<string, ConfigValueWithSource> = {};
  for (const [key, entry] of Object.entries(envLayer))
    if (entry.source === "default") result[key] = entry;
  for (const [key, value] of Object.entries(config)) {
    if (!known.has(key)) {
      warnIgnoredConfiguration(context, "service", manifest.id, key);
      continue;
    }
    result[key] = { value, source: "database" };
  }
  // A key an extension setting manages: above what is saved for the service,
  // below the host environment.
  for (const [key, value] of Object.entries(
    managedComponentValues(
      context.extensionSettingRows ?? [],
      `service:${manifest.id}`,
      false,
      manifest.configSchema ?? {},
    ),
  ))
    if (known.has(key)) result[key] = { value, source: "extension" };
  for (const [key, entry] of Object.entries(envLayer))
    if (entry.source === "env") result[key] = entry;
  return result;
}

export async function resolveAllServiceConfigsStrict(
  manifests: ResolveServiceConfigInput[],
  context: AdministrativeConfigurationReadContext,
): Promise<ResolvedServiceConfigs> {
  assertAdministrativeConfigurationRead(context);
  const ids = new Set(manifests.map((manifest) => manifest.id));
  // A row an extension owns may outlive its service: an uninstall that kept
  // the extension's data leaves it on purpose. Only warn for unowned rows.
  const orphans = new Set<string>();
  for (const row of context.serviceRows) {
    if (ids.has(row.serviceId) || row.ownerExtensionId) continue;
    if (
      !row.serviceId ||
      orphans.has(row.serviceId) ||
      !row.config ||
      typeof row.config !== "object" ||
      Array.isArray(row.config)
    )
      throw new Error("Configuration acquisition unavailable");
    orphans.add(row.serviceId);
    warnIgnoredConfiguration(context, "service", row.serviceId);
  }
  const values = new Map<string, Record<string, unknown>>();
  const envKeys = new Map<string, string[]>();
  for (const manifest of manifests) {
    const resolved = await resolveServiceConfigWithSourcesStrict(manifest, context);
    const flat: Record<string, unknown> = {};
    const fromEnv: string[] = [];
    for (const [key, entry] of Object.entries(resolved)) {
      if (entry.manifestExpression && key !== manifest.proxyHostConfigKey) continue;
      if (
        entry.source === "env" &&
        key !== manifest.proxyHostConfigKey &&
        !materializeServiceConfigKey(manifest.id, key)
      )
        fromEnv.push(key);
      else if (entry.source !== "default") flat[key] = entry.value;
    }
    values.set(manifest.id, flat);
    if (fromEnv.length) envKeys.set(manifest.id, fromEnv);
  }
  return { values, envKeys };
}
