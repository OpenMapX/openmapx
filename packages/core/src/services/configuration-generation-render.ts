import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CAPABILITY_SECRET_PREFIX, PLATFORM_CAPABILITY_CONSUMERS } from "./capability-endpoints";
import { type RenderContext, renderCompose, resolveProxyHost } from "./compose-renderer";
import { integrationConfigEnvName, serviceConfigEnvName } from "./config-env-names";
import {
  configSchemaKeys,
  flattenResolvedConfig,
  resolveServiceConfigFromEnv,
  schemaProperties,
  serviceCredentialVariables,
} from "./config-resolver";
import {
  measureDeploymentEnvironment,
  readAppliedRelease,
} from "./configuration-generation-readers";
import {
  type ConfigurationInput,
  type RenderConfigurationOptions,
  RequiredServiceSettingsError,
} from "./configuration-generation-types";
import {
  missingRequiredConfiguration,
  validateTrustedConfigurationValues,
} from "./configuration-schema";
import { readContainerLoggingMode } from "./container-logging";
import { CORE_SERVICE_ID } from "./core-service-ids";
import { appliedUpdateFacts } from "./data-update-plan";
import { CURRENT_CONFIGURATION, readDeploymentSetting } from "./deployment";
import { EXTENSIONS_SUBNET_ENV } from "./extension-networks";
import { readExternalProxyNetwork } from "./external-proxy";
import { resolveOsmQuerySettings } from "./osm-query-engines";
import { resolvePlatformConfiguration } from "./platform-configuration";
import {
  provisionedDatabaseRoles,
  provisionedSecretKeys,
  readProvisionedDatabaseSecrets,
  type UnreadableRoleState,
} from "./provisioned-secrets";
import { type ReleaseManifest, releaseServiceImages } from "./release-manifest";
import { releaseServiceFiles } from "./release-service-files";
import { buildApiServiceEnv, expandServiceSelection } from "./selection";
import {
  pathInServiceFileTree,
  type ResolvedServiceFiles,
  resolveServiceFiles,
  serviceFileTreePath,
} from "./service-file-store";
import { overrideOverlay, readServiceOverrides } from "./service-overrides";
import { writeTraefikDynamicDirectory } from "./traefik-files";
import { renderTraefikDynamicConfiguration, renderTraefikDynamicYaml } from "./traefik-renderer";
import type { LoadedService } from "./types";
import { seedWritableCopies } from "./writable-copies";

function validateConfig(
  owner: string,
  values: Record<string, unknown>,
  schema: Record<string, unknown> | undefined,
): void {
  if (!validateTrustedConfigurationValues(values, schema)) {
    throw new Error(`Configuration of ${owner} does not match its schema`);
  }
}

