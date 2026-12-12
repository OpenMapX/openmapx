/** Strict coherent input collector; no job dispatch or candidate mutation. */
import {
  type TrustedConfigurationPayload,
  trustedConfigurationPayloadSchema,
} from "@openmapx/core/ops";
import { services as coreServices } from "@openmapx/core/server";

type PlatformConfiguration = coreServices.PlatformConfiguration;
const { platformConfigurationSchema, resolvePlatformConfiguration } = coreServices;

import { resolveIntegrationConfigWithSourcesStrict } from "../integration-config";
import { warnIgnoredConfiguration } from "./administrative-configuration-context";
import {
  type AdministrativeConfigurationReadContext,
  assertAdministrativeConfigurationRead,
  withAdministrativeConfigurationRead,
} from "./administrative-configuration-writer";
import { projectIntegrationConfig } from "./integration-config-projection";
import { decrypt, secretAad } from "./secrets";
import { resolveAllServiceConfigsStrict } from "./service-config-resolver";
import { resolveServiceVaultSecretsStrict } from "./service-secrets";
import { transitCredentialRevision } from "./transit-credential-revision";

/**
 * Everything a render needs from the database, for every registered service:
 * a generation keeps what was saved for services that are not enabled, so
 * enabling one later, from here or the CLI, renders it with its settings.
 */
export async function buildConfigurationInput(
  context?: AdministrativeConfigurationReadContext,
  platform?: PlatformConfiguration,
): Promise<TrustedConfigurationPayload> {
  if (!context)
    return withAdministrativeConfigurationRead({}, (read) =>
      buildConfigurationInput(read, platform),
    );
  assertAdministrativeConfigurationRead(context);
  const services = context.services;
  const serviceConfigMap = await resolveAllServiceConfigsStrict(
    services.map((service) => ({
      id: service.manifest.id,
      configSchema: service.manifest.configSchema,
      containerEnv: service.manifest.container.environment,
      containerMemory: service.manifest.container.memory,
      isBuiltIn: service.isBuiltIn,
      proxyHostConfigKey: service.manifest.exposure?.proxy?.host?.configKey,
    })),
    context,
  );
  const serviceSecrets = await Promise.all(
    services.map(async (service) => ({
      serviceId: service.manifest.id,
      values: await resolveServiceVaultSecretsStrict(service.manifest.id, context),
    })),
  );
  const integrations = context.integrations;
  const serviceIds = new Set(services.map((service) => service.manifest.id));
  const integrationIds = new Set(integrations.map((integration) => integration.id));
  // Registered components validate their own rows. An uninstalled extension
  // may retain data deliberately. Check other rows before ignoring them.
  const seen = new Set<string>();
  const checkRow = (kind: "service" | "integration", id: string, key?: string) => {
    const identity = JSON.stringify([kind, id, key]);
    if (!id || key === "" || seen.has(identity))
      throw new Error("Configuration acquisition unavailable");
    seen.add(identity);
    warnIgnoredConfiguration(context, kind, id, key);
  };
  for (const row of context.integrationRows) {
    if (row.ownerExtensionId || integrationIds.has(row.integrationId)) continue;
    if (!row.config || typeof row.config !== "object" || Array.isArray(row.config))
      throw new Error("Configuration acquisition unavailable");
    checkRow("integration", row.integrationId);
  }
  for (const row of [...context.serviceSecretRows, ...context.integrationSecretRows]) {
    if (row.ownerExtensionId) continue;
    const service = "serviceId" in row;
    const id = service ? row.serviceId : row.integrationId;
    if ((service ? serviceIds : integrationIds).has(id)) continue;
    try {
      const aad = service ? secretAad.serviceSecret : secretAad.integrationSecret;
      decrypt(row, aad(id, row.key));
    } catch {
      throw new Error("Configuration acquisition unavailable");
    }
    checkRow(service ? "service" : "integration", id, row.key);
  }
  const integrationConfigs = await Promise.all(
    integrations.map(async (integration) => {
      const resolved = await resolveIntegrationConfigWithSourcesStrict(
        integration.manifest,
        integration.directory,
        context,
      );
      return {
        integrationId: integration.id,
        values: projectIntegrationConfig(
          integration.manifest.configSchema as Record<string, unknown> | undefined,
          Object.fromEntries(Object.entries(resolved).map(([key, entry]) => [key, entry.value])),
        ),
      };
    }),
  );
  const transitRow = context.serviceSecretRows.find(
    (row) => row.serviceId === "data-manager" && row.key === "TRANSITOUS_API_KEYS",
  );
  return trustedConfigurationPayloadSchema.parse({
    domain: resolvePlatformConfiguration({ saved: platform, env: process.env }).values.domain,
    ...(context.osmQueryPrimaryEngine
      ? { osmQueryPrimaryEngine: context.osmQueryPrimaryEngine }
      : {}),
    ...(context.osmQueryAllowPublicOverpass !== undefined
      ? { osmQueryAllowPublicOverpass: context.osmQueryAllowPublicOverpass }
      : {}),
    ...(platform ? { platform: platformConfigurationSchema.parse(platform) } : {}),
    serviceConfigs: services.map((service) => {
      const envKeys = serviceConfigMap.envKeys.get(service.manifest.id);
      return {
        serviceId: service.manifest.id,
        values: serviceConfigMap.values.get(service.manifest.id) ?? {},
        ...(envKeys ? { envKeys } : {}),
      };
    }),
    integrationConfigs,
    serviceSecrets,
    ...(transitRow &&
    serviceSecrets.some(
      ({ serviceId, values }) =>
        serviceId === "data-manager" && Object.hasOwn(values, transitRow.key),
    )
      ? { transitCredentialsRevision: transitCredentialRevision(transitRow) }
      : {}),
  });
}
