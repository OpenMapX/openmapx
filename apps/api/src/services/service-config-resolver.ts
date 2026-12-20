import { services as coreServices } from "@openmapx/core/server";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
} from "./administrative-configuration-context";
import { managedComponentValues } from "./extension-settings";

const { configSchemaKeys, resolveServiceConfigFromEnv, materializeServiceConfigKey } = coreServices;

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
   * cannot fill, so its env value is carried directly.
   */
  proxyHostConfigKey?: string;
}

export async function resolveServiceConfigWithSources(
  manifest: ResolveServiceConfigInput,
): Promise<Record<string, ConfigValueWithSource>> {
  return resolveServiceConfigFromEnv(
    {
      id: manifest.id,
      configSchema: manifest.configSchema,
      container: { environment: manifest.containerEnv, memory: manifest.containerMemory },
    },
    process.env,
    { firstParty: manifest.isBuiltIn === true },
  );
}

/**
 * Resolve the same environment and default cascade as Compose and return only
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
   * Values supplied to the renderer. The render adds the schema defaults itself,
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
 * Environment keys are reported out of band in `envKeys`, except the proxy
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
  const known = new Set(configSchemaKeys(manifest.configSchema).map((field) => field.key));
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
  // Extension settings override defaults, and host overrides take precedence.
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