export function resolveInput(
  services: readonly LoadedService[],
  integrationSchemas: ReadonlyMap<string, Record<string, unknown>> | undefined,
  input: ConfigurationInput,
  allowMissingSelected: boolean,
  externalProxyNetwork: string | null | undefined,
  hostEnv: Record<string, string | undefined>,
) {
  const serviceById = new Map(services.map((service) => [service.manifest.id, service]));
  const expanded = expandServiceSelection([...services], input.selectedRoots, {
    allowMissingSelected,
    ...(externalProxyNetwork === undefined ? {} : { externalProxyNetwork }),
  });
  if (expanded.missingIds.length > 0) {
    throw new Error(`Selected service(s) are not installed: ${expanded.missingIds.join(", ")}`);
  }
  const enabledIds = new Set(expanded.enabledIds);
  const allServices = services.map((service) => ({
    ...service,
    enabled: enabledIds.has(service.manifest.id),
  }));
  const enabled = allServices.filter((service) => service.enabled);
  const known = (serviceId: string) => {
    const service = serviceById.get(serviceId);
    if (!service) throw new Error(`Configuration names an unknown service: ${serviceId}`);
    return service;
  };
  const serviceConfigs = new Map<string, Record<string, unknown>>();
  const serviceConfigEnvKeys = new Map<string, string[]>();
  const saved = new Map<string, ConfigurationInput["serviceConfigs"][number]>();
  for (const entry of input.serviceConfigs) {
    const service = known(entry.serviceId);
    validateConfig(entry.serviceId, entry.values, service.manifest.configSchema);
    saved.set(entry.serviceId, entry);
    if (entry.envKeys?.length) {
      // An env reference names a non-secret field of this service, and only one
      // the input carries no value for: the env layer wins over everything else.
      const fields = new Set(configSchemaKeys(service.manifest.configSchema).map(({ key }) => key));
      for (const key of entry.envKeys) {
        if (!fields.has(key) || key in entry.values) {
          throw new Error(`Configuration of ${entry.serviceId} has a bad env reference: ${key}`);
        }
      }
      serviceConfigEnvKeys.set(entry.serviceId, entry.envKeys);
    }
  }
  // default < saved < env: the input carries what was saved; the schema
  // defaults are the manifest's, so they follow the manifest being rendered.
  for (const service of allServices) {
    const entry = saved.get(service.manifest.id);
    const envKeys = new Set(entry?.envKeys ?? []);
    const defaults = Object.entries(
      flattenResolvedConfig(
        resolveServiceConfigFromEnv(service.manifest, {}, { firstParty: service.isBuiltIn }),
      ),
    ).filter(([key]) => !envKeys.has(key));
    const values = { ...Object.fromEntries(defaults), ...entry?.values };
    if (Object.keys(values).length > 0) serviceConfigs.set(service.manifest.id, values);
  }
  if (enabled.some((service) => service.manifest.id === CORE_SERVICE_ID.api)) {
    const passthroughKeys: string[] = [];
    // A public field and another service's credential can share a name
    // (a-b/C and a/B_C). Keep that name out even if set after rendering.
    const credentials = new Set(serviceCredentialVariables(allServices));
    for (const service of allServices) {
      for (const { key } of configSchemaKeys(service.manifest.configSchema)) {
        const name = serviceConfigEnvName(service.manifest.id, key);
        if (!credentials.has(name)) passthroughKeys.push(name);
      }
    }
    // The API itself consumes integration credentials and recognises
    // "enabled" even when the integration declares no settings.
    for (const [integrationId, schema] of integrationSchemas ?? []) {
      for (const key of new Set(["enabled", ...Object.keys(schemaProperties(schema))])) {
        passthroughKeys.push(integrationConfigEnvName(integrationId, key));
      }
    }
    serviceConfigs.set(
      CORE_SERVICE_ID.api,
      buildApiServiceEnv(enabled, serviceConfigs.get(CORE_SERVICE_ID.api) ?? {}, passthroughKeys),
    );
  }
  const serviceSecrets = new Map<string, Record<string, string>>();
  for (const entry of input.serviceSecrets) {
    const service = known(entry.serviceId);
    const properties = schemaProperties(service.manifest.configSchema);
    // A provisioned connection string is no schema field. The CLI reads it
    // back from the previous generation; the commit writes it afresh.
    const provisioned = new Set(provisionedSecretKeys(service));
    const values = Object.fromEntries(
      Object.entries(entry.values).filter(([key]) => !provisioned.has(key)),
    );
    // A platform consumer holds each provider's token under a derived key,
    // which no schema of its own can declare.
    const consumer =
      service.isBuiltIn && Object.hasOwn(PLATFORM_CAPABILITY_CONSUMERS, entry.serviceId);
    for (const key of Object.keys(values)) {
      if (consumer && key.startsWith(CAPABILITY_SECRET_PREFIX)) continue;
      if (properties[key]?.["x-openmapx-secret"] !== true) {
        throw new Error(`Secret ${key} of ${entry.serviceId} is not a secret field`);
      }
    }
    serviceSecrets.set(entry.serviceId, values);
  }
  // Only a declared secret can receive a host value. Keep it out of the
  // service environment, Compose YAML and the API's passthrough variables.
  for (const service of allServices) {
    const { id, configSchema } = service.manifest;
    for (const [key, field] of Object.entries(schemaProperties(configSchema))) {
      if (field?.["x-openmapx-secret"] !== true) continue;
      const name = serviceConfigEnvName(id, key);
      const value = hostEnv[name];
      if (value === undefined) continue;
      const values = serviceSecrets.get(id) ?? {};
      if (Object.hasOwn(values, key))
        throw new Error(`Remove the conflicting host variable ${name} before rendering`);
      if (!value) continue;
      // The boundary between id and key is ambiguous (a-b/C and a/B_C).
      // Never pass a secret to a second service or a public config field.
      if (
        allServices.some(
          ({ manifest }) =>
            manifest.id !== id &&
            Object.keys(schemaProperties(manifest.configSchema)).some(
              (otherKey) => serviceConfigEnvName(manifest.id, otherKey) === name,
            ),
        )
      )
        throw new Error(`Ambiguous service credential variable ${name}`);
      values[key] = value;
      serviceSecrets.set(id, values);
    }
  }
  if (enabled.some((s) => s.isBuiltIn && s.manifest.id === "dawarich-app")) {
    const app = serviceSecrets.get("dawarich-app");
    const worker = serviceSecrets.get("dawarich-sidekiq");
    if (
      ["DATABASE_PASSWORD", "SECRET_KEY_BASE", "OIDC_CLIENT_SECRET"].some(
        (key) => !app?.[key] || app[key] !== worker?.[key],
      ) ||
      app?.DATABASE_PASSWORD !== serviceSecrets.get("dawarich-postgis")?.POSTGRES_PASSWORD
    )
      throw new Error(
        "Set matching Dawarich database, Rails and OIDC credentials in infra/docker/.env",
      );
  }
  // A service that declares a setting required runs only once the operator
  // supplied it. Services that are not enabled are not held to it.
  const missingRequired = enabled.flatMap((service) => {
    const serviceId = service.manifest.id;
    const missing = missingRequiredConfiguration(service.manifest.configSchema, {
      values: serviceConfigs.get(serviceId) ?? {},
      secretKeys: Object.keys(serviceSecrets.get(serviceId) ?? {}),
      envKeys: serviceConfigEnvKeys.get(serviceId) ?? [],
    });
    return missing.length > 0 ? [{ serviceId, keys: missing }] : [];
  });
  if (missingRequired.length > 0) throw new RequiredServiceSettingsError(missingRequired);
  return {
    appliedRoots: input.selectedRoots.filter((id) => serviceById.has(id)),
    allServices,
    enabled,
    enabledIdsOrdered: expanded.enabledIdsOrdered,
    serviceConfigs,
    serviceConfigEnvKeys,
    serviceSecrets,
  };
}

