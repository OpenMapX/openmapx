import { services as coreServices } from "@openmapx/core/server";
import { resolveIntegrationConfigWithSourcesStrict } from "../integration-config";
import { apiKeyedDigest } from "./admin-job-digest";
import {
  type AdministrativeConfigurationReadContext,
  administrativeConfigurationFileObservations,
} from "./administrative-configuration-context";

/** Resolve once in the caller's read scope. Never store these values on the host. */
export async function resolveIntegrationSnapshot(read: AdministrativeConfigurationReadContext) {
  return Object.fromEntries(
    await Promise.all(
      read.integrations.map(
        async (integration) =>
          [
            integration.id,
            await resolveIntegrationConfigWithSourcesStrict(
              integration.manifest,
              integration.directory,
              read,
            ),
          ] as const,
      ),
    ),
  );
}

/** Only the keyed digest can travel with a prepared change. Recheck it inside the save transaction. */
export async function configurationSourceFingerprint(
  context: AdministrativeConfigurationReadContext,
): Promise<string> {
  const values = await resolveIntegrationSnapshot(context);
  const integrations = context.integrations.map(
    ({ id, directory, manifest, isBuiltIn, enabled }) => ({
      id,
      directory,
      manifest,
      isBuiltIn,
      enabled,
      config: values[id],
    }),
  );
  return apiKeyedDigest("configuration-source", {
    services: context.services.map(({ manifest, enabled, isBuiltIn, extension }) => ({
      manifest,
      enabled,
      isBuiltIn,
      extensionId: extension?.id ?? null,
    })),
    integrations,
    env: context.env,
    ...coreServices.savedOsmQuerySettings(context),
    files: administrativeConfigurationFileObservations(context),
    serviceRows: context.serviceRows,
    bindingRows: context.bindingRows,
    bindingRevisionRows: context.bindingRevisionRows,
    integrationRows: context.integrationRows,
    serviceSecretRows: context.serviceSecretRows,
    integrationSecretRows: context.integrationSecretRows,
  });
}