/** Traefik's routes for the enabled first-party services. */
export function renderStackRoutes(
  enabled: readonly LoadedService[],
  context: RenderContext,
): string {
  const traefik = renderTraefikDynamicConfiguration(
    enabled.filter((service) => service.isBuiltIn).map((service) => service.manifest),
    {
      domain: context.domain,
      resolveProxyHost: (manifest) => resolveProxyHost(manifest, context),
    },
  );
  return renderTraefikDynamicYaml(traefik);
}

/** The directory of the update status the release helper writes and the web app reads. */
const UPDATE_STATUS_BIND_SOURCE = "@infra:state/web";

/**
 * Files outside the generation that follow it: Traefik's dynamic directory,
 * with `routes`, the writable copies of files their containers rewrite, the
 * writable data directories Compose would otherwise create as root, and the
 * update status directory. Returns what render reports about them.
 */
export function writeStackFiles(
  infraDir: string,
  enabled: readonly LoadedService[],
  routes: string,
  serviceFiles: ResolvedServiceFiles,
  writableBindDirs: readonly string[],
): string[] {
  // Traefik watches its dynamic directory, so every file there is replaced,
  // never rewritten in place.
  writeTraefikDynamicDirectory(infraDir, serviceFiles.traefik.dynamic, routes);
  const regolIndex = resolve(infraDir, "data/regol-server");
  for (const dir of writableBindDirs) {
    if (dir === regolIndex) {
      // Only the index is private. A recursive 0700 mkdir could also hide
      // the shared data root from services running under other UIDs.
      mkdirSync(dirname(dir), { recursive: true });
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(dir, { recursive: true });
    }
  }
  // Compose would create a missing directory as root, and the release helper,
  // running as the deployment's user, could not write the status into it. The
  // web container reads it as another uid, so it stays readable by all.
  const problems: string[] = [];
  if (
    enabled.some((service) =>
      service.manifest.bindMounts?.some((mount) => mount.source === UPDATE_STATUS_BIND_SOURCE),
    )
  ) {
    const statusDirectory = join(infraDir, "state", "web");
    try {
      mkdirSync(statusDirectory, { recursive: true, mode: 0o755 });
      chmodSync(statusDirectory, 0o755);
    } catch (error) {
      problems.push(
        `The update status directory ${statusDirectory} could not be prepared: ${(error as Error).message}`,
      );
    }
  }
  const enabledIds = new Set(enabled.map((service) => service.manifest.id));
  return [
    ...problems,
    ...seedWritableCopies(
      infraDir,
      serviceFiles.writableCopies.filter((seed) => enabledIds.has(seed.serviceId)),
    ),
  ];
}

/**
 * The version a release reports, for example in the `created_by` tag of an
 * OSM changeset: its product version, or else its release id. A value
 * `OPENMAPX_VERSION` would refuse is not used.
 */
function releaseReportedVersion(release: ReleaseManifest): string | undefined {
  const version = release.product?.version ?? release.release;
  return /^[A-Za-z0-9._+-]{1,64}$/.test(version) ? version : undefined;
}

/**
 * The stored secrets with each enabled service's provisioned connection
 * strings, read from host state. A role whose provisioning did not
 * finish fails the commit: the service would start without its database.
 *
 * A state file the ownership checks refuse to read (an operator who copied it
 * back with another owner or mode) affects only the services of its
 * extension: they are omitted from the generation,
 * and a warning names the file, while every other service is committed.
 */
export function withProvisionedSecrets(
  infraDir: string,
  stored: ReadonlyMap<string, Record<string, string>>,
  enabled: readonly LoadedService[],
) {
  const secrets = new Map(stored);
  const unreadable: UnreadableRoleState[] = [];
  const provisioned = readProvisionedDatabaseSecrets(infraDir, enabled, unreadable);
  const left = new Set(unreadable.map((entry) => entry.serviceId));
  const warnings = [...new Set(unreadable.map((entry) => entry.extensionId))].map((extensionId) => {
    const entries = unreadable.filter((entry) => entry.extensionId === extensionId);
    const files = [...new Set(entries.map((entry) => `role ${entry.role}, ${entry.file}`))];
    const ids = [...new Set(entries.map((entry) => entry.serviceId))];
    return `The database role state of extension "${extensionId}" cannot be read (${files.join("; ")}), so ${ids.length === 1 ? "service" : "services"} ${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} omitted from Compose; give the file back to the instance owner with mode 0600, or provision the extension's roles again`;
  });
  for (const service of enabled) {
    const id = service.manifest.id;
    if (left.has(id)) continue;
    for (const { role, key } of provisionedDatabaseRoles(service)) {
      const value = provisioned.get(id)?.[key];
      if (value === undefined)
        throw new Error(`Database role "${role}" of service "${id}" is not provisioned`);
      secrets.set(id, { ...secrets.get(id), [key]: value });
    }
  }
  return { secrets, warnings, omitted: left };
}

/** Each service's secret keys: the stored ones, then those the platform provisions. */
function renderedSecretKeys(
  stored: ReadonlyMap<string, Record<string, string>>,
  services: readonly LoadedService[],
): Map<string, string[]> {
  const keys = new Map([...stored].map(([id, values]) => [id, Object.keys(values)]));
  for (const service of services) {
    const provisioned = provisionedSecretKeys(service);
    if (provisioned.length === 0) continue;
    const id = service.manifest.id;
    keys.set(id, [...new Set([...(keys.get(id) ?? []), ...provisioned])]);
  }
  return keys;
}

/**
 * What a generation would hold, without writing it: the compose preview and
 * every apply render through here. The release's service files, with the
 * operator's overrides in their place.
 */
export function renderConfiguration(options: RenderConfigurationOptions) {
  const { infraDir, input } = options;
  // Null renders the bundled Traefik; undefined leaves the renderer to read this process's environment.
  const externalProxyNetwork =
    options.env === undefined ? undefined : (readExternalProxyNetwork(options.env) ?? null);
  // Undefined leaves the renderer to read this process's environment as well.
  const containerLogging =
    options.env === undefined ? undefined : readContainerLoggingMode(options.env);
  // Measure the exact file that supplies mounted credentials. Remember only
  // its fingerprint, names and retention policy in the generation metadata.
  const { parsed: hostEnv, ...environment } = measureDeploymentEnvironment(
    infraDir,
    options.services,
  );
  const resolved = resolveInput(
    options.services,
    options.integrationSchemas,
    input,
    options.allowMissingSelected ?? false,
    externalProxyNetwork,
    hostEnv,
  );
  const files = options.releaseServiceFiles ?? releaseServiceFiles(options.services);
  const overrides = readServiceOverrides(infraDir, files);
  const serviceFiles = resolveServiceFiles(options.services, files, overrideOverlay(overrides));
  const release =
    options.release === undefined
      ? (readAppliedRelease(infraDir)?.manifest ?? null)
      : options.release;
  // Read from `.env` on every render, not from this process's environment:
  // the network and the API's proxy exclusion must come from this one render.
  const extensionsSubnet =
    options.extensionsSubnet ?? readDeploymentSetting(infraDir, EXTENSIONS_SUBNET_ENV);
  const deploymentSetting = (key: string) =>
    options.env === undefined ? readDeploymentSetting(infraDir, key) : options.env[key];
  const osmSettings = resolveOsmQuerySettings(input, {
    OSM_QUERY_PRIMARY_ENGINE:
      options.osmQueryPrimaryEngineOverride ?? deploymentSetting("OSM_QUERY_PRIMARY_ENGINE"),
    OSM_QUERY_ALLOW_PUBLIC_OVERPASS:
      options.osmQueryAllowPublicOverpassOverride ??
      deploymentSetting("OSM_QUERY_ALLOW_PUBLIC_OVERPASS"),
  });
  const context: RenderContext = {
    ...(release
      ? {
          releasePins: {
            images: releaseServiceImages(release),
            version: releaseReportedVersion(release),
          },
        }
      : {}),
    domain: input.domain,
    ...osmSettings,
    ...(input.platform
      ? {
          platform: input.platform,
          platformValues: resolvePlatformConfiguration({
            saved: input.platform,
            overrides: { domain: input.domain },
          }).values,
        }
      : {}),
    // Runtime supplies a fixed generation alias at this same directory depth.
    // Keep these bytes compatible with existing current/retained generations.
    composeOutDir: join(infraDir, CURRENT_CONFIGURATION),
    infraDir,
    ...(options.checkoutInfraDir ? { checkoutInfraDir: options.checkoutInfraDir } : {}),
    ...(extensionsSubnet === undefined ? {} : { extensionsSubnet }),
    ...(externalProxyNetwork === undefined ? {} : { externalProxyNetwork }),
    ...(containerLogging === undefined ? {} : { containerLogging }),
    allServices: resolved.allServices,
    resolvedServiceConfigs: resolved.serviceConfigs,
    serviceConfigEnvKeys: resolved.serviceConfigEnvKeys,
    serviceSecretKeys: renderedSecretKeys(resolved.serviceSecrets, resolved.allServices),
    serviceFileSource: (serviceId, path) => {
      const tree = serviceFiles.trees.get(serviceId);
      return tree
        ? pathInServiceFileTree(tree, serviceFileTreePath(infraDir, serviceId, tree.hash), path)
        : undefined;
    },
  };
  const rendered = renderCompose(resolved.enabled, context);
  const appliedEnv: Readonly<Record<string, string | undefined>> =
    environment.sha256 === null ? (options.env ?? {}) : hostEnv;
  const region = resolvePlatformConfiguration({
    saved: input.platform,
    env: { OPENMAPX_REGION: appliedEnv.OPENMAPX_REGION },
  }).values.defaultRegion;
  const { TRANSITOUS_COUNTRIES, MOTIS_FEED_ALLOW_LIST, TILESERVER_BASEMAP, MOTIS_REGION } =
    appliedEnv;
  return {
    resolved,
    environment,
    dataUpdate: (selection: typeof resolved, compose: typeof rendered) =>
      appliedUpdateFacts(
        selection.enabledIdsOrdered,
        region,
        { TRANSITOUS_COUNTRIES, MOTIS_FEED_ALLOW_LIST, TILESERVER_BASEMAP, MOTIS_REGION },
        compose.hardlinkPlan,
      ),
    context,
    rendered,
    serviceFiles,
    overrides,
    release,
  };
}
